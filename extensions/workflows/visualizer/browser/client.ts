/** Fixed, dependency-free browser program. No source strings are interpolated here. */
export const viewerClient = String.raw`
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
  dialogue;
const offline = byId("state");
const nodes = new Map(),
  cards = new Map(),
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
function scale(value) {
  if (!state) return;
  zoom = Math.min(2, Math.max(0.12, value));
  map.style.width = state.scene.width * zoom + "px";
  map.style.height = state.scene.height * zoom + "px";
  byId("fit").textContent = Math.round(zoom * 100) + "%";
}
byId("in").onclick = () => scale(zoom * 1.2);
byId("out").onclick = () => scale(zoom / 1.2);
byId("fit").onclick = () => scale(Math.min(1, canvas.clientWidth / state.scene.width));
function draw(scene) {
  map.replaceChildren();
  cards.clear();
  edges.clear();
  map.setAttribute("viewBox", "0 0 " + scene.width + " " + scene.height);
  for (const box of scene.loops)
    shape(map, "rect", { class: "loop", rx: 20, x: box.x, y: box.y, width: box.width, height: box.height });
  for (const edge of scene.edges) {
    const line = shape(map, "path", { "data-edge-id": edge.id, class: edge.kind, d: edge.path });
    edges.set(line, edge.target);
  }
  for (const card of scene.cards) {
    const group = shape(map, "g", {
      "data-node-id": card.id,
      transform: "translate(" + card.x + " " + card.y + ")",
      tabindex: 0,
      role: "button",
      "aria-label": card.lines.join(" "),
    });
    group.dataset.kind = card.kind;
    shape(group, "rect", { width: scene.cardWidth, height: card.height, rx: 12 });
    shape(group, "text", { x: 16, y: 21, class: "kind" }, card.kind.toUpperCase());
    const status = shape(group, "text", { x: 250, y: 21, "text-anchor": "end", class: "kind" });
    let y = 43;
    for (const line of card.lines) {
      shape(group, "text", { x: 16, y }, line);
      y += 19;
    }
    if (card.detail) {
      shape(group, "text", { x: 16, y, class: "small" }, card.detail);
      y += 19;
    }
    const telemetry = shape(group, "text", { x: 16, y, class: "small" });
    group.onclick = () => select(card.id);
    group.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(card.id);
      }
    };
    cards.set(card.id, { group, status, telemetry });
  }
  scale(zoom);
}
function select(id) {
  selected = id;
  logical = physical = undefined;
  panel.hidden = false;
  inspect();
  update();
}
byId("close").onclick = () => {
  panel.hidden = true;
  selected = undefined;
  dialogue = undefined;
  update();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") byId("close").click();
});
function timer(attempt) {
  if (attempt.durationMs != null) return (attempt.durationMs / 1000).toFixed(1) + "s";
  if (attempt.status !== "running" || offline) return "";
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
function update() {
  for (const [id, card] of cards) {
    const n = nodes.get(id);
    card.group.dataset.status = n.status || "";
    card.group.setAttribute("aria-pressed", String(id === selected));
    card.status.textContent = n.status || "";
    const a = n.kind === "agent" && state.calls.findLast((c) => c.nodeId === id)?.attempts.at(-1);
    if (a) {
      const t = a.telemetry;
      card.telemetry.textContent = [
        timer(a),
        a.executedModel?.slice(-12),
        t.contextPercent != null ? Math.round(t.contextPercent) + "%" : t.contextTokens,
        t.status==="ready"?"↻ " + t.compactionCount:t.status,
      ]
        .filter((x) => x != null && x !== "")
        .join(" · ");
    }
  }
  for (const [line, target] of edges) line.dataset.status = nodes.get(target)?.status || "";
  const clock = byId("clock");
  if (clock && physical) clock.textContent = timer(physical);
}
function row(key, value) {
  if (value === undefined || value === "") return;
  element(body, "h3", key);
  element(body, "pre", typeof value === "object" ? JSON.stringify(value, null, 2) : value);
}
function inspect() {
  const n = nodes.get(selected);
  if (!n) return;
  body.replaceChildren();
  byId("heading").textContent = n.title;
  element(body, "small", n.kind + (n.line ? " · lines " + n.line + "–" + n.endLine : ""));
  row("Coverage", n.badge);
  row("Label", n.label);
  row("Declared options", n.options);
  row("Routes", n.routes?.join(" · "));
  row("Prompt template", n.prompt);
  if (n.kind === "phase") row("Stage", state.graph.meta.phases.find((p) => p.title === n.title)?.detail);
  const calls = state.calls.filter((c) => c.nodeId === selected);
  if (!calls.length) {
    dialogue = undefined;
    return;
  }
  logical = calls.find((c) => c.id === logical?.id) || calls.at(-1);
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
  physical = logical.attempts.find((a) => a.callId === physical?.callId) || logical.attempts.at(-1);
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
  const a = physical,
    t = a.telemetry;
  element(body, "strong", a.status + "  ");
  element(body, "span", timer(a)).id = "clock";
  row("Evidence", a.evidenceRunId + " / " + a.callId + (a.round ? " · journal round " + a.round : ""));
  row("Requested", [a.requestedModel, a.modelRole, a.requireModelRole ? "required" : ""].filter(Boolean).join(" · "));
  row("Executed", [a.executedModel, a.thinking, a.modelRoleFallback].filter(Boolean).join(" · "));
  row("Output acceptance", a.outputAcceptance);
  row("Decision", a.choiceDecision);
  row("Failure", a.error || a.failureCause);
  if (a.replayed) row("Replayed answer", a.replaySourceRunId || "Recorded answer");
  else {
    row("Context", context(t));
    row(
      "Compactions",
      t.compactionCount + (t.tokensBefore.length ? " · tokensBefore " + t.tokensBefore.join(", ") : ""),
    );
  }
  element(body, "h3", "Dialogue");
  const identity = JSON.stringify([a.evidenceRunId, a.callId, a.terminal, t.status]);
  if (!offline && dialogue?.identity === identity) {
    body.append(dialogue.list);
    if (!a.terminal) dialogue.refresh();
    return;
  }
  const list = element(body, "div");
  function show(items) {
    for (const item of items) {
      const block = element(list, "article");
      element(block, "strong", item.kind);
      element(block, "pre", item.text);
    }
  }
  if (offline) {
    const excerpt = state.excerpts?.find((e) => e.evidenceRunId === a.evidenceRunId && e.callId === a.callId);
    if (excerpt) show(excerpt.items);
    else element(list, "p", t.status);
    return;
  }
  let cursor = 0,
    loading = false,
    more,
    placeholder;
  const session = {
    identity,
    list,
    refresh: () => {
      if (!more) page();
    },
  };
  dialogue = session;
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
      placeholder?.remove();
      cursor += data.items.length;
      show(data.items);
      if (!cursor) placeholder = element(list, "p", data.status);
      if (data.nextCursor != null) {
        more = button(list, "More messages", () => {
          more.remove();
          more = null;
          cursor = data.nextCursor;
          page();
        });
      }
    } catch {
      if (dialogue === session) {
        placeholder?.remove();
        placeholder = element(list, "p", "Transcript unavailable");
      }
    } finally {
      loading = false;
    }
  }
  page();
}
function apply(next) {
  const first = !state;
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
  byId("notice").textContent = [
    ...state.graph.warnings,
    state.truncated ? "Dialogue excerpts truncated. Use /workflows view " + state.runId + " for full transcripts." : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const key = JSON.stringify(state.scene);
  if (previous !== key) {
    draw(state.scene);
    previous = key;
  }
  if (first) {
    scale(Math.min(1, Math.max(0.78, canvas.clientWidth / state.scene.width)));
    canvas.scrollLeft = (map.clientWidth - canvas.clientWidth) / 2;
  }
  if (selected && nodes.has(selected)) {
    const scroll = panel.scrollTop;
    inspect();
    panel.scrollTop = scroll;
  } else if (selected) byId("close").click();
  update();
}
async function json(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error("Viewer unavailable");
  return response.json();
}
async function start() {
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
    history.replaceState(null, "", location.pathname);
  }
  apply(await json("./api/state"));
  stream = new EventSource("./events");
  stream.onmessage = (e) => apply(JSON.parse(e.data));
  stream.addEventListener("state", stream.onmessage);
  stream.addEventListener("terminal", (e) => {
    stream.close();
    apply(JSON.parse(e.data));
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
