import { flattenGraph, type GraphNode } from "./graph.js";
import type { Scene, SceneEdge } from "./layout.js";
import { viewerClient } from "./browser/client.js";
import type { ViewerState } from "./projection.js";

const MARKER_DEFS: ReadonlyArray<readonly [string, string]> = [
  ["arrow", "#8aa59b"],
  ["arrow-running", "#1470d2"],
  ["arrow-completed", "#1b9a76"],
  ["arrow-failed", "#bc4539"],
  ["arrow-feedback", "#8a63c4"],
];

function statusBadgeText(status: string): string {
  switch (status) {
    case "running":
      return "● running";
    case "completed":
      return "✓ completed";
    case "failed":
      return "✕ failed";
    case "unavailable":
      return "✕ unavailable";
    case "replayed":
      return "↺ replayed";
    case "queued":
      return "◌ queued";
    case "skipped":
      return "↷ skipped";
    default:
      return status;
  }
}

function markerForEdge(kind: SceneEdge["kind"], status: string): string {
  if (kind === "feedback") return "url(#arrow-feedback)";
  if (status === "running") return "url(#arrow-running)";
  if (status === "completed" || status === "replayed") return "url(#arrow-completed)";
  if (status === "failed" || status === "unavailable") return "url(#arrow-failed)";
  return "url(#arrow)";
}

/** Static map for readers with scripting disabled. SVG element and attribute
 * names are fixed here. Workflow values can enter text and quoted attributes only. */
export function renderSnapshotSvg(scene: Scene, nodes: GraphNode[]): string {
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;")
      .replaceAll("\u2028", "&#8232;")
      .replaceAll("\u2029", "&#8233;");
  const statuses = new Map(nodes.map((node) => [node.id, node.status ?? ""]));
  const parts: string[] = [
    `<defs>${MARKER_DEFS.map(
      ([id, color]) =>
        `<marker id="${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${color}"/></marker>`,
    ).join("")}</defs>`,
  ];
  for (const frame of scene.frames) {
    const status = escape(statuses.get(frame.nodeId) ?? "");
    parts.push(
      `<g class="frame frame-${escape(frame.kind)}" data-node-id="${escape(frame.nodeId)}" data-kind="${escape(frame.kind)}" data-status="${status}">` +
        `<rect class="frame-box" rx="16" x="${frame.x}" y="${frame.y}" width="${frame.width}" height="${frame.height}"/>` +
        `<text class="frame-title" x="${frame.x + 14}" y="${frame.y + 21}">${escape(frame.title)}</text>` +
        (frame.subtitle
          ? `<text class="frame-sub" x="${frame.x + frame.width - 14}" y="${frame.y + 21}" text-anchor="end">${escape(frame.subtitle)}</text>`
          : "") +
        `</g>`,
    );
  }
  for (const edge of scene.edges) {
    const status = statuses.get(edge.target) ?? "";
    parts.push(
      `<path data-edge-id="${escape(edge.id)}" class="edge ${escape(edge.kind)}" d="${escape(edge.path)}" data-status="${escape(status)}" marker-end="${markerForEdge(edge.kind, status)}"/>`,
    );
    if (edge.label) {
      const pillW = Math.round(Math.max(36, edge.label.text.length * 6.8 + 16));
      const cls = edge.kind === "feedback" ? "edge-label edge-label-feedback" : "edge-label";
      parts.push(
        `<g class="${cls}"><rect x="${Math.round(edge.label.x - pillW / 2)}" y="${Math.round(edge.label.y - 10)}" width="${pillW}" height="20" rx="10"/><text x="${edge.label.x}" y="${edge.label.y + 4}" text-anchor="middle">${escape(edge.label.text)}</text></g>`,
      );
    }
  }
  for (const bar of scene.bars) {
    const status = escape(statuses.get(bar.nodeId) ?? "");
    if (bar.role === "fork") {
      parts.push(
        `<g class="bar bar-fork" data-node-id="${escape(bar.nodeId)}" data-kind="${escape(bar.kind)}" data-status="${status}" transform="translate(${bar.x} ${bar.y})">` +
          `<rect class="select-ring" x="-4" y="-4" width="${bar.width + 8}" height="${bar.height + 8}" rx="14"/>` +
          `<rect class="bar-box" width="${bar.width}" height="${bar.height}" rx="10"/>` +
          `<text class="bar-label" x="${Math.round(bar.width / 2)}" y="22" text-anchor="middle">${escape(bar.label ?? "")}</text>` +
          `</g>`,
      );
    } else {
      parts.push(
        `<rect class="bar-join" x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" rx="5" data-status="${status}"/>`,
      );
    }
  }
  for (const card of scene.cards) {
    const rawStatus = statuses.get(card.id) || (card.wrapperId ? statuses.get(card.wrapperId) : "") || "";
    const status = escape(rawStatus);
    const badge = escape(statusBadgeText(rawStatus));
    parts.push(
      `<g class="card" data-node-id="${escape(card.id)}" data-kind="${escape(card.kind)}" data-status="${status}" transform="translate(${card.x} ${card.y})">` +
        `<rect class="select-ring" x="-4" y="-4" width="${card.width + 8}" height="${card.height + 8}" rx="15"/>` +
        `<rect class="card-box" width="${card.width}" height="${card.height}" rx="12"/>` +
        `<text x="14" y="20" class="kind">${escape(card.eyebrow.toUpperCase())}</text>` +
        `<text x="${card.width - 14}" y="20" class="status-tag" text-anchor="end">${badge}</text>`,
    );
    let y = 41;
    for (const line of card.lines) {
      parts.push(`<text x="14" y="${y}" class="card-title">${escape(line)}</text>`);
      y += 19;
    }
    if (card.detail) {
      parts.push(`<text x="14" y="${y}" class="small">${escape(card.detail)}</text>`);
      y += 18;
    }
    if (card.choices?.length) {
      let cx = 14;
      for (const choice of card.choices) {
        const chosen = statuses.get(choice.id) === "completed";
        const label = chosen ? `✓ ${choice.label}` : choice.label;
        const pw = Math.round(Math.max(38, label.length * 6.5 + 14));
        parts.push(
          `<g class="choice-pill${chosen ? " chosen" : ""}" data-choice-id="${escape(choice.id)}"><rect x="${cx}" y="${y - 11}" width="${pw}" height="18" rx="9"/><text x="${Math.round(cx + pw / 2)}" y="${y + 2}" text-anchor="middle">${escape(label)}</text></g>`,
        );
        cx += pw + 6;
      }
    }
    parts.push("</g>");
  }
  return parts.join("");
}

/** The same representation defines the static excerpt byte budget and the script boundary. */
export function embeddedJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function renderLiveBootstrapDocument(): string {
  return documentShell();
}
export function renderWorkflowDocument(state: ViewerState): string {
  return documentShell(state);
}

function documentShell(state?: ViewerState) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Workflow · Locus Pi</title>
<style>
*{box-sizing:border-box}
[hidden]{display:none!important}
:root{font:14px/1.5 system-ui,sans-serif;color:#20332f;background:#f6f8f5;--green:#006e55;--rule:#d5dfdb}
body{margin:0;display:flex;flex-direction:column}
header,nav,.tabs,.toolbar,#activity,.dialogue-head,.dialogue-controls,.chips{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header{background:white;padding:14px 20px;border-bottom:1px solid var(--rule);justify-content:space-between}
header>div{min-width:0;flex:1 1 320px}
small,h3,#status,.kind{letter-spacing:.08em;font-size:11px;font-weight:700;text-transform:uppercase;color:var(--green)}
#status{background:#e5f4ed;padding:5px 12px;border-radius:18px;white-space:nowrap}
#summary{color:#5e736b;font-size:13px;overflow-wrap:anywhere}
h1,h2{margin:0;line-height:1.25;overflow-wrap:anywhere;font-size:20px;letter-spacing:-.02em}
h3{margin:16px 0 6px}
#activity{background:#eef4f1;border-bottom:1px solid var(--rule);padding:7px 20px;font-size:13px;color:#27443b;justify-content:space-between}
#activityText{min-width:0;flex:1 1 220px;overflow-wrap:anywhere}
#notice:not(:empty){background:#fff1d4;padding:8px 20px;color:#794b00;font-size:13px;overflow-wrap:anywhere}
main{position:relative;display:flex;height:640px;min-width:0;overflow:hidden}
#canvas{flex:1 1 0;min-width:0;min-height:0;overflow:auto;cursor:grab;background:radial-gradient(#d7e1db .9px,transparent 1px) 0 0/18px 18px;padding:12px 12px 68px}
#canvas[data-dragging=true]{cursor:grabbing;user-select:none}
svg{display:block;margin:auto}
.edge{fill:none;stroke:#8aa59b;stroke-width:1.7;stroke-linejoin:round;stroke-linecap:round}
.edge.feedback{stroke:#8a63c4;stroke-dasharray:6 4}
.edge[data-status=completed],.edge[data-status=replayed]{stroke:#1b9a76;stroke-width:2}
.edge[data-status=running]{stroke:#1470d2;stroke-width:2.5}
.edge:is([data-status=failed],[data-status=unavailable]){stroke:#bc4539;stroke-width:2}
.edge-label rect{fill:#fff;stroke:#c4d5ce;stroke-width:1}
.edge-label text{font:600 11px system-ui,sans-serif;fill:#355047}
.edge-label-feedback rect{fill:#f7f3ff;stroke:#cbbce0}
.edge-label-feedback text{fill:#5c3d91}
.frame{cursor:pointer;outline:none}
.frame-box{fill:#f4f8f6aa;stroke:#b7cbc3;stroke-width:1.3;stroke-dasharray:5 3}
.frame-loop .frame-box{fill:#efeaf866;stroke:#bfa9dc;stroke-dasharray:5 3}
.frame-pipeline .frame-box{fill:#eef5fb88;stroke:#9cb9d6;stroke-dasharray:4 3}
.frame[data-status=running] .frame-box{stroke:#1470d2;stroke-width:2}
.frame[data-status=completed] .frame-box{stroke:#1b9a76;stroke-width:1.8}
.frame:is([data-status=failed],[data-status=unavailable]) .frame-box{stroke:#bc4539;stroke-width:2}
.frame-title{font:700 11px system-ui,sans-serif;letter-spacing:.04em;fill:#2b4b41}
.frame-loop .frame-title{fill:#5a3b8d}
.frame-pipeline .frame-title{fill:#1d4e7a}
.frame-sub{font:11px system-ui,sans-serif;fill:#61776f}
.bar{cursor:pointer;outline:none}
.bar-box{fill:#173e36;stroke:#173e36;stroke-width:1.4}
.bar[data-status=running] .bar-box{fill:#104d94;stroke:#1470d2}
.bar[data-status=completed] .bar-box{fill:#135d49;stroke:#1b9a76}
.bar:is([data-status=failed],[data-status=unavailable]) .bar-box{fill:#842a21;stroke:#bc4539}
.bar-label{font:700 12px system-ui,sans-serif;letter-spacing:.03em;fill:#f5fff9}
.bar-join{fill:#90aba1}
.bar-join[data-status=completed]{fill:#1b9a76}
.bar-join[data-status=running]{fill:#1470d2}
.bar-join:is([data-status=failed],[data-status=unavailable]){fill:#bc4539}
.card{cursor:pointer;outline:none}
.select-ring{fill:none;stroke:transparent;stroke-width:0;pointer-events:none}
.card-box{fill:#fff;stroke:#bbcec6;stroke-width:1.3}
.card[data-kind=phase] .card-box{fill:#153f37;stroke:#153f37}
.card[data-kind=phase] text{fill:#f6fff9}
.card:is([data-kind=if],[data-kind=switch],[data-kind=awaitOperator]) .card-box{fill:#fff7e2;stroke:#e5c377}
.card:is([data-kind=return],[data-kind=throw],[data-kind=break],[data-kind=continue]) .card-box{fill:#fdf4f2;stroke:#dfaaa3}
.card[data-kind=invokeWorkflow] .card-box{fill:#f3f7f5;stroke:#a8c0b7;stroke-dasharray:4 2}
.card[data-status=completed] .card-box{stroke:#1b9a76;stroke-width:2;fill:#f4fcf8}
.card[data-status=replayed] .card-box{stroke:#0f8a8a;stroke-width:2;fill:#f0fbfb}
.card[data-status=running] .card-box{stroke:#1470d2;stroke-width:2.5;fill:#f3f8ff}
.card[data-status=queued] .card-box{stroke:#8b7a2b;stroke-width:1.8;fill:#fffdf2}
.card:is([data-status=failed],[data-status=unavailable]) .card-box{stroke:#bc4539;stroke-width:2.2;fill:#fff5f4}
.card[data-kind=phase][data-status=completed] .card-box{fill:#145243;stroke:#1b9a76}
.card[data-kind=phase][data-status=running] .card-box{fill:#104d94;stroke:#1470d2}
:is(.card,.bar):is(:hover,:focus) .select-ring{stroke:#0e7b6548;stroke-width:3}
:is(.card,.bar)[aria-pressed=true] .select-ring{stroke:#0e7b65;stroke-width:3;filter:drop-shadow(0 0 6px #0e7b6555)}
.card-title{font:600 13.5px system-ui,sans-serif;fill:#1f332c}
.small{font:11.5px system-ui,sans-serif;fill:#4d665e}
.kind{fill:var(--green);font-size:10px}
.status-tag{font:700 10.5px system-ui,sans-serif;fill:#4d665e}
.card[data-kind=phase] :is(text,.kind,.status-tag,.card-title,.small){fill:#f6fff9}
.card[data-status=running] .status-tag{fill:#1470d2}
.card[data-status=completed] .status-tag{fill:#147a5d}
.card[data-status=replayed] .status-tag{fill:#0e7575}
.card:is([data-status=failed],[data-status=unavailable]) .status-tag{fill:#bc4539}
.choice-pill rect{fill:#edf3f0;stroke:#c4d5ce;stroke-width:1}
.choice-pill text{font:600 10.5px system-ui,sans-serif;fill:#335046}
.choice-pill.chosen rect{fill:#dcf5ea;stroke:#1b9a76;stroke-width:1.4}
.choice-pill.chosen text{fill:#0c5f48}
nav{position:absolute;left:14px;bottom:14px;z-index:3;background:white;border:1px solid var(--rule);border-radius:11px;padding:5px;box-shadow:0 3px 14px #203b3112}
button{font:inherit;font-size:13px;font-weight:600;padding:5px 10px;color:#27473d;background:#f2f6f3;border:1px solid transparent;cursor:pointer;border-radius:7px}
button:hover,button[aria-pressed=true]{background:#155648;color:white}
#panel{flex:0 0 clamp(320px,38%,500px);min-height:0;overflow:auto;padding:0 18px 24px;background:white;border-left:1px solid var(--rule);overflow-wrap:anywhere}
#panel[data-expanded=true]{flex:0 0 clamp(440px,70%,920px)}
.toolbar{justify-content:space-between;flex-wrap:nowrap;position:sticky;top:0;z-index:2;background:white;padding:14px 0 10px;border-bottom:1px solid var(--rule);margin-bottom:12px}
.meta-strip{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:6px 0 10px;font-size:12.5px;color:#466057}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;background:#e8f2ee;color:#1b4f41}
.badge[data-status=running]{background:#e3f0ff;color:#1259ab}
.badge[data-status=completed]{background:#dff5ea;color:#116c52}
.badge[data-status=replayed]{background:#def4f4;color:#0e6c6c}
.badge:is([data-status=failed],[data-status=unavailable]){background:#fde9e7;color:#a33126}
.tabs{margin:10px 0}
.dialogue-head{justify-content:space-between;margin:16px 0 6px}
.dialogue-head h3{margin:0}
.dialogue-controls{justify-content:space-between;margin:6px 0 10px}
.search-input{flex:1 1 160px;min-width:120px;font:inherit;font-size:13px;padding:5px 9px;border:1px solid var(--rule);border-radius:7px;color:#20332f;background:#fafcfb}
.muted{color:#5e736b;font-size:12.5px;margin:4px 0}
pre{font:12.5px/1.55 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0}
.result-box{padding:11px 12px;border-radius:9px;background:#f2faf6;border:1px solid #c5e3d7}
.result-box.partial{background:#fff8eb;border-color:#ead29c}
.failure-box{padding:11px 12px;border-radius:9px;background:#fdf2f0;border:1px solid #ebbcb6;color:#7f2219}
article{margin:8px 0;padding:10px 12px;background:#f3f7f4;border-radius:9px;border:1px solid #e3ece7}
article.msg-tool{background:#f7f9f8;border-style:dashed}
article.msg-user{background:#eef6f3;border-color:#cde2d9}
article.msg-error{background:#fdf2f0;border-color:#ebbcb6}
details{margin-top:16px;padding:10px 12px;background:#f7faf8;border:1px solid var(--rule);border-radius:9px}
summary{cursor:pointer;font-weight:700;font-size:12.5px;color:#27473d}
@media(max-width:800px){header{padding:10px 14px;gap:5px}#activity{padding:6px 14px}#panel{position:absolute;inset:0 0 0 auto;width:min(440px,84%);box-shadow:-6px 0 24px #152b2422;z-index:4}#panel[data-expanded=true]{width:96%}h1,h2{font-size:18px}}
</style></head>
<body><header><div><small>Locus Pi / Workflows</small><h1 id="name">Workflow</h1><div id="summary"></div></div><span id="status">${state ? "Snapshot" : "Connecting"}</span></header>
<div id="activity" role="status" aria-live="polite"><span id="activityText">${state ? "Preview · workflow has not run yet" : "Connecting…"}</span><button id="focus-active" hidden>Focus active</button></div>
<div role="status" id="notice"></div>
<main id="workspace"><section id="canvas" aria-label="Workflow map"><svg xmlns="http://www.w3.org/2000/svg" id="map" role="group" aria-label="Workflow steps" ${state ? `width="${state.scene.width}" height="${state.scene.height}"` : ""}>${state ? renderSnapshotSvg(state.scene, flattenGraph(state.graph.nodes)) : ""}</svg></section>
<nav aria-label="Zoom"><button id="out" aria-label="Zoom out">−</button><button id="fit" title="Fit width">Fit width</button><button id="fitAll" title="Fit entire map">Fit all</button><button id="in" aria-label="Zoom in">+</button></nav>
<aside id="panel" hidden><div class="toolbar"><h2 id="heading"></h2><button id="close" aria-label="Close inspector">×</button></div><div id="body"></div></aside></main>
${state ? `<script id="state" type="application/json">${embeddedJson(state)}</script>` : ""}
<script>${viewerClient}</script></body></html>`;
}
