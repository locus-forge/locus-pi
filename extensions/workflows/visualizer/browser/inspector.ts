/** Fixed, dependency-free browser inspector module. No source strings are interpolated here. */
export const viewerInspectorScript = String.raw`
function row(parent, key, value, preClass) {
  if (value === undefined || value === "") return;
  element(parent, "h3", key);
  const pre = element(parent, "pre", typeof value === "object" ? JSON.stringify(value, null, 2) : value);
  if (preClass) pre.className = preClass;
}
function itemCategory(kind) {
  if (kind === "user") return "user";
  if (kind === "assistant" || kind === "recorded answer") return "assistant";
  if (kind.startsWith("tool call") || kind.startsWith("tool result")) return "tool";
  if (kind === "error") return "error";
  if (kind === "compaction") return "compaction";
  return "other";
}
function matchesDialogueFilter(item, mode, query) {
  const cat = itemCategory(item.kind);
  if (mode === "prompts" && cat !== "user") return false;
  if (mode === "chat" && cat === "tool") return false;
  if (!query) return true;
  return (item.kind + "\n" + item.text).toLowerCase().includes(query);
}
function toggleExpanded(btn) {
  const expanded = panel.dataset.expanded === "true";
  if (expanded) delete panel.dataset.expanded;
  else panel.dataset.expanded = "true";
  if (btn) {
    btn.textContent = expanded ? "Expand" : "Collapse";
    btn.setAttribute("aria-pressed", String(!expanded));
  }
}
function buildDialogueControls(session) {
  const controls = element(session.shell, "div", null, "dialogue-controls");
  const chips = element(controls, "div", null, "chips");
  const chipSpecs = [
    ["all", "All"],
    ["chat", "Chat"],
    ["prompts", "Prompts"],
  ];
  session.chips = chipSpecs.map(([mode, label]) => {
    const el = button(
      chips,
      label,
      () => {
        dialogueFilter = mode;
        session.render();
      },
      dialogueFilter === mode,
    );
    el.dataset.filter = mode;
    return [mode, el];
  });
  const search = element(controls, "input", null, "search-input");
  search.type = "search";
  search.placeholder = "Filter loaded messages…";
  search.value = dialogueQuery;
  search.oninput = () => {
    dialogueQuery = search.value || "";
    session.render();
  };
  session.search = search;
}
function createDialogueSession(a, t, identity) {
  const shell = document.createElement("div");
  const session = {
    identity,
    shell,
    items: [],
    nextCursor: null,
    statusMessage: null,
    chips: [],
    search: null,
    itemsBox: null,
    footerBox: null,
    refresh: () => {},
    render: () => {},
  };
  buildDialogueControls(session);
  session.itemsBox = element(shell, "div");
  session.footerBox = element(shell, "div");

  session.render = () => {
    for (const [mode, chip] of session.chips) chip.setAttribute("aria-pressed", String(dialogueFilter === mode));
    if (session.search && session.search.value !== dialogueQuery) session.search.value = dialogueQuery;
    session.itemsBox.replaceChildren();
    const q = (dialogueQuery || "").trim().toLowerCase();
    const visible = session.items.filter((item) => matchesDialogueFilter(item, dialogueFilter, q));
    if (visible.length) {
      for (const item of visible) {
        const cat = itemCategory(item.kind);
        const block = element(session.itemsBox, "article", null, "msg-" + cat);
        element(block, "strong", item.kind);
        element(block, "pre", item.text);
      }
    } else if (session.items.length) {
      element(session.itemsBox, "p", "No loaded messages match the current filter.", "muted");
    } else if (session.statusMessage) {
      element(session.itemsBox, "p", session.statusMessage);
    }
  };

  if (offline) {
    const excerpt = state.excerpts?.find((e) => e.evidenceRunId === a.evidenceRunId && e.callId === a.callId);
    if (excerpt) session.items = excerpt.items.slice();
    else session.statusMessage = t.status;
    session.render();
    return session;
  }

  let cursor = 0,
    loading = false,
    moreBtn = null,
    unloadedNote = null;

  async function page() {
    if (loading) return;
    loading = true;
    const path =
      "./api/runs/" +
      encodeURIComponent(a.evidenceRunId) +
      "/calls/" +
      encodeURIComponent(a.callId) +
      "/transcript?cursor=" +
      cursor +
      "&limit=40";
    try {
      const data = await json(path);
      if (dialogue !== session) return;
      cursor += data.items.length;
      if (data.items.length) session.items.push(...data.items);
      session.statusMessage = session.items.length ? null : data.status;
      session.nextCursor = data.nextCursor;
      session.render();
      session.footerBox.replaceChildren();
      moreBtn = null;
      unloadedNote = null;
      if (data.nextCursor != null) {
        unloadedNote = element(
          session.footerBox,
          "p",
          "Unloaded pages remain — filter applies to loaded messages.",
          "muted",
        );
        moreBtn = button(session.footerBox, "More messages", () => {
          moreBtn?.remove();
          unloadedNote?.remove();
          moreBtn = unloadedNote = null;
          cursor = data.nextCursor;
          page();
        });
      }
    } catch {
      if (dialogue === session) {
        if (!session.items.length) session.statusMessage = "Transcript unavailable";
        session.render();
      }
    } finally {
      loading = false;
    }
  }

  session.refresh = () => {
    if (!moreBtn) page();
  };
  dialogue = session;
  page();
  return session;
}

function inspect() {
  const n = nodes.get(selected);
  if (!n) return;
  body.replaceChildren();
  const cardMeta = cards.get(selected)?.card;
  const wrapper = cardMeta?.wrapperId ? nodes.get(cardMeta.wrapperId) : undefined;
  byId("heading").textContent = cardTitle(selected);

  const metaLine = [
    cardMeta?.stage ? "stage · " + cardMeta.stage : "",
    cardMeta?.subworkflow || "",
    n.kind + (n.line ? " · lines " + n.line + "–" + n.endLine : ""),
  ]
    .filter(Boolean)
    .join(" · ");
  element(body, "small", metaLine);

  const calls = state.calls.filter((c) => c.nodeId === selected);
  if (n.kind !== "agent") {
    dialogue = undefined;
    row(body, "Coverage", n.badge);
    if (n.kind === "phase") row(body, "Stage", state.graph.meta.phases.find((p) => p.title === n.title)?.detail);
    row(body, "Child", n.child);
    row(body, "Key", n.key);
    row(body, "Label", n.label);
    row(body, "Declared options", n.options);
    row(body, "Routes", n.routes?.join(" · "));
    return;
  }

  if (!calls.length) {
    dialogue = undefined;
    element(body, "p", "Pre-run preview · not executed yet", "muted");
    row(body, "Coverage", n.badge || wrapper?.badge);
    row(body, "Label", n.label);
    row(body, "Declared options", n.options);
    row(body, "Routes", n.routes?.join(" · "));
    row(body, "Prompt template", n.prompt);
    return;
  }

  logical = calls.find((c) => c.id === logical?.id) || calls.at(-1);
  if (calls.length > 1) {
    const tabs = element(body, "div", null, "tabs");
    for (const c of calls)
      button(
        tabs,
        (c.slotKey !== logical.slotKey ? c.slotKey + " · " : "") + "iter " + c.iteration,
        () => {
          logical = c;
          physical = undefined;
          inspect();
        },
        logical === c,
      );
  }

  physical = logical.attempts.find((a) => a.callId === physical?.callId) || logical.attempts.at(-1);
  if (logical.attempts.length > 1) {
    const attempts = element(body, "div", null, "tabs");
    for (const [i, a] of logical.attempts.entries())
      button(
        attempts,
        "attempt " + (a.attempt || i + 1) + "/" + (a.attempts || logical.attempts.length),
        () => {
          physical = a;
          inspect();
        },
        a === physical,
      );
  }

  const a = physical,
    t = a.telemetry;
  const strip = element(body, "div", null, "meta-strip");
  const statusPill = element(strip, "span", statusBadge(a.status) || a.status, "badge");
  statusPill.dataset.status = a.status;
  element(strip, "span", timer(a)).id = "clock";
  const execSummary = [a.executedModel, a.thinking].filter(Boolean).join(" · ");
  if (execSummary) element(strip, "span", "Executed: " + execSummary);
  const reqSummary = [a.modelRole, a.requestedModel && a.requestedModel !== a.executedModel ? a.requestedModel : ""]
    .filter(Boolean)
    .join(" · ");
  if (reqSummary) element(strip, "span", "Requested: " + reqSummary);

  // 1. Outcome / Final Result
  if (a.choiceDecision) row(body, "Decision", a.choiceDecision);
  if (a.error || a.failureCause) row(body, "Failure", a.error || a.failureCause, "failure-box");
  if (a.resultText && !a.resultPartial) {
    row(body, "Final result", a.resultText, "result-box");
    const notes = [
      a.replayed ? "Replayed from " + (a.replaySourceRunId || "prior run") : "",
      a.resultTruncated ? "Preview truncated to 12 KiB" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    if (notes) element(body, "p", notes, "muted");
  } else if (a.resultText && a.resultPartial) {
    row(body, "Partial output", a.resultText, "result-box partial");
  } else if (a.resultUnavailable) {
    element(body, "h3", "Final result");
    element(body, "p", "Verified final answer artifact is unavailable.", "muted");
  } else if (!a.terminal) {
    element(body, "h3", "Final result");
    element(body, "p", "In progress — waiting for final answer…", "muted");
  } else if (a.replayed) {
    row(body, "Replayed answer", a.replaySourceRunId || "Recorded answer");
  }

  // 2. Dialogue & Actions
  const dHead = element(body, "div", null, "dialogue-head");
  element(dHead, "h3", "Dialogue");
  const actions = element(dHead, "div", null, "chips");
  const isExpanded = panel.dataset.expanded === "true";
  const expandBtn = button(actions, isExpanded ? "Collapse" : "Expand", () => toggleExpanded(expandBtn), isExpanded);
  if (!offline && typeof window !== "undefined" && typeof window.open === "function") {
    button(actions, "Open in new tab", () => {
      window.open("./?call=" + encodeURIComponent(a.evidenceRunId + "/" + a.callId), "_blank", "noopener");
    });
  }

  const identity = JSON.stringify([a.evidenceRunId, a.callId, a.terminal, t.status]);
  if (dialogue?.identity === identity) {
    body.append(dialogue.shell);
    dialogue.render();
    if (!offline && !a.terminal) dialogue.refresh();
  } else {
    const session = createDialogueSession(a, t, identity);
    dialogue = session;
    body.append(session.shell);
  }

  // 3. Sent Prompt
  if (a.requestText) {
    row(body, "Sent prompt", a.requestText);
    if (a.requestTruncated) element(body, "p", "Sent prompt truncated to 8 KiB.", "muted");
  }

  // 4. Source & Technical Telemetry (collapsible)
  const details = element(body, "details");
  if (techOpen) details.open = true;
  details.ontoggle = () => {
    techOpen = Boolean(details.open);
  };
  element(details, "summary", "Source & technical telemetry");
  row(details, "Prompt template", n.prompt);
  row(details, "Declared options", n.options);
  row(details, "Routes", n.routes?.join(" · "));
  row(details, "Coverage", n.badge || wrapper?.badge);
  row(details, "Label", n.label);
  row(details, "Requested", [a.requestedModel, a.modelRole, a.requireModelRole ? "required" : ""].filter(Boolean).join(" · "));
  row(details, "Executed", [a.executedModel, a.thinking, a.modelRoleFallback].filter(Boolean).join(" · "));
  if (!a.replayed) {
    row(details, "Context", context(t));
    row(
      details,
      "Compactions",
      t.compactionCount + (t.tokensBefore.length ? " · tokensBefore " + t.tokensBefore.join(", ") : ""),
    );
  }
  row(details, "Output acceptance", a.outputAcceptance);
  row(details, "Evidence", a.evidenceRunId + " / " + a.callId + (a.round ? " · journal round " + a.round : ""));
}
`;
