/** Fixed, dependency-free browser canvas, SVG drawing, zoom, and drag-to-pan module. */
export const viewerCanvasScript = String.raw`
function fitWorkspaceHeight() {
  if (typeof window === "undefined") return;
  const viewportH =
    window.innerHeight ||
    (typeof document !== "undefined" ? document.documentElement?.clientHeight : 0) ||
    0;
  if (!(viewportH > 300)) return;
  const main = byId("workspace");
  if (!main) return;
  const top =
    typeof main.offsetTop === "number" && main.offsetTop > 0
      ? main.offsetTop
      : typeof main.getBoundingClientRect === "function"
        ? Math.max(0, main.getBoundingClientRect().top)
        : 0;
  if (Number.isFinite(top)) main.style.height = Math.max(320, Math.floor(viewportH - top)) + "px";
}
if (typeof ResizeObserver === "function" && typeof document !== "undefined") {
  try {
    const ro = new ResizeObserver(() => fitWorkspaceHeight());
    for (const el of [document.querySelector?.("header"), byId("activity"), byId("notice"), document.documentElement]) {
      if (el) ro.observe(el);
    }
  } catch {}
}
function clampPanelWidth(rawWidth) {
  const ws = byId("workspace");
  const wsW = ws?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0) || 1000;
  if (wsW <= 560) return Math.max(220, Math.floor(wsW * 0.92));
  const maxW = Math.max(260, Math.floor(wsW - 220));
  const minW = Math.min(260, maxW);
  return Math.max(minW, Math.min(maxW, Math.round(rawWidth)));
}
function syncPanelSize() {
  const expandToolbar = byId("panel-expand");
  const isExpanded = panel.dataset.expanded === "true";
  const ws = byId("workspace");
  const wsW = ws?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0) || 1000;
  const mobile = wsW <= 560;
  if (panelResizer) panelResizer.hidden = panel.hidden || mobile;
  if (isExpanded || mobile) {
    panel.style.flexBasis = "";
    panel.style.width = "";
  } else if (panelWidth != null) {
    const w = clampPanelWidth(panelWidth);
    panelWidth = w;
    panel.style.flexBasis = w + "px";
    panel.style.width = w + "px";
  } else {
    panel.style.flexBasis = "";
    panel.style.width = "";
  }
  if (expandToolbar) {
    expandToolbar.textContent = isExpanded ? "Default" : "Wide";
    expandToolbar.setAttribute("aria-pressed", String(isExpanded));
  }
}
function setPanelWidth(nextWidth) {
  delete panel.dataset.expanded;
  panelWidth = nextWidth == null ? null : clampPanelWidth(nextWidth);
  syncPanelSize();
}
function scale(value) {
  if (!state) return;
  zoom = Math.min(2, Math.max(0.12, value));
  map.style.width = state.scene.width * zoom + "px";
  map.style.height = state.scene.height * zoom + "px";
  const fitBtn = byId("fit");
  if (fitBtn) fitBtn.textContent = "Fit width · " + Math.round(zoom * 100) + "%";
}
function fitWidth() {
  if (!state) return;
  const available = Math.max(200, (canvas.clientWidth || 360) - 24);
  scale(Math.min(1, available / state.scene.width));
}
function fitAll() {
  if (!state) return;
  const availW = Math.max(200, (canvas.clientWidth || 360) - 24);
  const availH = Math.max(200, (canvas.clientHeight || 560) - 80);
  scale(Math.min(1, availW / state.scene.width, availH / state.scene.height));
}
byId("in").onclick = () => scale(zoom * 1.2);
byId("out").onclick = () => scale(zoom / 1.2);
byId("fit").onclick = fitWidth;
const fitAllBtn = byId("fitAll");
if (fitAllBtn) fitAllBtn.onclick = fitAll;

function drawMarkers(parent) {
  const defs = shape(parent, "defs", {});
  const specs = [
    ["arrow", "#8aa59b"],
    ["arrow-running", "#1470d2"],
    ["arrow-completed", "#1b9a76"],
    ["arrow-failed", "#bc4539"],
    ["arrow-feedback", "#8a63c4"],
    ["arrow-selected", "#0e7b65"],
  ];
  for (const [id, color] of specs) {
    const marker = shape(defs, "marker", {
      id,
      viewBox: "0 0 10 10",
      refX: 8.5,
      refY: 5,
      markerWidth: 6.5,
      markerHeight: 6.5,
      orient: "auto",
    });
    shape(marker, "path", { d: "M 1 1.5 L 9 5 L 1 8.5 z", fill: color });
  }
}

function bindActivate(el, fn) {
  el.onclick = fn;
  el.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fn();
    }
  };
}

function draw(scene) {
  const diagram = !state.runId;
  map.dataset.view = diagram ? "workflow" : "run";
  map.replaceChildren();
  cards.clear();
  bars.clear();
  frames.clear();
  edges.clear();
  map.setAttribute("viewBox", "0 0 " + scene.width + " " + scene.height);
  drawMarkers(map);

  for (const frame of scene.frames || []) {
    const g = shape(map, "g", {
      class: "frame frame-" + frame.kind,
      "data-kind": frame.kind,
    });
    g.dataset.kind = frame.kind;
    shape(g, "rect", { class: "frame-box", rx: 16, x: frame.x, y: frame.y, width: frame.width, height: frame.height });
    const head = shape(g, "g", {
      class: diagram ? "frame-caption" : "frame-head",
      ...(diagram ? {} : { "data-node-id": frame.nodeId, tabindex: 0, role: "button" }),
      "aria-label": frame.title,
    });
    if (!diagram) shape(head, "rect", {
      class: "frame-head-hit",
      rx: 16,
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: 32,
    });
    shape(head, "text", { class: "frame-title", x: frame.x + 14, y: frame.y + 21 }, frame.title);
    if (frame.subtitle) {
      shape(
        head,
        "text",
        { class: "frame-sub", x: frame.x + frame.width - 14, y: frame.y + 21, "text-anchor": "end" },
        frame.subtitle,
      );
    }
    if (!diagram) bindActivate(head, () => select(frame.nodeId));
    frames.set(frame.nodeId, { group: g, head });
  }

  for (const edge of scene.edges) {
    const decision = runPath() && edge.transition === "decision";
    const interactive = decision || (!diagram && !runPath() && edge.transition !== "entry");
    const eg = shape(map, "g", {
      class: interactive ? "edge-group" : "connector",
      "data-kind": edge.kind,
      ...(decision ? { "data-choice-link": "true" } : {}),
      ...(interactive ? {
        "data-edge-id": edge.id, tabindex: 0, role: "button",
        "aria-label": decision ? "Open " + scene.cards.find((c) => c.id === edge.toId)?.lines.join(" ") + " after " + edge.label?.text : edgeLabel(edge),
      } : {}),
    });
    if (interactive) shape(eg, "path", { class: "edge-hit", d: edge.path });
    const line = shape(eg, "path", {
      ...(interactive ? { "data-edge-id": edge.id } : {}),
      class: "edge " + edge.kind,
      d: edge.path,
      "marker-end": edge.markerEnd ?? markerForEdge(edge.kind, ""),
    });
    for (const label of edge.label ? [edge.label, ...(edge.label.more ?? [])] : []) {
      const pillW = Math.round(Math.max(36, label.text.length * 6.8 + 16));
      const cls = edge.kind === "feedback" ? "edge-label edge-label-feedback" : "edge-label";
      const lbl = shape(eg, "g", { class: cls, "data-transition": edge.transition ?? "" });
      shape(lbl, "rect", {
        x: Math.round(label.x - pillW / 2),
        y: Math.round(label.y - 10),
        width: pillW,
        height: 20,
        rx: 10,
      });
      shape(lbl, "text", { x: label.x, y: label.y + 4, "text-anchor": "middle" }, label.text);
    }
    if (interactive) bindActivate(eg, () => {
      if (!decision) return selectEdge(edge.id);
      const target = cards.get(edge.toId)?.card;
      const call = state.calls.find((c) => c.id === target?.logicalId);
      if (call) jumpToCall(call);
    });
    edges.set(edge.id, { group: eg, line, edge });
  }

  for (const bar of scene.bars || []) {
    if (bar.role === "fork") {
      const g = shape(map, "g", {
        class: "bar bar-fork",
        ...(diagram ? {} : { "data-node-id": bar.nodeId, tabindex: 0, role: "button" }),
        transform: "translate(" + bar.x + " " + bar.y + ")",
        "aria-label": bar.label || bar.kind,
      });
      g.dataset.kind = bar.kind;
      shape(g, "rect", { class: "select-ring", x: -4, y: -4, width: bar.width + 8, height: bar.height + 8, rx: 14 });
      shape(g, "rect", { class: "bar-box", width: bar.width, height: bar.height, rx: 10 });
      shape(
        g,
        "text",
        { class: "bar-label", x: Math.round(bar.width / 2), y: 22, "text-anchor": "middle" },
        bar.label || "",
      );
      if (!diagram) bindActivate(g, () => select(bar.nodeId));
      bars.set(bar.id, { el: g, bar });
    } else {
      const join = shape(map, "rect", {
        class: "bar-join",
        ...(diagram ? {} : { "data-node-id": bar.nodeId, tabindex: 0, role: "button" }),
        x: bar.x,
        y: bar.y,
        width: bar.width,
        height: bar.height,
        rx: 5,
        "aria-label": "Parallel join",
      });
      if (!diagram) bindActivate(join, () => select(bar.nodeId));
      bars.set(bar.id, { el: join, bar });
    }
  }

  for (const card of scene.cards) {
    if (card.kind === "start") {
      const group = shape(map, "g", {
        class: "card card-start",
        transform: "translate(" + card.x + " " + card.y + ")",
        "aria-label": "Workflow start",
      });
      group.dataset.kind = "start";
      shape(group, "rect", { class: "select-ring", x: -5, y: -5, width: card.width + 10, height: card.height + 10, rx: 24 });
      shape(group, "rect", { class: "card-box", width: card.width, height: card.height, rx: 19 });
      shape(
        group,
        "text",
        { x: Math.round(card.width / 2), y: 24, "text-anchor": "middle", class: "start-label" },
        card.lines[0] || "▶ Start",
      );
      continue;
    }
    const interactive = !diagram || card.kind === "agent";
    const group = shape(map, "g", {
      class: interactive ? "card" : "card annotation",
      ...(interactive ? { "data-node-id": card.nodeId ?? card.id, tabindex: 0, role: "button" } : {}),
      transform: "translate(" + card.x + " " + card.y + ")",
      "aria-label": card.lines.join(" "),
      ...(card.logicalId ? { "aria-description": card.eyebrow } : {}),
    });
    group.dataset.kind = card.kind;
    shape(group, "rect", { class: "select-ring", x: -5, y: -5, width: card.width + 10, height: card.height + 10, rx: 16 });
    shape(group, "rect", { class: "running-ring", x: -3, y: -3, width: card.width + 6, height: card.height + 6, rx: 14 });
    shape(group, "rect", { class: "card-box", width: card.width, height: card.height, rx: 12 });
    shape(group, "text", { x: 14, y: 20, class: "kind" }, (card.eyebrow || card.kind).toUpperCase());
    const status = diagram ? null : shape(group, "text", { x: card.width - 14, y: 20, "text-anchor": "end", class: "status-tag" });
    let y = 41;
    for (const line of card.lines) {
      shape(group, "text", { x: 14, y, class: "card-title" }, line);
      y += 19;
    }
    if (card.detail || card.exitNote) {
      shape(group, "text", { x: 14, y, class: "small" }, card.detail || card.exitNote);
      y += 18;
    }
    const choiceEls = [];
    if (card.choices?.length) {
      for (const choice of card.choices) {
        const { width: pw, x: cx, offset } = choice;
        const pill = shape(group, "g", { class: "choice-pill", "data-choice-id": choice.id });
        shape(pill, "rect", { x: cx, y: y + offset - 11, width: pw, height: 18, rx: 9 });
        const textEl = shape(
          pill,
          "text",
          { x: Math.round(cx + pw / 2), y: y + offset + 2, ...(choice.fit ? { textLength: pw - 16, lengthAdjust: "spacingAndGlyphs" } : {}), "text-anchor": "middle" },
          choice.label,
        );
        choiceEls.push({ choice, pill, textEl });
      }
      y += card.choices.at(-1).offset + 24;
    }
    const telemetry = !diagram && card.kind === "agent" ? shape(group, "text", { x: 14, y, class: "small" }) : null;
    if (interactive) bindActivate(group, () => select(card.nodeId ?? card.id, card.logicalId));
    cards.set(card.id, { group, status, telemetry, card, choiceEls });
  }
  scale(zoom);
}

function isInteractiveTarget(target) {
  let cur = target;
  while (cur && cur !== canvas) {
    const tag = (cur.tagName || cur.tag || "").toLowerCase();
    if (
      tag === "button" ||
      cur.dataset?.nodeId ||
      cur.dataset?.edgeId ||
      cur.attrs?.["data-node-id"] ||
      cur.attrs?.["data-edge-id"] ||
      cur.getAttribute?.("data-node-id") ||
      cur.getAttribute?.("data-edge-id")
    ) {
      return true;
    }
    cur = cur.parentNode || cur.parent;
  }
  return false;
}
let drag = null;
let suppressContextMenu = false;
function captureDragPointer(d) {
  if (!d || d.captured || d.pointerId == null || typeof canvas.setPointerCapture !== "function") return;
  try {
    canvas.setPointerCapture(d.pointerId);
    d.captured = true;
  } catch {}
}
function releaseDragCapture(d) {
  if (d?.captured && d.pointerId != null && typeof canvas.releasePointerCapture === "function") {
    try {
      canvas.releasePointerCapture(d.pointerId);
    } catch {}
  }
}
function onPointerDown(e) {
  suppressContextMenu = false;
  const button = e.button == null ? 0 : e.button;
  if (button !== 0 && button !== 1 && button !== 2) return;
  if (button === 0 && isInteractiveTarget(e.target)) return;
  if (drag) {
    releaseDragCapture(drag);
    delete canvas.dataset.dragging;
    drag = null;
  }
  if (button === 1) e.preventDefault?.();
  drag = {
    button,
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    scrollLeft: canvas.scrollLeft || 0,
    scrollTop: canvas.scrollTop || 0,
    moved: false,
    captured: false,
    contextSeen: false,
  };
  if (button !== 2) captureDragPointer(drag);
}
function onPointerMove(e) {
  if (!drag || (drag.pointerId != null && e.pointerId != null && e.pointerId !== drag.pointerId)) return;
  if (e.buttons === 0) {
    onPointerCancel(e);
    return;
  }
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.moved && Math.hypot(dx, dy) >= 5) {
    drag.moved = true;
    canvas.dataset.dragging = "true";
    captureDragPointer(drag);
  }
  if (drag.moved) {
    canvas.scrollLeft = drag.scrollLeft - dx;
    canvas.scrollTop = drag.scrollTop - dy;
  }
}
function onPointerUp(e) {
  if (!drag || (drag.pointerId != null && e.pointerId != null && e.pointerId !== drag.pointerId)) return;
  const finished = drag;
  drag = null;
  delete canvas.dataset.dragging;
  releaseDragCapture(finished);
  if (finished.button === 2 && finished.moved && !finished.contextSeen) suppressContextMenu = true;
  if (finished.button === 0 && !finished.moved && (selected || selectedEdgeId) && !isInteractiveTarget(e.target)) {
    closePanel();
  }
}
function onPointerCancel(e) {
  if (drag && drag.pointerId != null && e?.pointerId != null && e.pointerId !== drag.pointerId) return;
  const cancelled = drag;
  drag = null;
  suppressContextMenu = false;
  delete canvas.dataset.dragging;
  releaseDragCapture(cancelled);
}
function onContextMenu(e) {
  // Some hosts dispatch contextmenu on press. Keep tracking moves until release or cancellation.
  const rightDrag = drag?.button === 2;
  if (suppressContextMenu || (rightDrag && drag.moved)) e.preventDefault?.();
  if (rightDrag) drag.contextSeen = true;
  suppressContextMenu = false;
}
if (typeof canvas.addEventListener === "function") {
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("contextmenu", onContextMenu);
  canvas.addEventListener("mousedown", (e) => {
    if (e.button === 1) e.preventDefault?.();
  });
  canvas.addEventListener("auxclick", (e) => {
    if (e.button === 1) e.preventDefault?.();
  });
}

let resizeDrag = null;
function onResizeDown(e) {
  if (e.button != null && e.button !== 0) return;
  const startWidth = panel.clientWidth || panelWidth || 400;
  resizeDrag = { pointerId: e.pointerId, startX: e.clientX, startWidth };
  panelResizer.dataset.dragging = "true";
  if (document.body) document.body.dataset.resizing = "true";
  if (typeof panelResizer.setPointerCapture === "function" && e.pointerId != null) {
    try {
      panelResizer.setPointerCapture(e.pointerId);
    } catch {}
  }
}
function onResizeMove(e) {
  if (!resizeDrag || (resizeDrag.pointerId != null && e.pointerId != null && e.pointerId !== resizeDrag.pointerId))
    return;
  setPanelWidth(resizeDrag.startWidth + (resizeDrag.startX - e.clientX));
}
function onResizeEnd(e) {
  if (!resizeDrag || (resizeDrag.pointerId != null && e.pointerId != null && e.pointerId !== resizeDrag.pointerId))
    return;
  const pid = resizeDrag.pointerId;
  resizeDrag = null;
  delete panelResizer.dataset.dragging;
  if (document.body) delete document.body.dataset.resizing;
  if (typeof panelResizer.releasePointerCapture === "function" && pid != null) {
    try {
      panelResizer.releasePointerCapture(pid);
    } catch {}
  }
}
if (panelResizer && typeof panelResizer.addEventListener === "function") {
  panelResizer.addEventListener("pointerdown", onResizeDown);
  panelResizer.addEventListener("pointermove", onResizeMove);
  panelResizer.addEventListener("pointerup", onResizeEnd);
  panelResizer.addEventListener("pointercancel", onResizeEnd);
  panelResizer.addEventListener("dblclick", () => setPanelWidth(null));
  panelResizer.addEventListener("keydown", (e) => {
    const cur = panel.clientWidth || panelWidth || 400;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setPanelWidth(cur + 32);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setPanelWidth(cur - 32);
    } else if (e.key === "Home") {
      e.preventDefault();
      setPanelWidth(null);
    }
  });
}
`;
