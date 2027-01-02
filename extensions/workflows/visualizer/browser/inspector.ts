/** Fixed, dependency-free browser inspector module. No source strings are interpolated here. */
export const viewerInspectorScript = String.raw`
function row(parent, key, value, preClass) {
  if (value === undefined || value === "") return;
  element(parent, "h3", key);
  const pre = element(parent, "pre", typeof value === "object" ? JSON.stringify(value, null, 2) : value);
  if (preClass) pre.className = preClass;
}
function toggleExpanded() {
  if (panel.dataset.expanded === "true") delete panel.dataset.expanded;
  else panel.dataset.expanded = "true";
  syncPanelSize();
}

function waitingForText(session) {
  const a = displayedAttempt(session);
  return (a.requestDeferred && a.requestText === undefined) ||
    (a.resultDeferred && a.resultText === undefined);
}

// A loading placeholder and a full request have different heights. Keep a
// user's section jump across either a page load or the final SSE snapshot.
// Manual scrolling, moving focus or changing calls cancels the pending jump.
function preserveInspectorPosition(render) {
  const session = dialogue;
  const jump = session?.jump;
  const scroll = panel.scrollTop;
  const follow = jump && jump.top === scroll && jump.focus === document.activeElement;
  if (session) session.jump = undefined;
  render();
  if (follow && session === dialogue) jumpToSection(jump.section);
  else panel.scrollTop = scroll;
}

function jumpToSection(section) {
  if (section === "dialogue" && dialogue) {
    dialogue.revealExchange = true;
    dialogue.render();
  }
  const heading = byId("section-" + section);
  if (!heading) return;
  if (section === "request") panel.scrollTop = 0;
  else panel.scrollTop += heading.getBoundingClientRect().top - byId("inspector-bar").getBoundingClientRect().bottom - 12;
  if (document.hasFocus?.()) heading.focus({ preventScroll: true });
  if (dialogue) {
    dialogue.jump = !dialogue.complete && waitingForText(dialogue)
      ? { section, top: panel.scrollTop, focus: document.activeElement } : undefined;
  }
}
for (const section of ["request", "answer", "dialogue"]) {
  byId("jump-" + section).onclick = () => jumpToSection(section);
}

function sectionHeading(parent, section, label) {
  const heading = element(parent, "h3", label);
  heading.id = "section-" + section;
  heading.tabIndex = -1;
}

function callPath(attempt) {
  return "./api/runs/" + encodeURIComponent(attempt.evidenceRunId) + "/calls/" + encodeURIComponent(attempt.callId);
}

// Keep the frame mounted through unrelated state updates. Only a user action requests a full export.
function piSessionView(a, overview) {
  const path = callPath(a) + "/pi.html";
  const actions = element(body, "div", null, "pi-actions");
  const buttons = document.createElement("div");
  buttons.className = "chips";
  let frame;
  function closeFrame() {
    frame?.remove();
    frame = undefined;
    overview.hidden = false;
    toggle.textContent = "View in Pi";
    toggle.setAttribute("aria-pressed", "false");
    refresh.hidden = true;
  }
  const toggle = button(buttons, "View in Pi", () => {
    if (frame) return closeFrame();
    frame = document.createElement("iframe");
    frame.className = "pi-frame";
    frame.setAttribute("title", "Pi session");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.src = path;
    overview.hidden = true;
    body.append(frame);
    toggle.textContent = "Back to overview";
    toggle.setAttribute("aria-pressed", "true");
    refresh.hidden = false;
    panel.scrollTop = 0;
  });
  const refresh = button(buttons, "Refresh", () => { if (frame) frame.src = path; });
  refresh.hidden = true;
  const tab = button(buttons, "Open in new tab", () => window.open(path, "_blank", "noopener,noreferrer"));
  tab.setAttribute("title", "Open Pi session in a new tab");
  return (status) => {
    if (isOfflineMode() || status !== "ready") {
      if (frame) closeFrame();
      buttons.remove();
      if (isOfflineMode() && status === "ready" && state.runId && !state.truncated && !actions.children.length) {
        element(actions, "p", "Full Pi session: /workflows view " + state.runId, "muted");
      }
    } else if (!actions.children.length) actions.append(buttons);
  };
}

function createDialogueSession(a, t, identity, exchange) {
  const shell = document.createElement("div");
  const session = {
    identity,
    attempt: a,
    telemetry: t,
    shell,
    items: [],
    requestText: undefined,
    resultText: undefined,
    plainText: false,
    expanded: new Set(),
    complete: false,
    statusMessage: null,
    chips: [],
    search: null,
    itemsBox: null,
    footerBox: null,
    sync: () => {},
    render: () => renderDialogueList(session),
  };
  buildDialogueControls(session);
  session.itemsBox = element(shell, "div");
  session.footerBox = element(shell, "div");

  let cursor = 0,
    loading = false,
    pendingReset = false;

  function clearDialogue(message) {
    session.items = [];
    session.requestText = session.resultText = undefined;
    session.complete = false;
    session.statusMessage = message;
    cursor = 0;
    pendingReset = false;
    session.footerBox.replaceChildren();
  }

  function loadOfflineExcerpt() {
    const cur = session.attempt;
    const tStatus = session.telemetry.status;
    const excerpt = state.excerpts?.find((e) => e.evidenceRunId === cur.evidenceRunId && e.callId === cur.callId);
    clearDialogue(null);
    session.complete = true;
    if (excerpt?.items?.length && tStatus !== "unavailable") {
      session.items = excerpt.items.slice();
    } else if (tStatus === "unavailable") {
      session.statusMessage = "unavailable";
    } else if ((tStatus === "ready" || tStatus === "replayed") && state.truncated && state.runId) {
      session.statusMessage = "For additional activity, use /workflows view " + state.runId;
    } else {
      session.statusMessage = tStatus || "unavailable";
    }
    session.render();
  }

  async function page() {
    if (loading || isOfflineMode()) return;
    loading = true;
    try {
      session.footerBox.replaceChildren();
      do {
        const data = await json(callPath(session.attempt) + "/transcript?cursor=" + cursor + "&limit=40");
        if (dialogue !== session || isOfflineMode() || pendingReset) return;
        const waiting = waitingForText(session);
        if (cursor === 0) {
          session.requestText = data.requestText;
          session.resultText = data.resultText;
        }
        session.items.push(...data.items);
        cursor = session.items.length;
        session.complete = data.nextCursor == null;
        session.statusMessage = session.items.length ? null : data.status;
        if (waiting && (session.complete || !waitingForText(session))) {
          preserveInspectorPosition(() => renderExchange(exchange, session));
        }
        if (!session.complete && (!data.items.length || data.nextCursor !== cursor)) throw Error("Invalid transcript page");
      } while (!session.complete);
      session.render();
    } catch {
      if (dialogue === session && !isOfflineMode() && !pendingReset) {
        if (!session.items.length) session.statusMessage = "Transcript unavailable";
        else element(session.footerBox, "p", "Some messages could not be loaded.", "muted");
        button(session.footerBox, "Retry", page);
        preserveInspectorPosition(() => renderExchange(exchange, session));
        session.render();
      }
    } finally {
      loading = false;
      if (pendingReset && dialogue === session && !isOfflineMode()) {
        pendingReset = false;
        page();
      }
    }
  }

  session.sync = (nextA, nextT) => {
    const prevTerminal = session.attempt.terminal;
    const reloadAnswer = nextA.resultDeferred && !session.attempt.resultDeferred;
    const prevStatus = session.telemetry.status;
    session.attempt = nextA;
    session.telemetry = nextT;
    if (isOfflineMode()) {
      if (prevStatus !== nextT.status || !prevTerminal) session.expanded.clear();
      loadOfflineExcerpt();
      return;
    }
    if ((!prevTerminal && nextA.terminal) || prevStatus !== nextT.status || reloadAnswer) {
      // Drop the unverified live turn before waiting for the settled page.
      clearDialogue(null);
      session.expanded.clear();
      session.render();
      if (loading) pendingReset = true;
      else page();
    } else if (!nextA.terminal) {
      page();
    } else {
      session.render();
    }
  };

  dialogue = session;
  if (isOfflineMode()) loadOfflineExcerpt();
  else page();
  return session;
}

function renderChildDisposition(parent, cardMeta) {
  if (!cardMeta?.childDisposition) return;
  const cd = cardMeta.childDisposition;
  const text =
    "Child workflow: " + cd.name + (cd.status ? " · " + cd.status : "") + (cd.note ? " (" + cd.note + ")" : "");
  const strip = element(parent, "div", null, "meta-strip");
  const badge = element(strip, "span", text, "badge");
  if (cd.status) badge.dataset.status = cd.status;
}

function renderAttemptTop(top, cardMeta, calls, a) {
  top.replaceChildren();
  renderChildDisposition(top, cardMeta);

  if (calls.length > 1) {
    const tabs = element(top, "div", null, "tabs");
    for (const [index, c] of calls.entries())
      button(
        tabs,
        c.loop ? "Round " + c.loop.round : "iter " + (index + 1),
        () => {
          jumpToCall(c);
        },
        logical === c,
      );
  }
  if (logical.attempts.length > 1) {
    const attempts = element(top, "div", null, "tabs");
    for (const [i, att] of logical.attempts.entries())
      button(
        attempts,
        "attempt " + (att.attempt || i + 1) + "/" + (att.attempts || logical.attempts.length),
        () => {
          physical = att;
          panel.scrollTop = 0;
          inspect();
        },
        att === physical,
      );
  }

  const strip = element(top, "div", null, "meta-strip");
  const statusPill = element(strip, "span", statusBadge(a.status) || a.status, "badge");
  statusPill.dataset.status = a.status;
  element(strip, "span", timer(a)).id = "clock";
  if (a.usage) element(strip, "span", a.usage.totalTokens.toLocaleString("en-US") + " tokens");
  const model = a.executedModel?.split("/").at(-1);
  if (model) element(strip, "span", model);
}

function choiceReason(a) {
  const choice = a.choiceDecision;
  if (choice.source !== "validated") return;
  if (!a.choiceReasonDeferred) return choice.agentReason;
  if (!a.resultDeferred || a.resultPartial || !a.resultText) return;
  // Only a journalled explanation may be recovered from the selected call's verified answer.
  try {
    const answer = JSON.parse(a.resultText);
    if (answer?.value === choice.value && typeof answer.reason === "string") return answer.reason;
  } catch { /* Leave an unavailable explanation explicit. */ }
}

function renderExchange(parent, session) {
  const a = displayedAttempt(session);
  parent.replaceChildren();
  sectionHeading(parent, "request", "Request");
  const loading = !session.complete && !session.statusMessage;
  if (a.requestText !== undefined && a.requestText !== "") {
    element(parent, "pre", a.requestText, "request-text");
  } else {
    element(parent, "p", a.replayed ? "Replayed answer. No new request was sent." :
      a.requestDeferred && loading ? "Loading request…" :
      a.terminal ? "No request is available for this call." : "Waiting for the first message…", "muted");
  }
  const answerHeading = element(parent, "div", null, "answer-heading");
  sectionHeading(answerHeading, "answer", a.resultPartial ? "Partial output" : "Final result");
  if (a.error || a.failureCause) element(parent, "pre", a.error || a.failureCause, "failure-box");
  if (a.choiceDecision) {
    const box = element(parent, "div", null, "result-box");
    const decision = element(box, "div", null, "verdict");
    element(decision, "strong", a.choiceDecision.value);
    element(decision, "span", decisionLabel(a.choiceDecision), "muted");
    const reason = choiceReason(a);
    if (reason) {
      element(box, "h3", "Reason");
      element(box, "pre", reason, "choice-reason").style.whiteSpace = "break-spaces";
    } else if (a.choiceReasonDeferred) {
      element(box, "p", loading ? "Loading reason…" : "Verified reason is unavailable.", "muted");
    }
  } else if (a.resultText !== undefined) {
    const box = element(parent, "div", null, a.resultPartial ? "result-box partial md-body" : "result-box md-body");
    const paint = () => {
      box.replaceChildren();
      if (session.plainText) element(box, "pre", a.resultText, "answer-text");
      else renderMarkdown(box, a.resultText);
    };
    const toggle = button(answerHeading, "Plain text", () => {
      session.plainText = !session.plainText;
      toggle.setAttribute("aria-pressed", String(session.plainText));
      paint();
    }, session.plainText);
    paint();
    if (a.replayed) element(parent, "p", "Replayed from " + (a.replaySourceRunId || "prior run"), "muted");
  } else {
    element(parent, "p", a.resultDeferred && loading ? "Loading answer…" :
      a.resultUnavailable || a.resultDeferred ? "Verified final answer artifact is unavailable." :
      !a.terminal ? "In progress — waiting for final answer…" : "No final answer was recorded.", "muted");
  }
}

function renderAttemptBottom(bottom, a) {
  bottom.replaceChildren();
  const details = element(bottom, "details");
  details.open = techOpen;
  details.ontoggle = () => { techOpen = details.open; };
  element(details, "summary", "Details");
  const facts = element(details, "dl", null, "call-facts");
  function fact(key, value) {
    if (!value) return;
    element(facts, "dt", key);
    element(facts, "dd", value);
  }
  fact("Model", [a.executedModel, a.thinking].filter(Boolean).join(" · "));
  if (a.usage) {
    fact("Tokens", a.usage.input.toLocaleString("en-US") + " in · " + a.usage.output.toLocaleString("en-US") + " out");
  }
  if (a.telemetry.compactionCount) fact("Compactions", a.telemetry.compactionCount);
  fact("Call", a.evidenceRunId + " / " + a.callId);
}

function defaultLogicalCall(calls) {
  const last = calls.at(-1);
  if (calls.length <= 1) return last;
  const anchor = calls.find((c) => !c.attempts.at(-1)?.terminal) || last;
  const anchorAttempt = anchor?.attempts.at(-1);
  if (anchorAttempt?.groupKind !== "parallel") return last;
  const batch = anchorAttempt.groupId
    ? calls.filter((c) => c.attempts.at(-1)?.groupId === anchorAttempt.groupId)
    : calls.filter((c) => c.attempts.at(-1)?.groupKind === "parallel");
  const rank = (c) => {
    const st = c.attempts.at(-1)?.status;
    if (st === "running") return 6;
    if (st === "queued") return 5;
    if (st === "awaiting_operator") return 4;
    if (st === "failed") return 3;
    if (st === "blocked") return 2;
    if (st === "unavailable") return 1;
    if (st === "cancelled") return 0;
    return -1;
  };
  let best;
  let bestRank = -1;
  for (const call of batch) {
    const score = rank(call);
    if (score > bestRank) {
      best = call;
      bestRank = score;
    }
  }
  return best || batch.at(-1) || last;
}

function inspect() {
  byId("call-navigation").hidden = true;
  if (selected === resultId) return inspectResult();
  if (selectedEdgeId) {
    const edgeEntry = edges.get(selectedEdgeId);
    if (!edgeEntry) {
      closePanel();
      return;
    }
    inspectEdge(edgeEntry.edge);
    return;
  }
  const n = nodes.get(selected);
  if (!n) return;
  const cardMeta = displayedCard(selected, logical?.id);
  const wrapper = cardMeta?.wrapperId ? nodes.get(cardMeta.wrapperId) : undefined;
  byId("heading").textContent = cardTitle(selected);

  const calls = state.calls.filter((c) => c.nodeId === selected);
  if (n.kind !== "agent") {
    inspectStructuralNode(n, cardMeta);
    return;
  }
  if (!calls.length) {
    mounted = undefined;
    dialogue = undefined;
    body.replaceChildren();
    renderChildDisposition(body, cardMeta);
    if (state.runId) element(body, "p", "Not reached in this run", "info-card");
    const stage = state.graph.meta.phases?.find((p) => p.title === cardMeta?.stage);
    const description = n.comment || wrapper?.comment || wrapper?.description || stage?.detail;
    if (description) element(body, "p", description, "prose-note");
    const source = state.runId ? element(body, "details") : body;
    if (state.runId) element(source, "summary", "Step details");
    if (!state.runId) {
      row(body, "Prompt template", n.prompt);
      row(body, "Choices", n.routes?.join(" · "));
      row(body, "Model role", n.options?.modelRole);
      return;
    }
    row(source, "Stage", cardMeta?.stage);
    row(source, "Subworkflow", cardMeta?.subworkflow);
    if (n.line) row(source, "Source lines", n.line + "–" + n.endLine);
    if (state.runId) row(source, "Coverage", n.badge || wrapper?.badge);
    row(source, "Label", n.label);
    row(source, "Declared options", n.options);
    row(source, "Routes", n.routes?.join(" · "));
    row(source, "Prompt template", n.prompt);
    return;
  }

  logical = calls.find((c) => c.id === logical?.id) || defaultLogicalCall(calls);
  physical = logical.attempts.find((a) => a.callId === physical?.callId) || logical.attempts.at(-1);
  const a = physical,
    t = a.telemetry;
  const attemptKey = JSON.stringify([selected, logical.id, a.evidenceRunId, a.callId]);
  byId("call-navigation").hidden = false;
  if (logical.loop || calls.length > 1) {
    element(byId("heading"), "span", " · " + visitLabel(logical, calls), "visit-index");
  }

  if (mounted?.key !== attemptKey || dialogue?.identity !== attemptKey) {
    body.replaceChildren();
    techOpen = false;
    const overview = document.createElement("div");
    body.append(overview);
    const syncPi = piSessionView(a, overview);
    const top = element(overview, "div", null, "meta-slot");
    const exchange = element(overview, "div", null, "exchange");
    sectionHeading(overview, "dialogue", "Dialogue");
    const session = createDialogueSession(a, t, attemptKey, exchange);
    overview.append(session.shell);
    const bottom = element(overview, "div", null, "tail-slot");
    mounted = { key: attemptKey, top, exchange, bottom, syncPi };
  } else {
    dialogue.sync(a, t);
  }
  mounted.syncPi(t.status);
  renderAttemptTop(mounted.top, cardMeta, calls, a);
  renderExchange(mounted.exchange, dialogue);
  renderAttemptBottom(mounted.bottom, a);
}
`;
