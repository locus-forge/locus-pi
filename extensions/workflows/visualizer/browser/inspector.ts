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
    attempt: a,
    telemetry: t,
    shell,
    items: [],
    nextCursor: null,
    statusMessage: null,
    chips: [],
    search: null,
    itemsBox: null,
    footerBox: null,
    refresh: () => {},
    sync: () => {},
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

  let cursor = 0,
    loading = false,
    replaceOnNextPage = false,
    pendingReset = false,
    moreBtn = null,
    unloadedNote = null;

  function clearDialogue(message) {
    session.items = [];
    session.nextCursor = null;
    session.statusMessage = message;
    cursor = 0;
    replaceOnNextPage = false;
    pendingReset = false;
    session.footerBox.replaceChildren();
    moreBtn = unloadedNote = null;
  }

  function loadOfflineExcerpt() {
    const cur = session.attempt;
    const tStatus = session.telemetry.status;
    const excerpt = state.excerpts?.find((e) => e.evidenceRunId === cur.evidenceRunId && e.callId === cur.callId);
    clearDialogue(null);
    if (excerpt?.items?.length && tStatus !== "unavailable") {
      session.items = excerpt.items.slice();
    } else if (tStatus === "unavailable") {
      session.statusMessage = "unavailable";
    } else if ((tStatus === "ready" || tStatus === "replayed") && state.truncated && state.runId) {
      session.statusMessage = "Dialogue excerpt omitted by snapshot budget — use /workflows view " + state.runId;
    } else {
      session.statusMessage = tStatus || "unavailable";
    }
    session.render();
  }

  async function page() {
    if (loading || isOfflineMode()) return;
    loading = true;
    const cur = session.attempt;
    const path =
      "./api/runs/" +
      encodeURIComponent(cur.evidenceRunId) +
      "/calls/" +
      encodeURIComponent(cur.callId) +
      "/transcript?cursor=" +
      cursor +
      "&limit=40";
    try {
      const data = await json(path);
      if (dialogue !== session || isOfflineMode()) return;
      if (replaceOnNextPage) {
        session.items = data.items.slice();
        replaceOnNextPage = false;
      } else if (data.items.length) {
        session.items.push(...data.items);
      }
      cursor = session.items.length;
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
      if (dialogue === session && !isOfflineMode()) {
        if (replaceOnNextPage) clearDialogue("Transcript unavailable");
        else if (!session.items.length) session.statusMessage = "Transcript unavailable";
        session.render();
      }
    } finally {
      loading = false;
      if (pendingReset && dialogue === session && !isOfflineMode()) {
        pendingReset = false;
        cursor = 0;
        replaceOnNextPage = true;
        page();
      }
    }
  }

  session.refresh = () => {
    if (!moreBtn && !isOfflineMode()) page();
  };
  session.sync = (nextA, nextT) => {
    const prevTerminal = session.attempt.terminal;
    const prevStatus = session.telemetry.status;
    session.attempt = nextA;
    session.telemetry = nextT;
    if (isOfflineMode()) {
      loadOfflineExcerpt();
      return;
    }
    if ((!prevTerminal && nextA.terminal) || prevStatus !== nextT.status) {
      if (loading) {
        pendingReset = true;
      } else {
        cursor = 0;
        replaceOnNextPage = true;
        page();
      }
    } else if (!nextA.terminal) {
      session.refresh();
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

function renderAttemptTop(top, n, cardMeta, calls, a) {
  top.replaceChildren();
  const metaLine = [
    cardMeta?.stage ? "stage · " + cardMeta.stage : "",
    cardMeta?.subworkflow || "",
    n.kind + (n.line ? " · lines " + n.line + "–" + n.endLine : ""),
  ]
    .filter(Boolean)
    .join(" · ");
  element(top, "small", metaLine);
  renderChildDisposition(top, cardMeta);

  if (calls.length > 1) {
    const tabs = element(top, "div", null, "tabs");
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
  if (logical.attempts.length > 1) {
    const attempts = element(top, "div", null, "tabs");
    for (const [i, att] of logical.attempts.entries())
      button(
        attempts,
        "attempt " + (att.attempt || i + 1) + "/" + (att.attempts || logical.attempts.length),
        () => {
          physical = att;
          inspect();
        },
        att === physical,
      );
  }

  const strip = element(top, "div", null, "meta-strip");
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
  if (a.choiceDecision) row(top, "Decision", a.choiceDecision);
  if (a.error || a.failureCause) row(top, "Failure", a.error || a.failureCause, "failure-box");
  if (a.resultText && !a.resultPartial) {
    row(top, "Final result", a.resultText, "result-box");
    const notes = [
      a.replayed ? "Replayed from " + (a.replaySourceRunId || "prior run") : "",
      a.resultTruncated ? "Preview truncated" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    if (notes) element(top, "p", notes, "muted");
  } else if (a.resultText && a.resultPartial) {
    row(top, "Partial output", a.resultText, "result-box partial");
  } else if (a.resultUnavailable) {
    element(top, "h3", "Final result");
    element(top, "p", "Verified final answer artifact is unavailable.", "muted");
  } else if (!a.terminal) {
    element(top, "h3", "Final result");
    element(top, "p", "In progress — waiting for final answer…", "muted");
  } else if (a.replayed) {
    row(top, "Replayed answer", a.replaySourceRunId || "Recorded answer");
  }
}

function renderAttemptBottom(bottom, n, wrapper, a, t) {
  bottom.replaceChildren();
  // 3. Sent Prompt
  if (a.requestText) {
    row(bottom, "Sent prompt", a.requestText);
    if (a.requestTruncated) element(bottom, "p", "Sent prompt truncated.", "muted");
  }

  // 4. Source & Technical Telemetry (collapsible)
  const details = element(bottom, "details");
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
  row(
    details,
    "Requested",
    [a.requestedModel, a.modelRole, a.requireModelRole ? "required" : ""].filter(Boolean).join(" · "),
  );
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

function inspect() {
  const n = nodes.get(selected);
  if (!n) return;
  const cardMeta = cards.get(selected)?.card;
  const wrapper = cardMeta?.wrapperId ? nodes.get(cardMeta.wrapperId) : undefined;
  byId("heading").textContent = cardTitle(selected);

  const calls = state.calls.filter((c) => c.nodeId === selected);
  if (n.kind !== "agent" || !calls.length) {
    mounted = undefined;
    dialogue = undefined;
    body.replaceChildren();
    const metaLine = [
      cardMeta?.stage ? "stage · " + cardMeta.stage : "",
      cardMeta?.subworkflow || "",
      n.kind + (n.line ? " · lines " + n.line + "–" + n.endLine : ""),
    ]
      .filter(Boolean)
      .join(" · ");
    element(body, "small", metaLine);
    renderChildDisposition(body, cardMeta);
    if (n.kind !== "agent") {
      row(body, "Coverage", n.badge);
      if (n.kind === "phase") row(body, "Stage", state.graph.meta.phases.find((p) => p.title === n.title)?.detail);
      row(body, "Child", n.child);
      row(body, "Key", n.key);
      row(body, "Label", n.label);
      row(body, "Declared options", n.options);
      row(body, "Routes", n.routes?.join(" · "));
      return;
    }
    element(body, "p", "Pre-run preview · not executed yet", "muted");
    row(body, "Coverage", n.badge || wrapper?.badge);
    row(body, "Label", n.label);
    row(body, "Declared options", n.options);
    row(body, "Routes", n.routes?.join(" · "));
    row(body, "Prompt template", n.prompt);
    return;
  }

  logical = calls.find((c) => c.id === logical?.id) || calls.at(-1);
  physical = logical.attempts.find((a) => a.callId === physical?.callId) || logical.attempts.at(-1);
  const a = physical,
    t = a.telemetry;
  const attemptKey = JSON.stringify([selected, logical.id, a.evidenceRunId, a.callId]);

  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const wasSearchFocused = Boolean(dialogue?.search && activeEl === dialogue.search);
  const selStart = wasSearchFocused ? dialogue.search.selectionStart : null;
  const selEnd = wasSearchFocused ? dialogue.search.selectionEnd : null;

  if (mounted?.key === attemptKey && dialogue?.identity === attemptKey) {
    renderAttemptTop(mounted.top, n, cardMeta, calls, a);
    if (isOfflineMode() && mounted.openTabBtn) {
      mounted.openTabBtn.remove();
      mounted.openTabBtn = null;
    }
    dialogue.sync(a, t);
    renderAttemptBottom(mounted.bottom, n, wrapper, a, t);
  } else {
    body.replaceChildren();
    const top = element(body, "div", null, "meta-slot");
    top.id = "meta-slot";
    const dialogueSlot = element(body, "div", null, "dialogue-slot");
    dialogueSlot.id = "dialogue-slot";
    const bottom = element(body, "div", null, "tail-slot");
    bottom.id = "tail-slot";

    renderAttemptTop(top, n, cardMeta, calls, a);
    const dHead = element(dialogueSlot, "div", null, "dialogue-head");
    element(dHead, "h3", "Dialogue");
    const actions = element(dHead, "div", null, "chips");
    const isExpanded = panel.dataset.expanded === "true";
    const expandBtn = button(actions, isExpanded ? "Collapse" : "Expand", () => toggleExpanded(expandBtn), isExpanded);
    let openTabBtn = null;
    if (!isOfflineMode() && typeof window !== "undefined" && typeof window.open === "function") {
      openTabBtn = button(actions, "Open in new tab", () => {
        window.open("./?call=" + encodeURIComponent(a.evidenceRunId + "/" + a.callId), "_blank", "noopener");
      });
    }
    const session = createDialogueSession(a, t, attemptKey);
    dialogueSlot.append(session.shell);
    renderAttemptBottom(bottom, n, wrapper, a, t);
    mounted = { key: attemptKey, top, dialogueSlot, bottom, openTabBtn };
  }

  if (
    wasSearchFocused &&
    dialogue?.search &&
    typeof document !== "undefined" &&
    document.activeElement !== dialogue.search
  ) {
    dialogue.search.focus?.();
    if (selStart != null && selEnd != null && typeof dialogue.search.setSelectionRange === "function") {
      dialogue.search.setSelectionRange(selStart, selEnd);
    }
  }
}
`;
