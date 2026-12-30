/** The inspector and portable snapshot share the same transcript renderer. */
export const viewerDialogueScript = String.raw`
function decisionLabel(decision) {
  if (decision.source === "fallback") return "Workflow fallback · no valid choice returned";
  return decision.returnVia === "tool" ? "Agent choice via workflow_return" : "Agent choice via text";
}

// Large values arrive only when this attempt is selected. Never reuse
// another visit's text or a live page after the terminal snapshot takes over.
function displayedAttempt(session) {
  const a = session.attempt;
  if (!a.requestDeferred && !a.resultDeferred) return a;
  return {
    ...a,
    requestText: a.requestDeferred ? session.requestText ?? session.items.find((item) => item.kind === "user")?.text : a.requestText,
    resultText: a.resultDeferred ? session.resultText : a.resultText,
  };
}

function longerExcerpt(text, candidate) {
  return text.endsWith("…") && candidate?.length > text.length && candidate.startsWith(text.slice(0, -1))
    ? candidate : text;
}

function dialogueTurns(session) {
  const turns = [];
  const pending = new Map();
  const a = displayedAttempt(session);
  let firstUser = true;
  for (const [index, item] of session.items.entries()) {
    const kind = item.kind;
    if (item.hidden || kind.startsWith("event") || kind === "thinking") continue;
    if (kind.startsWith("tool result")) {
      const previous = turns.at(-1);
      const call = item.toolCallId ? pending.get(item.toolCallId) :
        !previous?.item.toolCallId && previous?.type === "tool" && !previous.result &&
        previous.item.kind.replace("tool call", "tool result") === kind ? previous : undefined;
      if (call) {
        call.result = item;
        pending.delete(item.toolCallId);
      } else turns.push({ type: "tool", sender: "Tool", item, result: item, index });
    } else if (kind.startsWith("tool call")) {
      const turn = { type: "tool", sender: "Tool", item, index };
      if (item.toolCallId) pending.set(item.toolCallId, turn);
      else if (item.toolName === "bash" && item.toolSummary) turn.result = item;
      turns.push(turn);
    } else if (kind === "user") {
      const task = firstUser && (isOfflineMode() || item.skillName) ? a.requestText ?? item.text : item.text;
      turns.push({ type: "user", sender: "User", item, index, text: task });
      firstUser = false;
    } else {
      const type = kind === "thinking summary" ? "thinking" :
        kind === "compaction" || kind === "branch summary" ? "summary" :
        kind === "error" ? "error" : "assistant";
      turns.push({ type, sender: type === "summary" ? "Pi" : "Agent", item, index, text: item.text });
    }
  }
  if (firstUser && isOfflineMode() && a.requestText !== undefined && session.telemetry.status === "ready") {
    const item = { kind: "user", text: a.requestText };
    turns.unshift({ type: "user", sender: "User", item, index: "task", text: item.text });
  }
  if (session.complete && a.terminal && !a.resultPartial) {
    const choice = a.choiceDecision;
    const text = choice?.value ?? a.resultText;
    if (text) {
      const last = turns.at(-1);
      const fallback = choice?.source === "fallback";
      // A tool-only verdict has no final assistant text. Keep the tool exchange
      // intact and identify the recorded answer separately from its receipt.
      if (last?.type === "assistant" && !fallback &&
          (last.text.trim() === text.trim() || (choice && last.text === JSON.stringify(text)) ||
           (isOfflineMode() && longerExcerpt(last.text, text) === text))) {
        last.final = true;
        if (isOfflineMode()) last.text = longerExcerpt(last.text, text);
      } else {
        turns.push({ type: "assistant", sender: fallback ? "Workflow" : "Agent",
          item: { kind: "recorded answer" }, index: "final", text, final: true });
      }
    }
  }
  return turns;
}

function matchesTurn(turn, query) {
  const { item, result, type, sender } = turn;
  if (dialogueSender !== "all" && sender !== dialogueSender) return false;
  if (dialogueFilter === "chat" && !["user", "assistant"].includes(type)) return false;
  if (dialogueFilter === "tools" && type !== "tool") return false;
  if (dialogueFilter === "thinking" && type !== "thinking") return false;
  if (dialogueFilter === "result" && !turn.final) return false;
  return !query || [sender, turn.final && "final result", item.kind, item.toolSummary, item.skillName,
    item.skillBody, turn.text ?? item.text, result?.text, result?.diff]
    .some((value) => value && value.toLowerCase().includes(query));
}

function fold(parent, session, key, title, tag, meta) {
  const trigger = element(parent, "button", null, "tool-summary");
  trigger.type = "button";
  element(trigger, "span", "▸", "tool-caret");
  if (tag) element(trigger, "span", tag, "turn-tag");
  element(trigger, "span", title, "tool-title");
  if (meta) element(trigger, "span", meta, "tool-meta");
  const content = element(parent, "div", null, "tool-body");
  const sync = () => {
    const open = session.expanded.has(key);
    trigger.setAttribute("aria-expanded", String(open));
    content.hidden = !open;
  };
  trigger.onclick = () => {
    if (session.expanded.has(key)) session.expanded.delete(key);
    else session.expanded.add(key);
    sync();
  };
  sync();
  return content;
}

function renderTurn(container, turn, session) {
  const { item, type, result, index, sender, text } = turn;
  if (type === "tool") {
    const art = element(container, "article", null, "msg-tool tool-exec");
    const failed = item.isError || result?.isError;
    art.dataset.toolStatus = failed ? "error" : result ? "success" : "pending";
    const title = item.toolSummary || item.toolName || item.kind;
    const meta = failed ? "Error" : !result ? "…" : result.diff ? "Diff" : formatClockTime(item.timestamp);
    const box = fold(art, session, "tool:" + index, title, "Tool", meta);
    if (item !== result && item.text && item.text !== "{}") {
      element(box, "div", "Agent · Arguments", "tool-sub-label");
      element(box, "pre", item.text, "tool-args");
    }
    if (result?.diff) renderDiffView(box, result.diff);
    if (result?.text) {
      element(box, "div", "Tool · Result", "tool-sub-label");
      element(box, "pre", result.text, "tool-out");
    } else if (result && !result.diff) element(box, "p", "(no output)", "muted");
    return;
  }
  const art = element(container, "article", null, "msg-" + type);
  if (turn.final) art.dataset.final = "true";
  const tag = turn.final ? sender + " · Result" : type === "thinking" ? "Agent · Thinking" :
    type === "summary" ? "Pi · Summary" : type === "error" ? "Agent · Error" : sender;
  const message = (text || item.skillName || item.kind).replace(/\s+/gu, " ").trim();
  const preview = type === "thinking" ? message.replace(/\*\*/gu, "") : message;
  const title = turn.final && session.attempt.choiceDecision ? "Verdict" : preview.slice(0, 140);
  const box = fold(art, session, type + ":" + index, title, tag, formatClockTime(item.timestamp));
  if (item.skillBody && text === item.text) {
    const skill = element(box, "div", null, "skill-card");
    const content = fold(skill, session, "skill:" + index, item.skillName, "Skill");
    renderMarkdown(element(content, "div", null, "md-body"), item.skillBody);
  }
  if (turn.final && session.attempt.choiceDecision) {
    element(box, "strong", text);
    element(box, "div", decisionLabel(session.attempt.choiceDecision), "muted");
  } else if (type === "error") element(box, "pre", text, "failure-box");
  else if (type === "user") element(box, "pre", text, "prompt-text");
  else if (text) renderMarkdown(element(box, "div", null, "md-body"), text);
}

function buildDialogueControls(session) {
  const controls = element(session.shell, "div", null, "dialogue-controls");
  const chips = element(controls, "div", null, "chips");
  session.chips = ["All", "Chat", "Tools", "Thinking", "Result"].map((label) => {
    const mode = label.toLowerCase();
    const el = button(chips, label, () => {
      dialogueFilter = mode;
      session.render();
    }, dialogueFilter === mode);
    return [mode, el];
  });
  const sender = element(controls, "select", null, "sender-filter");
  sender.setAttribute("aria-label", "Filter by sender");
  for (const label of ["All senders", "User", "Agent", "Tool", "Workflow", "Pi"]) {
    element(sender, "option", label).value = label === "All senders" ? "all" : label;
  }
  sender.value = dialogueSender;
  sender.oninput = () => {
    dialogueSender = sender.value;
    session.render();
  };
  const search = element(controls, "input", null, "search-input");
  search.type = "search";
  search.placeholder = "Search dialogue";
  search.setAttribute("aria-label", search.placeholder);
  search.value = dialogueQuery;
  search.oninput = () => {
    dialogueQuery = search.value || "";
    session.render();
  };
  session.search = search;
}

function renderDialogueList(session) {
  for (const [mode, chip] of session.chips) chip.setAttribute("aria-pressed", String(dialogueFilter === mode));
  session.itemsBox.replaceChildren();
  const query = dialogueQuery.trim().toLowerCase();
  const all = dialogueTurns(session);
  if (session.revealExchange) {
    const first = all.find((turn) => turn.type === "user");
    const result = all.find((turn) => turn.final);
    if (first) session.expanded.add("user:" + first.index);
    if (result) session.expanded.add(result.type + ":" + result.index);
    if (session.complete) session.revealExchange = false;
  }
  const turns = all.filter((turn) => matchesTurn(turn, query));
  for (const turn of turns) renderTurn(session.itemsBox, turn, session);
  if (session.statusMessage || (!turns.length && session.items.length)) {
    element(session.itemsBox, "p", session.statusMessage || "No matching messages.", "muted");
  }
}
`;
