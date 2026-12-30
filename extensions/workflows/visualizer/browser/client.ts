import { viewerRunPathScript } from "./run-path.js";
import { viewerCanvasScript } from "./canvas.js";
import { viewerDialogueScript } from "./dialogue.js";
import { viewerInspectorScript } from "./inspector.js";
import { viewerInspectorStructureScript } from "./inspector-structure.js";
import { viewerMarkdownScript } from "./markdown.js";

/** Fixed, dependency-free browser program. No source strings are interpolated here. */
export const viewerClient =
  String.raw`
"use strict";
const byId = (id) => document.getElementById(id);
const canvas = byId("canvas"),
  map = byId("map"),
  panel = byId("panel"),
  panelResizer = byId("panel-resizer"),
  body = byId("body");
let state,
  selected,
  selectedEdgeId,
  panelWidth = null,
  logical,
  physical,
  previous,
  zoom = 1,
  stream,
  dialogue,
  mounted,
  terminalOffline = false,
  dialogueFilter = "all",
  dialogueSender = "all",
  dialogueQuery = "",
  techOpen = false,
  didInitialDeepLink = false;
const offline = byId("state");
const isOfflineMode = () => Boolean(offline || terminalOffline);
const nodes = new Map(),
  cards = new Map(),
  bars = new Map(),
  frames = new Map(),
  edges = new Map();

function element(parent, tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = String(text);
  if (cls) el.className = cls;
  parent.append(el);
  return el;
}
function button(parent, label, action, active) {
  const el = element(parent, "button", label);
  el.onclick = action;
  el.setAttribute("aria-pressed", String(!!active));
  return el;
}
function shape(parent, tag, attributes, text) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value));
  if (text != null) el.textContent = String(text);
  parent.append(el);
  return el;
}
function statusBadge(status) {
  if (status === "running") return "● running";
  if (status === "completed") return "✓ completed";
  if (status === "failed") return "✕ failed";
  if (status === "unavailable") return "✕ unavailable";
  if (status === "replayed") return "↺ replayed";
  if (status === "queued") return "◌ queued";
  if (status === "skipped") return "↷ skipped";
  if (status === "cancelled") return "⊘ cancelled";
  if (status === "awaiting_operator") return "◐ awaiting operator";
  return status || "";
}
function sceneGeometryKey(scene) {
  return JSON.stringify(scene, (k, v) =>
    k === "status" || k === "statusLabel" || k === "markerEnd" || k === "childDisposition" || k === "chosen"
      ? undefined
      : v,
  );
}
function syncSceneData(scene) {
  for (const card of scene.cards) {
    const entry = cards.get(card.id);
    if (entry) entry.card = card;
  }
  for (const bar of scene.bars || []) {
    const entry = bars.get(bar.id);
    if (entry) entry.bar = bar;
  }
  const edgeById = new Map(scene.edges.map((e) => [e.id, e]));
  for (const [edgeId, entry] of edges) {
    const nextEdge = edgeById.get(edgeId);
    if (nextEdge) entry.edge = nextEdge;
  }
}
function markerForEdge(kind, status) {
  if (kind === "feedback") return "url(#arrow-feedback)";
  if (status === "running") return "url(#arrow-running)";
  if (status === "completed" || status === "replayed") return "url(#arrow-completed)";
  if (status === "failed" || status === "unavailable") return "url(#arrow-failed)";
  return "url(#arrow)";
}
function cardTitle(id) {
  if (id === "__workflow_start__") return state?.graph?.meta?.name || "Workflow start";
  const card = displayedCard(id) ?? cards.get(id)?.card;
  if (card) return card.lines.join(" ");
  const bar = state?.scene?.bars?.find((b) => b.nodeId === id && b.role === "fork");
  if (bar?.label) return bar.label;
  const frame = state?.scene?.frames?.find((f) => f.nodeId === id);
  if (frame?.title) return frame.title;
  return nodes.get(id)?.title || id;
}
function select(id, logicalId) {
  if (!id || id === "__workflow_start__") return;
  const opening = panel.hidden;
  const changed = id !== selected || Boolean(selectedEdgeId) || (logicalId && logicalId !== logical?.id);
  selectedEdgeId = undefined;
  selected = id;
  if (changed) {
    logical = logicalId ? state.calls.find((c) => c.id === logicalId) : undefined;
    physical = undefined;
    dialogueFilter = dialogueSender = "all";
    dialogueQuery = "";
    panel.scrollTop = 0;
  }
  panel.hidden = false;
  syncPanelSize();
  inspect();
  if (opening && runPath()) centerCard(displayedCard(selected, logical?.id));
  if (changed) panel.scrollTop = 0;
  update();
}
function selectEdge(edgeId) {
  const changed = edgeId !== selectedEdgeId || Boolean(selected);
  selected = undefined;
  selectedEdgeId = edgeId;
  if (changed) {
    logical = physical = undefined;
    dialogue = undefined;
    mounted = undefined;
    panel.scrollTop = 0;
  }
  panel.hidden = false;
  syncPanelSize();
  inspect();
  if (changed) panel.scrollTop = 0;
  update();
}
function closePanel() {
  byId("call-navigation").hidden = true;
  body.replaceChildren();
  panel.hidden = true;
  delete panel.dataset.expanded;
  selected = undefined;
  selectedEdgeId = undefined;
  logical = physical = undefined;
  dialogue = undefined;
  mounted = undefined;
  syncPanelSize();
  update();
}
byId("close").onclick = closePanel;
const panelExpandBtn = byId("panel-expand");
if (panelExpandBtn) {
  panelExpandBtn.onclick = () => {
    toggleExpanded();
  };
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePanel();
});
function timer(attempt) {
  if (attempt.durationMs != null) return (attempt.durationMs / 1000).toFixed(1) + "s";
  if (attempt.status !== "running" || isOfflineMode()) return "";
  const elapsed = Date.now() - Date.parse(attempt.startedAt);
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) + "s" : "";
}
function updateActivity() {
  const label = byId("activityText");
  const focusBtn = byId("focus-active");
  if (!label || !state) return;
  if (!state.runId) {
    label.textContent = "";
    if (focusBtn) focusBtn.hidden = true;
    return;
  }
  const latestAttempts = state.calls.map((c) => ({ call: c, attempt: c.attempts.at(-1) }));
  const activeCalls = latestAttempts.filter((x) => x.attempt && !x.attempt.terminal);
  const doneCount = latestAttempts.filter(
    (x) => x.attempt && (x.attempt.status === "completed" || x.attempt.status === "replayed"),
  ).length;
  const failedCalls = latestAttempts.filter(
    (x) => x.attempt && (x.attempt.status === "failed" || x.attempt.status === "unavailable"),
  );
  const runningPhases = [...nodes.values()].filter((n) => n.kind === "phase" && n.status === "running");
  const currentPhase = runningPhases.at(-1)?.title;

  if (state.status === "running" || state.status === "running / initial snapshot" || activeCalls.length > 0) {
    const names = activeCalls.slice(0, 3).map((x) => cardTitle(x.call.nodeId));
    const activeSummary = activeCalls.length
      ? activeCalls.length + " active (" + names.join(", ") + (activeCalls.length > 3 ? ", …" : "") + ")"
      : "waiting for next agent";
    const parts = [
      "Now running" + (currentPhase ? ": " + currentPhase : ""),
      activeSummary,
      doneCount ? doneCount + " completed" : "",
      failedCalls.length ? failedCalls.length + " failed" : "",
    ].filter(Boolean);
    label.textContent = parts.join(" · ");
    if (focusBtn) {
      const targetId = activeCalls[0]?.call.nodeId;
      focusBtn.textContent = "Focus active";
      focusBtn.hidden = !targetId;
      focusBtn.onclick = () => {
        centerCard(displayedCard(targetId, activeCalls[0]?.call.id));
      };
    }
    return;
  }

  if (focusBtn) {
    const last = state.calls.at(-1);
    const target = failedCalls[0]?.call ?? last;
    const finalDecision = state.returnedFailure?.decision;
    const lastIsDecision = finalDecision && last?.attempts.at(-1)?.choiceDecision?.value === finalDecision;
    const showTarget = runPath() && target && state.calls.length > 1 &&
      (failedCalls.length || (state.returnedFailure && !lastIsDecision));
    focusBtn.hidden = !showTarget;
    if (showTarget) {
      focusBtn.textContent = failedCalls.length ? "View agent issue" : "View last call";
      focusBtn.onclick = () => jumpToCall(target);
    }
  }
  const total = latestAttempts.length;
  if (state.status === "completed") {
    label.textContent = total ? "Completed · " + doneCount + "/" + total + " agent calls finished" : "Completed";
  } else if (state.status === "failed") {
    const failedNames = failedCalls.slice(0, 2).map((x) => cardTitle(x.call.nodeId));
    label.textContent = [
      state.returnedFailure?.kind === "ok-false" ? "Workflow returned ok: false" :
        state.returnedFailure?.kind === "partial" ? "Workflow returned a partial result" :
        state.returnedFailure ? "Workflow returned a failure status" : "",
      failedNames.length ? "Agent issue: " + failedNames.join(", ") : "",
      total ? doneCount + "/" + total + " agent calls completed" : "No agent calls recorded",
    ].filter(Boolean).join(" · ");
  } else {
    const head = state.status ? state.status[0].toUpperCase() + state.status.slice(1) : "Finished";
    label.textContent = total ? head + " · " + doneCount + "/" + total + " agent calls finished" : head;
  }
}
function update() {
  if (!state.runId) {
    for (const [id, {group}] of cards) {
      if (group.onclick) group.setAttribute("aria-pressed", String(id === selected));
    }
    updateActivity();
    return;
  }
  for (const [id, entry] of cards) {
    const { nodeId = id, logicalId } = entry.card;
    const n = nodes.get(nodeId);
    const rawStatus = logicalId || entry.card.wrapperId ? entry.card.status || "" : n?.status ?? entry.card.status ?? "";
    const a = n?.kind === "agent" && state.calls.findLast((c) => logicalId ? c.id === logicalId : c.nodeId === id)?.attempts.at(-1);
    const notReached = state.runId && n?.kind === "agent" && !rawStatus && !a;
    entry.group.dataset.status = notReached ? "not-reached" : rawStatus;
    entry.group.setAttribute(
      "aria-pressed",
      String(
        (nodeId === selected && (!logicalId || logicalId === logical?.id)) ||
          Boolean(entry.card.wrapperId && entry.card.wrapperId === selected) ||
          Boolean(entry.card.aliasIds && entry.card.aliasIds.includes(selected)),
      ),
    );
    if (entry.status) {
      entry.status.textContent = notReached
        ? "Not reached"
        : rawStatus === (entry.card.status || "") && entry.card.statusLabel != null
          ? entry.card.statusLabel
          : statusBadge(rawStatus);
    }
    for (const item of entry.choiceEls || []) {
      const latestChoice = entry.card.choices?.find((c) => c.id === item.choice.id);
      const chosen = logicalId ? Boolean(latestChoice?.chosen) : latestChoice?.chosen ?? nodes.get(item.choice.id)?.status === "completed";
      const fallback = chosen && a?.choiceDecision?.source === "fallback";
      item.pill.setAttribute("class", fallback ? "choice-pill fallback" : chosen ? "choice-pill chosen" : "choice-pill");
      item.textEl.textContent = (fallback ? "↪ " : chosen ? "✓ " : "") + item.choice.label;
    }
    if (a && entry.telemetry) {
      const model = a.executedModel?.split("/").at(-1);
      entry.telemetry.textContent = [
        timer(a),
        model?.length > 21 ? model.slice(0, 20) + "…" : model,
      ].filter(Boolean).join(" · ");
    } else if (entry.telemetry) {
      entry.telemetry.textContent = "";
    }
  }
  for (const [, entry] of bars) {
    const st = entry.bar.status ?? nodes.get(entry.bar.nodeId)?.status ?? "";
    entry.el.dataset.status = st;
    entry.el.setAttribute("aria-pressed", String(entry.bar.nodeId === selected));
  }
  const frameByNodeId = new Map((state.scene.frames || []).map((f) => [f.nodeId, f]));
  for (const [id, { group, head }] of frames) {
    group.dataset.status = frameByNodeId.get(id)?.status ?? nodes.get(id)?.status ?? "";
    head.setAttribute("aria-pressed", String(id === selected));
  }
  for (const [edgeId, entry] of edges) {
    const { group, line, edge } = entry;
    const st = edge.status ?? "";
    const isSel = edgeId === selectedEdgeId;
    group.dataset.status = st;
    if (group.onclick) group.setAttribute("aria-pressed", String(isSel));
    line.dataset.status = st;
    line.setAttribute(
      "marker-end",
      isSel
        ? "url(#arrow-selected)"
        : edge.markerEnd && st === (edge.status ?? "")
          ? edge.markerEnd
          : markerForEdge(edge.kind, st),
    );
  }
  updateActivity();
  const clock = byId("clock");
  if (clock && physical) clock.textContent = timer(physical);
}
` +
  viewerRunPathScript +
  viewerCanvasScript +
  viewerMarkdownScript +
  viewerInspectorStructureScript +
  viewerDialogueScript +
  viewerInspectorScript +
  String.raw`
function applyDeepLinkIfRequested() {
  if (didInitialDeepLink || !state) return;
  didInitialDeepLink = true;
  if (typeof location === "undefined" || !location.search) return;
  try {
    const raw = new URLSearchParams(location.search).get("call");
    if (!raw) return;
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash === raw.length - 1) return;
    const runId = raw.slice(0, slash);
    const callId = raw.slice(slash + 1);
    for (const c of state.calls) {
      const att = c.attempts.find((a) => a.evidenceRunId === runId && a.callId === callId);
      if (att) {
        selectedEdgeId = undefined;
        selected = c.nodeId;
        logical = c;
        physical = att;
        panel.dataset.expanded = "true";
        panel.hidden = false;
        syncPanelSize();
        panel.scrollTop = 0;
        inspect();
        centerCard(displayedCard(selected, c.id));
        update();
        return;
      }
    }
  } catch {}
}
function apply(next) {
  const first = !state;
  const prevWrapperId = selected ? cards.get(selected)?.card.wrapperId : undefined;
  const prevWidth = state?.scene.width;
  state = selectView(next);
  nodes.clear();
  function visit(list) {
    for (const node of list) {
      nodes.set(node.id, node);
      node.lanes.forEach(visit);
    }
  }
  visit(state.graph.nodes);
  byId("name").textContent = state.graph.meta.name;
  byId("summary").textContent = state.runId
    ? (isOfflineMode() ? "Saved run " : "Run ") + state.runId + (state.returnedFailure?.decision ? " · " + state.status : "")
    : [state.graph.meta.profile, state.graph.meta.description].filter(Boolean).join(" · ");
  byId("status").hidden = !state.runId;
  const decision = state.returnedFailure?.decision;
  byId("status").textContent = decision ? "Decision: " + decision :
    state.status === "failed" ? "Workflow failed" : state.status || "";
  byId("status").dataset.status = decision ? "returned" : state.status || "";
  const hasEmbeddedDialogue = Boolean(state.excerpts?.some((e) => e.items?.length));
  const hasUnavailableDialogue = state.calls.some((c) => c.attempts.some((a) => a.telemetry?.status === "unavailable"));
  byId("notice").textContent = [
    ...(showWorkflow ? [] : state.graph.warnings),
    state.truncated
      ? "Some dialogue activity is excerpted. Full transcript: /workflows view " + state.runId
      : terminalOffline && state.runId
        ? (hasEmbeddedDialogue && !hasUnavailableDialogue
            ? "Run settled · showing embedded dialogue."
            : hasUnavailableDialogue
              ? "Run settled · dialogue unavailable."
              : "Run settled.") +
          " Use /workflows view " +
          state.runId +
          " for full transcripts."
        : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const key = (state.runId ? "run" : "diagram") + sceneGeometryKey(state.scene);
  if (previous !== key) {
    draw(state.scene);
    previous = key;
  } else {
    syncSceneData(state.scene);
  }
  if (selected && runPath() && !displayedCard(selected, logical?.id)) closePanel();
  if (selected && !runPath() && !cards.has(selected)) {
    const remapped = state.scene.cards.find((c) => c.aliasIds?.includes(selected) || c.wrapperId === selected);
    if (remapped) {
      selected = remapped.id;
      logical = physical = undefined;
      panel.scrollTop = 0;
    } else if (!nodes.has(selected) && prevWrapperId && cards.has(prevWrapperId)) {
      selected = prevWrapperId;
      logical = physical = undefined;
      panel.scrollTop = 0;
    }
  }
  if (first) {
    fitWorkspaceHeight();
    scale(Math.min(1, Math.max(0.55, ((canvas.clientWidth || 360) - 24) / state.scene.width)));
    if (map.clientWidth != null && canvas.clientWidth != null) {
      canvas.scrollLeft = Math.max(0, (map.clientWidth - canvas.clientWidth) / 2);
    }
    applyDeepLinkIfRequested();
  } else if (state.scene.width !== prevWidth && runPath()) {
    centerCard(displayedCard(selected, logical?.id) ?? state.scene.cards[0]);
  }
  fitWorkspaceHeight();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(fitWorkspaceHeight);
  if ((selectedEdgeId && edges.has(selectedEdgeId)) || (selected && nodes.has(selected))) {
    preserveInspectorPosition(inspect);
  } else if (selected || selectedEdgeId) closePanel();
  update();
}
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("Viewer unavailable");
  return response.json();
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("resize", () => {
    fitWorkspaceHeight();
    if (!panel.hidden) syncPanelSize();
  });
}
async function start() {
  fitWorkspaceHeight();
  if (offline) {
    apply(JSON.parse(offline.textContent));
    return;
  }
  const capability = location.hash.slice(1);
  if (capability) {
    const auth = await fetch("./api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capability }),
    });
    if (!auth.ok) throw new Error("Access denied");
    history.replaceState(null, "", location.pathname + (location.search || ""));
  }
  apply(await json("./api/state"));
  stream = new EventSource("./events");
  stream.onmessage = (e) => apply(JSON.parse(e.data));
  stream.addEventListener("state", stream.onmessage);
  stream.addEventListener("terminal", (e) => {
    stream.close();
    const next = JSON.parse(e.data);
    if (Array.isArray(next.excerpts)) terminalOffline = true;
    apply(next);
  });
  stream.onerror = () => {
    if (state?.runId) byId("status").textContent = "Connection interrupted";
  };
  setInterval(update, 1000);
}
start().catch(() => {
  byId("notice").textContent = "Viewer unavailable. Open the complete link from the workflow.";
});
`;
