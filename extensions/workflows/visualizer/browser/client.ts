import { viewerCanvasScript } from "./canvas.js";
import { viewerInspectorScript } from "./inspector.js";

/** Fixed, dependency-free browser program. No source strings are interpolated here. */
export const viewerClient =
  String.raw`
"use strict";
const byId = (id) => document.getElementById(id);
const canvas = byId("canvas"),
  map = byId("map"),
  panel = byId("panel"),
  body = byId("body");
let state,
  selected,
  logical,
  physical,
  previous,
  zoom = 1,
  stream,
  dialogue,
  mounted,
  terminalOffline = false,
  dialogueFilter = "all",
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
  for (const [line, oldEdge] of edges) {
    const nextEdge = edgeById.get(oldEdge.id);
    if (nextEdge) edges.set(line, nextEdge);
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
  const card = cards.get(id)?.card;
  if (card) return card.lines.join(" ");
  return nodes.get(id)?.title || id;
}
function select(id) {
  const changed = id !== selected;
  selected = id;
  if (changed) {
    logical = physical = undefined;
    dialogueFilter = "all";
    dialogueQuery = "";
    panel.scrollTop = 0;
  }
  panel.hidden = false;
  inspect();
  if (changed) panel.scrollTop = 0;
  update();
}
function closePanel() {
  panel.hidden = true;
  delete panel.dataset.expanded;
  selected = undefined;
  logical = physical = undefined;
  dialogue = undefined;
  mounted = undefined;
  update();
}
byId("close").onclick = closePanel;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePanel();
});
function timer(attempt) {
  if (attempt.durationMs != null) return (attempt.durationMs / 1000).toFixed(1) + "s";
  if (attempt.status !== "running" || isOfflineMode()) return "";
  const elapsed = Date.now() - Date.parse(attempt.startedAt);
  return Number.isFinite(elapsed) ? Math.max(0, Math.floor(elapsed / 1000)) + "s" : "";
}
function context(t) {
  const n = t.contextTokens,
    w = t.contextWindow,
    p = t.contextPercent;
  return (
    (n == null ? (t.compactionCount ? "post-compaction: unknown" : "unknown") : n.toLocaleString()) +
    (w ? " / " + w.toLocaleString() : "") +
    (p == null ? "" : " · " + p.toFixed(1) + "%")
  );
}
function updateActivity() {
  const label = byId("activityText");
  const focusBtn = byId("focus-active");
  if (!label || !state) return;
  if (!state.runId) {
    label.textContent = "Preview · workflow has not run yet";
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
      const targetId = activeCalls[0]?.call.nodeId || runningPhases[0]?.id;
      focusBtn.hidden = !targetId;
      focusBtn.onclick = () => {
        const entry = targetId ? cards.get(targetId) : undefined;
        if (!entry) return;
        const cx = (entry.card.x + entry.card.width / 2) * zoom;
        const cy = (entry.card.y + entry.card.height / 2) * zoom;
        canvas.scrollLeft = Math.max(0, Math.round(cx - (canvas.clientWidth || 360) / 2));
        canvas.scrollTop = Math.max(0, Math.round(cy - (canvas.clientHeight || 560) / 2));
      };
    }
    return;
  }

  if (focusBtn) focusBtn.hidden = true;
  const total = latestAttempts.length;
  if (state.status === "completed") {
    label.textContent = total ? "Completed · " + doneCount + "/" + total + " agent calls finished" : "Completed";
  } else if (state.status === "failed") {
    const failedNames = failedCalls.slice(0, 2).map((x) => cardTitle(x.call.nodeId));
    label.textContent = [
      "Failed",
      failedNames.length ? failedNames.join(", ") + " failed" : "",
      total ? doneCount + "/" + total + " finished" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  } else {
    const head = state.status ? state.status[0].toUpperCase() + state.status.slice(1) : "Finished";
    label.textContent = total ? head + " · " + doneCount + "/" + total + " agent calls finished" : head;
  }
}
function update() {
  for (const [id, entry] of cards) {
    const n = nodes.get(id);
    const rawStatus = entry.card.wrapperId ? entry.card.status || "" : n?.status ?? entry.card.status ?? "";
    entry.group.dataset.status = rawStatus;
    entry.group.setAttribute(
      "aria-pressed",
      String(
        id === selected ||
          Boolean(entry.card.wrapperId && entry.card.wrapperId === selected) ||
          Boolean(entry.card.aliasIds && entry.card.aliasIds.includes(selected)),
      ),
    );
    entry.status.textContent =
      rawStatus === (entry.card.status || "") && entry.card.statusLabel != null
        ? entry.card.statusLabel
        : statusBadge(rawStatus);
    for (const item of entry.choiceEls || []) {
      const latestChoice = entry.card.choices?.find((c) => c.id === item.choice.id);
      const chosen = latestChoice?.chosen ?? nodes.get(item.choice.id)?.status === "completed";
      item.pill.setAttribute("class", chosen ? "choice-pill chosen" : "choice-pill");
      item.textEl.textContent = chosen ? "✓ " + item.choice.label : item.choice.label;
    }
    const a = n?.kind === "agent" && state.calls.findLast((c) => c.nodeId === id)?.attempts.at(-1);
    if (a && entry.telemetry) {
      const t = a.telemetry;
      entry.telemetry.textContent = [
        timer(a),
        a.executedModel?.slice(-14),
        t.contextPercent != null ? Math.round(t.contextPercent) + "%" : t.contextTokens,
        t.status === "ready" ? "↻ " + t.compactionCount : t.status,
      ]
        .filter((x) => x != null && x !== "")
        .join(" · ");
    } else if (entry.telemetry) {
      entry.telemetry.textContent = "";
    }
  }
  for (const [, entry] of bars) {
    const st = entry.bar.status ?? nodes.get(entry.bar.nodeId)?.status ?? "";
    entry.el.dataset.status = st;
    if (entry.bar.role === "fork") entry.el.setAttribute("aria-pressed", String(entry.bar.nodeId === selected));
  }
  const frameByNodeId = new Map((state.scene.frames || []).map((f) => [f.nodeId, f]));
  for (const [id, frameEl] of frames) {
    frameEl.dataset.status = frameByNodeId.get(id)?.status ?? nodes.get(id)?.status ?? "";
  }
  for (const [line, edge] of edges) {
    const st = edge.status ?? nodes.get(edge.target)?.status ?? "";
    line.dataset.status = st;
    line.setAttribute(
      "marker-end",
      edge.markerEnd && st === (edge.status ?? "") ? edge.markerEnd : markerForEdge(edge.kind, st),
    );
  }
  updateActivity();
  const clock = byId("clock");
  if (clock && physical) clock.textContent = timer(physical);
}
` +
  viewerCanvasScript +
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
        selected = c.nodeId;
        logical = c;
        physical = att;
        panel.dataset.expanded = "true";
        panel.hidden = false;
        panel.scrollTop = 0;
        inspect();
        update();
        return;
      }
    }
  } catch {}
}
function apply(next) {
  const first = !state;
  const prevWrapperId = selected ? cards.get(selected)?.card.wrapperId : undefined;
  state = next;
  nodes.clear();
  function visit(list) {
    for (const node of list) {
      nodes.set(node.id, node);
      node.lanes.forEach(visit);
    }
  }
  visit(state.graph.nodes);
  byId("name").textContent = state.graph.meta.name;
  byId("summary").textContent = [state.graph.meta.profile, state.graph.meta.description].filter(Boolean).join(" · ");
  byId("status").textContent = state.status;
  const hasEmbeddedDialogue = Boolean(state.excerpts?.some((e) => e.items?.length));
  const hasUnavailableDialogue = state.calls.some((c) => c.attempts.some((a) => a.telemetry?.status === "unavailable"));
  byId("notice").textContent = [
    ...state.graph.warnings,
    state.truncated
      ? "Dialogue excerpts truncated. Use /workflows view " + state.runId + " for full transcripts."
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
  const key = sceneGeometryKey(state.scene);
  if (previous !== key) {
    draw(state.scene);
    previous = key;
  } else {
    syncSceneData(state.scene);
  }
  if (selected && !cards.has(selected)) {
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
  }
  fitWorkspaceHeight();
  if (selected && nodes.has(selected)) {
    const scroll = panel.scrollTop;
    inspect();
    panel.scrollTop = scroll;
  } else if (selected) closePanel();
  update();
}
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("Viewer unavailable");
  return response.json();
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("resize", fitWorkspaceHeight);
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
    byId("status").textContent = "Connection interrupted";
  };
  setInterval(update, 1000);
}
start().catch(() => {
  byId("notice").textContent = "Viewer unavailable. Open the complete link from the workflow.";
});
`;
