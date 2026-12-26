/** Fixed, dependency-free browser canvas, SVG drawing, zoom, and drag-to-pan module. */
export const viewerCanvasScript = String.raw`
function fitWorkspaceHeight() {
  if (typeof window === "undefined") return;
  let standalone = false;
  try {
    standalone = window.self === window.top;
  } catch {
    standalone = false;
  }
  if (!standalone || !(window.innerHeight > 300)) return;
  const main = byId("workspace");
  if (!main || typeof main.getBoundingClientRect !== "function") return;
  const top = main.getBoundingClientRect().top;
  if (Number.isFinite(top)) main.style.height = Math.max(520, Math.floor(window.innerHeight - top)) + "px";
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

function draw(scene) {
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
      "data-node-id": frame.nodeId,
      tabindex: 0,
      role: "button",
      "aria-label": frame.title,
    });
    g.dataset.kind = frame.kind;
    shape(g, "rect", { class: "frame-box", rx: 16, x: frame.x, y: frame.y, width: frame.width, height: frame.height });
    shape(g, "text", { class: "frame-title", x: frame.x + 14, y: frame.y + 21 }, frame.title);
    if (frame.subtitle) {
      shape(
        g,
        "text",
        { class: "frame-sub", x: frame.x + frame.width - 14, y: frame.y + 21, "text-anchor": "end" },
        frame.subtitle,
      );
    }
    g.onclick = () => select(frame.nodeId);
    g.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(frame.nodeId);
      }
    };
    frames.set(frame.nodeId, g);
  }

  for (const edge of scene.edges) {
    const line = shape(map, "path", {
      "data-edge-id": edge.id,
      class: "edge " + edge.kind,
      d: edge.path,
      "marker-end": markerForEdge(edge.kind, ""),
    });
    edges.set(line, edge);
    for (const label of edge.label ? [edge.label,...(edge.label.more ?? [])] : []) {
      const pillW = Math.round(Math.max(36, label.text.length * 6.8 + 16));
      const cls = edge.kind === "feedback" ? "edge-label edge-label-feedback" : "edge-label";
      const lbl = shape(map, "g", { class: cls });
      shape(lbl, "rect", {
        x: Math.round(label.x - pillW / 2),
        y: Math.round(label.y - 10),
        width: pillW,
        height: 20,
        rx: 10,
      });
      shape(lbl, "text", { x: label.x, y: label.y + 4, "text-anchor": "middle" }, label.text);
    }
  }

  for (const bar of scene.bars || []) {
    if (bar.role === "fork") {
      const g = shape(map, "g", {
        class: "bar bar-fork",
        "data-node-id": bar.nodeId,
        transform: "translate(" + bar.x + " " + bar.y + ")",
        tabindex: 0,
        role: "button",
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
      g.onclick = () => select(bar.nodeId);
      g.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          select(bar.nodeId);
        }
      };
      bars.set(bar.id, { el: g, bar });
    } else {
      const join = shape(map, "rect", {
        class: "bar-join",
        x: bar.x,
        y: bar.y,
        width: bar.width,
        height: bar.height,
        rx: 5,
      });
      bars.set(bar.id, { el: join, bar });
    }
  }

  for (const card of scene.cards) {
    const group = shape(map, "g", {
      class: "card",
      "data-node-id": card.id,
      transform: "translate(" + card.x + " " + card.y + ")",
      tabindex: 0,
      role: "button",
      "aria-label": card.lines.join(" "),
    });
    group.dataset.kind = card.kind;
    shape(group, "rect", { class: "select-ring", x: -4, y: -4, width: card.width + 8, height: card.height + 8, rx: 15 });
    shape(group, "rect", { class: "card-box", width: card.width, height: card.height, rx: 12 });
    shape(group, "text", { x: 14, y: 20, class: "kind" }, (card.eyebrow || card.kind).toUpperCase());
    const status = shape(group, "text", { x: card.width - 14, y: 20, "text-anchor": "end", class: "status-tag" });
    let y = 41;
    for (const line of card.lines) {
      shape(group, "text", { x: 14, y, class: "card-title" }, line);
      y += 19;
    }
    if (card.detail) {
      shape(group, "text", { x: 14, y, class: "small" }, card.detail);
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
    const telemetry = card.kind === "agent" ? shape(group, "text", { x: 14, y, class: "small" }) : null;
    group.onclick = () => select(card.id);
    group.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        select(card.id);
      }
    };
    cards.set(card.id, { group, status, telemetry, card, choiceEls });
  }
  scale(zoom);
}

function isInteractiveTarget(target) {
  let cur = target;
  while (cur && cur !== canvas) {
    const tag = (cur.tagName || cur.tag || "").toLowerCase();
    if (tag === "button" || cur.dataset?.nodeId || cur.attrs?.["data-node-id"] || cur.getAttribute?.("data-node-id")) {
      return true;
    }
    cur = cur.parentNode || cur.parent;
  }
  return false;
}
let drag = null;
function onPointerDown(e) {
  if (e.button != null && e.button !== 0) return;
  if (isInteractiveTarget(e.target)) return;
  drag = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    scrollLeft: canvas.scrollLeft || 0,
    scrollTop: canvas.scrollTop || 0,
    moved: false,
  };
  if (typeof canvas.setPointerCapture === "function" && e.pointerId != null) {
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
  }
}
function onPointerMove(e) {
  if (!drag || (drag.pointerId != null && e.pointerId != null && e.pointerId !== drag.pointerId)) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.moved && Math.hypot(dx, dy) >= 5) {
    drag.moved = true;
    canvas.dataset.dragging = "true";
  }
  if (drag.moved) {
    canvas.scrollLeft = drag.scrollLeft - dx;
    canvas.scrollTop = drag.scrollTop - dy;
  }
}
function onPointerUp(e) {
  if (!drag || (drag.pointerId != null && e.pointerId != null && e.pointerId !== drag.pointerId)) return;
  const wasDrag = drag.moved;
  const pid = drag.pointerId;
  drag = null;
  delete canvas.dataset.dragging;
  if (typeof canvas.releasePointerCapture === "function" && pid != null) {
    try {
      canvas.releasePointerCapture(pid);
    } catch {}
  }
  if (!wasDrag && selected && !isInteractiveTarget(e.target)) closePanel();
}
function onPointerCancel() {
  drag = null;
  delete canvas.dataset.dragging;
}
if (typeof canvas.addEventListener === "function") {
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
}
`;
