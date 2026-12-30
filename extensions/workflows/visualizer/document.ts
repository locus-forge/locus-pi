import type { Scene } from "./layout.js";
import { viewerClient } from "./browser/client.js";
import type { ViewerState } from "./projection.js";

const MARKER_DEFS: ReadonlyArray<readonly [string, string]> = [
  ["arrow", "#8aa59b"],
  ["arrow-running", "#1470d2"],
  ["arrow-completed", "#1b9a76"],
  ["arrow-failed", "#bc4539"],
  ["arrow-feedback", "#8a63c4"],
  ["arrow-selected", "#0e7b65"],
];

/** Static map for readers with scripting disabled. SVG element and attribute
 * names are fixed here. Workflow values can enter text and quoted attributes only. */
export function renderSnapshotSvg(scene: Scene): string {
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;")
      .replaceAll("\u2028", "&#8232;")
      .replaceAll("\u2029", "&#8233;");
  const parts: string[] = [
    `<defs>${MARKER_DEFS.map(
      ([id, color]) =>
        `<marker id="${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${color}"/></marker>`,
    ).join("")}</defs>`,
  ];
  for (const frame of scene.frames) {
    const status = escape(frame.status ?? "");
    parts.push(
      `<g class="frame frame-${escape(frame.kind)}" data-kind="${escape(frame.kind)}" data-status="${status}">` +
        `<rect class="frame-box" rx="16" x="${frame.x}" y="${frame.y}" width="${frame.width}" height="${frame.height}"/>` +
        `<g class="frame-caption" data-node-id="${escape(frame.nodeId)}" aria-label="${escape(frame.title)}">` +
        `<rect class="frame-head-hit" rx="16" x="${frame.x}" y="${frame.y}" width="${frame.width}" height="32"/>` +
        `<text class="frame-title" x="${frame.x + 14}" y="${frame.y + 21}">${escape(frame.title)}</text>` +
        (frame.subtitle
          ? `<text class="frame-sub" x="${frame.x + frame.width - 14}" y="${frame.y + 21}" text-anchor="end">${escape(frame.subtitle)}</text>`
          : "") +
        `</g></g>`,
    );
  }
  for (const edge of scene.edges) {
    const status = edge.status ?? "";
    const edgeLabel = edge.label
      ? [edge.label, ...(edge.label.more ?? [])]
          .map((label) => {
            const pillW = Math.round(Math.max(36, label.text.length * 6.8 + 16));
            const cls = edge.kind === "feedback" ? "edge-label edge-label-feedback" : "edge-label";
            return (
              `<g class="${cls}" data-transition="${escape(edge.transition ?? "")}"><rect x="${Math.round(label.x - pillW / 2)}" y="${Math.round(label.y - 10)}" width="${pillW}" height="20" rx="10"/>` +
              `<text x="${label.x}" y="${label.y + 4}" text-anchor="middle">${escape(label.text)}</text></g>`
            );
          })
          .join("")
      : "";
    parts.push(
      `<g class="edge-group" data-edge-id="${escape(edge.id)}" data-kind="${escape(edge.kind)}" data-status="${escape(status)}">` +
        `<path class="edge-hit" d="${escape(edge.path)}"/>` +
        `<path data-edge-id="${escape(edge.id)}" class="edge ${escape(edge.kind)}" d="${escape(edge.path)}" data-status="${escape(status)}" marker-end="${escape(edge.markerEnd ?? "url(#arrow)")}"/>` +
        edgeLabel +
        `</g>`,
    );
  }
  for (const bar of scene.bars) {
    const status = escape(bar.status ?? "");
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
        `<rect class="bar-join" data-node-id="${escape(bar.nodeId)}" x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" rx="5" data-status="${status}"/>`,
      );
    }
  }
  for (const card of scene.cards) {
    const rawStatus = card.status ?? "";
    const status = escape(rawStatus);
    const badge = escape(card.statusLabel ?? rawStatus);
    if (card.kind === "start") {
      parts.push(
        `<g class="card card-start" data-node-id="${escape(card.id)}" data-kind="start" data-status="${status}" transform="translate(${card.x} ${card.y})">` +
          `<rect class="select-ring" x="-5" y="-5" width="${card.width + 10}" height="${card.height + 10}" rx="24"/>` +
          `<rect class="card-box" width="${card.width}" height="${card.height}" rx="19"/>` +
          `<text x="${Math.round(card.width / 2)}" y="24" class="start-label" text-anchor="middle">${escape(card.lines[0] ?? "▶ Start")}</text>` +
          `</g>`,
      );
      continue;
    }
    parts.push(
      `<g class="card" data-node-id="${escape(card.id)}" data-kind="${escape(card.kind)}" data-status="${status}" transform="translate(${card.x} ${card.y})">` +
        `<rect class="select-ring" x="-5" y="-5" width="${card.width + 10}" height="${card.height + 10}" rx="16"/>` +
        `<rect class="running-ring" x="-3" y="-3" width="${card.width + 6}" height="${card.height + 6}" rx="14"/>` +
        `<rect class="card-box" width="${card.width}" height="${card.height}" rx="12"/>` +
        `<text x="14" y="20" class="kind">${escape(card.eyebrow.toUpperCase())}</text>` +
        `<text x="${card.width - 14}" y="20" class="status-tag" text-anchor="end">${badge}</text>`,
    );
    let y = 41;
    for (const line of card.lines) {
      parts.push(`<text x="14" y="${y}" class="card-title">${escape(line)}</text>`);
      y += 19;
    }
    if (card.detail || card.exitNote) {
      parts.push(`<text x="14" y="${y}" class="small">${escape(card.detail || card.exitNote!)}</text>`);
      y += 18;
    }
    if (card.choices?.length) {
      for (const choice of card.choices) {
        const chosen = choice.chosen;
        const label = choice.fallback ? `↪ ${choice.label}` : chosen ? `✓ ${choice.label}` : choice.label;
        const { width: pw, x: cx, offset } = choice;
        parts.push(
          `<g class="choice-pill${choice.fallback ? " fallback" : chosen ? " chosen" : ""}" data-choice-id="${escape(choice.id)}"><rect x="${cx}" y="${y + offset - 11}" width="${pw}" height="18" rx="9"/><text ${choice.fit ? `textLength="${pw - 16}" lengthAdjust="spacingAndGlyphs" ` : ""}x="${Math.round(cx + pw / 2)}" y="${y + offset + 2}" text-anchor="middle">${escape(label)}</text></g>`,
        );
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
  const scene = state?.runScene ?? state?.runOverview ?? state?.scene;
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
header,nav,.tabs,.toolbar,#activity,.dialogue-controls,.chips{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header{background:white;padding:14px 20px;border-bottom:1px solid var(--rule);justify-content:space-between}
header>div:first-child{min-width:0;flex:1 1 240px}
#run-status{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:5px 8px;max-width:100%;min-width:0}
#run-status:has(#status[hidden]){display:none}
#choice-match{flex-basis:100%;font-size:12.5px;text-align:right;color:#425f55;overflow-wrap:anywhere}
#decision{background:#e9effa;color:#234f82;padding:4px 12px;border-radius:18px;font-size:13px;font-weight:700;overflow-wrap:anywhere;max-width:100%}
small,h3,#status,.kind{letter-spacing:.08em;font-size:11px;font-weight:700;text-transform:uppercase;color:var(--green)}
#status{background:#e5f4ed;padding:5px 12px;border-radius:18px;overflow-wrap:anywhere}
#status[data-status=returned],#status[data-status=awaiting_operator]{background:#fff1d4;color:#734408}
#status:is([data-status=unknown],[data-status=cancelled],[data-status=unavailable]){background:#edf1f0;color:#405650}
#status[data-status=failed]{background:#fbe8e6;color:#9d332a}
#status[data-status=running]{background:#e3f0ff;color:#1259ab}
#summary{color:#5e736b;font-size:13px;overflow-wrap:anywhere}
h1,h2{margin:0;line-height:1.25;overflow-wrap:anywhere;font-size:20px;letter-spacing:-.02em}
h3{margin:16px 0 6px}
#activity{background:#eef4f1;border-bottom:1px solid var(--rule);padding:7px 20px;font-size:13px;color:#27443b;justify-content:space-between}
#activity .chips:not(:has(button:not([hidden]))){display:none}
#activityText{min-width:0;flex:1 1 220px;overflow-wrap:anywhere}
#notice:not(:empty){background:#fff1d4;padding:8px 20px;color:#794b00;font-size:13px;overflow-wrap:anywhere}
main{position:relative;display:flex;height:640px;min-height:320px;min-width:0;overflow:hidden}
body[data-resizing=true]{cursor:col-resize;user-select:none}
.map-pane{position:relative;display:flex;flex-direction:column;flex:1 1 0;min-width:0;container-type:inline-size}
#canvas{flex:1 1 0;min-width:0;min-height:0;overflow:auto;cursor:grab;background:radial-gradient(#d7e1db .9px,transparent 1px) 0 0/18px 18px;padding:12px 12px 68px}
#canvas[data-dragging=true]{cursor:grabbing;user-select:none}
svg{display:block;margin:auto}
.edge-group{cursor:pointer;outline:none}
.edge-hit{fill:none;stroke:transparent;stroke-width:14;pointer-events:stroke}
.edge{fill:none;stroke:#8aa59b;stroke-width:1.7;stroke-linejoin:round;stroke-linecap:round;transition:stroke .12s,stroke-width .12s}
.edge.feedback{stroke:#8a63c4;stroke-dasharray:6 4}
.edge[data-status=completed],.edge[data-status=replayed]{stroke:#1b9a76;stroke-width:2}
.edge[data-status=running]{stroke:#1470d2;stroke-width:2.5;stroke-dasharray:9 6;animation:vis-flow .9s linear infinite}
.edge:is([data-status=failed],[data-status=unavailable]){stroke:#bc4539;stroke-width:2}
.edge-label rect{fill:#fff;stroke:#c4d5ce;stroke-width:1;transition:fill .12s,stroke .12s}
.edge-label text{font:600 11px system-ui,sans-serif;fill:#355047}
.edge-group[data-choice-link] .edge-label rect{fill:#e2f5ee;stroke:#188565}
.edge-group[data-choice-link] .edge-label text{fill:#0c5947}
.edge-group[data-choice-link]:is(:hover,:focus) .edge-label rect{fill:#145b48}
.edge-group[data-choice-link]:is(:hover,:focus) .edge-label text{fill:#fff}
.edge-label-feedback rect{fill:#f7f3ff;stroke:#cbbce0}
.edge-label-feedback text{fill:#5c3d91}
.edge-group:is(:hover,:focus) .edge{stroke:#0e7b65;stroke-width:3}
.edge-group:is(:hover,:focus) .edge-label rect{stroke:#0e7b65;fill:#eefaf5}
.edge-group[aria-pressed=true] .edge{stroke:#0e7b65;stroke-width:3.2;filter:drop-shadow(0 0 4px #0e7b6555)}
.edge-group[aria-pressed=true] .edge-label rect{fill:#0e7b65;stroke:#0e7b65}
.edge-group[aria-pressed=true] .edge-label text{fill:#fff}
.frame{outline:none}
.frame-box{fill:#f4f8f6aa;stroke:#b7cbc3;stroke-width:1.3;stroke-dasharray:5 3;pointer-events:none;transition:stroke .12s,stroke-width .12s}
.frame-loop .frame-box{fill:#efeaf866;stroke:#bfa9dc;stroke-dasharray:5 3}
.frame-pipeline .frame-box{fill:#eef5fb88;stroke:#9cb9d6;stroke-dasharray:4 3}
.frame[data-status=running] .frame-box{stroke:#1470d2;stroke-width:2}
.frame[data-status=completed] .frame-box{stroke:#1b9a76;stroke-width:1.8}
.frame:is([data-status=failed],[data-status=unavailable]) .frame-box{stroke:#bc4539;stroke-width:2}
.frame-head{cursor:pointer;outline:none}
#map[data-view=workflow] .edge{stroke-width:1.9}
#map[data-view=workflow] .edge:not(.feedback){stroke:#678d81}
#map[data-view=workflow] .edge-label rect{stroke:#9cb8af}
#map[data-view=workflow] :is(.edge-group,.bar,.bar-join){pointer-events:none;cursor:inherit}
#map[data-view=workflow] .edge-label text{font-size:12px}
#map[data-view=workflow] .edge-label[data-transition=choice] rect{fill:#e1f3ec;stroke:#37856d}
#map[data-view=workflow] .edge-label[data-transition=choice] text{fill:#0b503e;font-weight:700}
#map[data-view=workflow] .edge-label[data-transition=round-limit] rect{fill:#f7f3ff;stroke:#a68dc8}
#map[data-view=workflow] .edge-label[data-transition=round-limit] text{fill:#513382}
#map[data-view=workflow] .card[data-kind=agent] .card-box{stroke:#78a797;stroke-width:1.6}
#map[data-view=workflow] .card:is([data-kind=if],[data-kind=switch],[data-kind=return],[data-kind=break],[data-kind=continue],[data-kind=throw]) .card-box{fill:#f7f9f8;stroke:#ccdcd6}
#map[data-view=workflow] .frame-loop .frame-box{fill:#f8f7fbb3;stroke:#c1b5d0}
.frame-head-hit{fill:transparent;pointer-events:all;transition:fill .12s}
.frame-head:is(:hover,:focus) .frame-head-hit{fill:#0e7b6514}
.frame:has(.frame-head:is(:hover,:focus)) .frame-box{stroke:#0e7b65;stroke-width:2}
.frame:has(.frame-head[aria-pressed=true]) .frame-box{stroke:#0e7b65;stroke-width:2.4;filter:drop-shadow(0 0 5px #0e7b6540)}
.frame-head[aria-pressed=true] .frame-head-hit{fill:#0e7b651c}
.frame-title{font:700 11px system-ui,sans-serif;letter-spacing:.04em;fill:#2b4b41}
.frame-loop .frame-title{fill:#5a3b8d}
.frame-pipeline .frame-title{fill:#1d4e7a}
.frame-sub{font:11px system-ui,sans-serif;fill:#61776f}
.bar{cursor:pointer;outline:none}
.bar-box{fill:#173e36;stroke:#173e36;stroke-width:1.4}
.bar[data-status=running] .bar-box{fill:#104d94;stroke:#1470d2;animation:vis-pulse 2s ease-in-out infinite}
.bar[data-status=completed] .bar-box{fill:#135d49;stroke:#1b9a76}
.bar:is([data-status=failed],[data-status=unavailable]) .bar-box{fill:#842a21;stroke:#bc4539}
.bar-label{font:700 12px system-ui,sans-serif;letter-spacing:.03em;fill:#f5fff9}
.bar-join{fill:#90aba1;cursor:pointer;outline:none;transition:fill .12s}
.bar-join[data-status=completed]{fill:#1b9a76}
.bar-join[data-status=running]{fill:#1470d2}
.bar-join:is([data-status=failed],[data-status=unavailable]){fill:#bc4539}
.bar-join:is(:hover,:focus,[aria-pressed=true]){fill:#0e7b65}
.card{cursor:pointer;outline:none}
.card-start,.connector,.annotation,.frame-caption{pointer-events:none;cursor:inherit}
#views{display:flex;gap:3px}
#views button{font-size:12px}
#view-caption{font-size:12px;color:#50675d}
.verdict{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap}
.verdict strong{color:#075940;font-size:16px;overflow-wrap:anywhere}
.call-facts{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;margin:10px 0 0;font-size:12px}
.call-facts dt{color:#5e736b}
.call-facts dd{margin:0}
.select-ring,.running-ring{fill:none;stroke:transparent;stroke-width:0;pointer-events:none}
.card[data-status=running] .running-ring{stroke:#1470d2;stroke-width:2.6;stroke-dasharray:12 8;animation:vis-orbit 1.1s linear infinite;filter:drop-shadow(0 0 6px #1470d255)}
.card-box{fill:#fff;stroke:#bbcec6;stroke-width:1.3}
.card[data-kind=start] .card-box{fill:#153f37;stroke:#153f37;stroke-width:1.6}
.start-label{font:700 12.5px system-ui,sans-serif;letter-spacing:.04em;fill:#f5fff9}
.card[data-kind=result] .card-box{fill:#f0f8ff;stroke:#96bcdf}
.card[data-kind=phase] .card-box{fill:#153f37;stroke:#153f37}
.card[data-kind=phase] text{fill:#f6fff9}
.card:is([data-kind=if],[data-kind=switch],[data-kind=awaitOperator]) .card-box{fill:#fff7e2;stroke:#e5c377}
.card:is([data-kind=return],[data-kind=throw],[data-kind=break],[data-kind=continue]) .card-box{fill:#fdf4f2;stroke:#dfaaa3}
.card[data-kind=invokeWorkflow] .card-box{fill:#f3f7f5;stroke:#a8c0b7;stroke-dasharray:4 2}
.card[data-status=completed] .card-box{stroke:#1b9a76;stroke-width:2;fill:#f4fcf8}
.card[data-status=replayed] .card-box{stroke:#0f8a8a;stroke-width:2;fill:#f0fbfb}
.card[data-status=running] .card-box{stroke:#1470d2;stroke-width:2;fill:#f0f7ff;animation:vis-pulse 2s ease-in-out infinite}
.card[data-status=queued] .card-box{stroke:#8b7a2b;stroke-width:1.8;fill:#fffdf2}
.card[data-status=skipped] .card-box{stroke:#6c7f78;stroke-width:1.8;stroke-dasharray:5 3;fill:#f4f7f5}
.card[data-status=cancelled] .card-box{stroke:#8c6c2d;stroke-width:1.8;fill:#fdf8ee}
.card[data-status=awaiting_operator] .card-box{stroke:#b86b14;stroke-width:2.2;fill:#fff7ea}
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
.card[data-status=running] .status-tag{fill:#1470d2;animation:vis-pulse 1.6s ease-in-out infinite}
.card[data-status=completed] .status-tag{fill:#147a5d}
.card[data-status=replayed] .status-tag{fill:#0e7575}
.card[data-status=skipped] .status-tag{fill:#4f665e}
.card[data-status=cancelled] .status-tag{fill:#8c6c2d}
.card[data-status=awaiting_operator] .status-tag{fill:#a85d0a}
.card:is([data-status=failed],[data-status=unavailable]) .status-tag{fill:#bc4539}
@keyframes vis-orbit{to{stroke-dashoffset:-20}}
@keyframes vis-flow{to{stroke-dashoffset:-15}}
@keyframes vis-pulse{0%,100%{opacity:1}50%{opacity:.78}}
@media(prefers-reduced-motion:reduce){.card[data-status=running] :is(.running-ring,.card-box,.status-tag),.edge[data-status=running],.bar[data-status=running] .bar-box{animation:none}}
.choice-pill rect{fill:#edf3f0;stroke:#c4d5ce;stroke-width:1}
.choice-pill text{font:600 10.5px system-ui,sans-serif;fill:#335046}
.choice-pill.chosen rect{fill:#dcf5ea;stroke:#1b9a76;stroke-width:1.4}
.choice-pill.chosen text{fill:#0c5f48}
.choice-pill.fallback rect{fill:#fff2d4;stroke:#b67714}
.choice-pill.fallback text{fill:#80500e}
nav{position:absolute;left:14px;bottom:14px;z-index:3;background:white;border:1px solid var(--rule);border-radius:11px;padding:5px;box-shadow:0 3px 14px #203b3112}
button{font:inherit;font-size:13px;font-weight:600;padding:5px 10px;color:#27473d;background:#f2f6f3;border:1px solid transparent;cursor:pointer;border-radius:7px}
button:hover,button[aria-pressed=true]{background:#155648;color:white}
.panel-resizer{flex:0 0 8px;cursor:col-resize;background:transparent;position:relative;z-index:3;touch-action:none}
.panel-resizer::after{content:"";position:absolute;inset:0 3px;background:var(--rule);transition:background .15s}
.panel-resizer:is(:hover,:focus-visible,[data-dragging=true])::after{background:#0e7b65}
#panel{container-type:inline-size;flex:0 0 clamp(320px,38%,500px);min-width:260px;min-height:0;overflow:auto;padding:0 18px 24px;background:white;border-left:1px solid var(--rule);overflow-wrap:anywhere}
#panel[data-expanded=true]{flex:0 0 clamp(440px,70%,920px)}
.toolbar{justify-content:space-between;position:sticky;top:0;z-index:2;background:white;padding:14px 0 10px;border-bottom:1px solid var(--rule);margin-bottom:12px}
#heading{flex:1;min-width:0;text-wrap:balance}
#call-navigation{display:flex;flex:1 0 100%;gap:6px}
#call-navigation button{flex:1;padding:5px 2px;font-size:12.5px}
#panel:has(.pi-frame) #call-navigation{display:none}
.request-text{font:14px/1.6 system-ui,sans-serif;color:#20332f;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.exchange h3{margin-top:20px}
.exchange>h3:first-child{margin-top:12px}
.visit-index{font-size:14px;font-weight:500;color:#506962}
.answer-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:16px 0 7px}
.answer-heading h3{margin:0}
.answer-heading button{padding:3px 8px;font-size:12px;flex-shrink:0}
#heading:focus-visible{outline:2px solid var(--green);outline-offset:2px}
.answer-text{font:13px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
:is(.msg-user,article[data-final=true]) .tool-summary[aria-expanded=true] .tool-title{display:none}
#view-result{background:#155648;color:white}
#view-result:hover{background:#104537}
#activity .chips{max-width:100%}
#activity button{white-space:normal}
#activity #activityText{white-space:pre-line}
#call-navigation button:focus-visible,#panel button:focus-visible,#activity button:focus-visible{outline:2px solid #006e55;outline-offset:2px}
.exchange h3:focus-visible,#section-dialogue:focus-visible{outline:2px solid #0b705f;outline-offset:3px}
.toolbar-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
.info-card{padding:10px 12px;border-radius:9px;background:#f4f8f6;border:1px solid var(--rule);margin:8px 0;font-size:13px;color:#234038}
.jump-row{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.struct-list{display:flex;flex-direction:column;gap:4px;margin:6px 0}
.struct-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:5px 8px;border-radius:7px;background:#f5f9f7;border:1px solid #e1ebe6;text-align:left;font-weight:400;color:#1f332c}
button.struct-item:hover{background:#eaf3ef;border-color:#b8d4c8;color:#153f37}
.struct-item .chips{flex-shrink:0;flex-wrap:nowrap}
.struct-item-main{min-width:0;flex:1 1 auto;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.struct-item-title{font-weight:600;font-size:12.5px;color:#1f332c}
.struct-item-sub{font-size:11.5px;color:#556e66}
.prose-note{margin:4px 0 8px;font-size:13.5px;line-height:1.5;color:#234038}
.code-chip{display:inline-block;padding:2px 7px;border-radius:6px;font:12px/1.4 ui-monospace,monospace;background:#ebf2ef;color:#1c473c;margin:2px 4px 2px 0}
.code-chip.matched{background:#d7f3e6;color:#0c5f48;border:1px solid #9ad6bc}
.meta-strip{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:6px 0 10px;font-size:12.5px;color:#466057}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;background:#e8f2ee;color:#1b4f41}
.badge[data-status=running]{background:#e3f0ff;color:#1259ab}
.badge[data-status=completed]{background:#dff5ea;color:#116c52}
.badge[data-status=replayed]{background:#def4f4;color:#0e6c6c}
.badge[data-status=skipped]{background:#e8efec;color:#415951}
.badge[data-status=cancelled]{background:#faefd8;color:#7a5b1e}
.badge[data-status=awaiting_operator]{background:#ffedd2;color:#934f06}
.badge:is([data-status=failed],[data-status=unavailable]){background:#fde9e7;color:#a33126}
.tabs{margin:10px 0}
.pi-actions:not(:empty){margin:12px 0}
.pi-actions button:first-child{background:#155648;color:white}
.pi-actions button:first-child:hover{background:#0a4136}
.pi-actions button:last-child::after{content:" ↗"}
#panel:has(.pi-frame){display:flex;flex-direction:column;padding-bottom:12px}
#panel:has(.pi-frame) #body{display:flex;flex:1;min-height:0;flex-direction:column}
.pi-frame{width:100%;min-height:160px;flex:1;display:block;border:1px solid var(--rule);border-radius:9px}
.dialogue-controls{margin:8px 0}
.dialogue-controls .chips{gap:3px;flex-basis:100%}
.dialogue-controls button{font-size:12px;padding:4px 7px}
.sender-filter{max-width:100%;font:inherit;font-size:13px;padding:5px 6px;background:white;color:#24493f;border:1px solid var(--rule);border-radius:7px}
.search-input{flex:1 1 160px;min-width:120px;font:inherit;font-size:13px;padding:5px 9px;border:1px solid var(--rule);border-radius:7px;color:#20332f;background:#fafcfb}
.muted{color:#5e736b;font-size:12.5px;margin:4px 0}
pre{font:12.5px/1.55 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0}
.result-box{padding:11px 12px;border-radius:9px;background:#f2faf6;border:1px solid #c5e3d7}
.result-box.partial{background:#fff8eb;border-color:#ead29c}
.failure-box{padding:11px 12px;border-radius:9px;background:#fdf2f0;border:1px solid #ebbcb6;color:#7f2219}
article{margin:5px 0;overflow:hidden;background:#fff;border-radius:9px;border:1px solid #dbe6e1}
article.msg-user{background:#eef6f3;border-color:#cde2d9}
article.msg-error{background:#fdf2f0;border-color:#ebbcb6}
article.msg-thinking{background:#f7f5fb;border-color:#e1daef}
.msg-thinking .turn-tag{color:#705595}
article[data-final=true]{background:#eef9f3;border-color:#94ccb2}
article.msg-summary{background:#f6f8fb}
.prompt-text{font:13px/1.55 system-ui,sans-serif}
article.msg-tool{background:#f7faf8;border-color:#d4e2dc;border-left:3px solid #1b9a76}
article.msg-tool[data-tool-status=pending]{background:#f3f8ff;border-color:#c6dbf2;border-left-color:#1470d2}
article.msg-tool[data-tool-status=error]{background:#fdf4f2;border-color:#ebbcb6;border-left-color:#bc4539}
.tool-summary{width:100%;display:flex;align-items:center;gap:7px;padding:7px 10px;background:transparent;border:0;border-radius:0;text-align:left;color:#1f332c;font-size:12.5px;font-weight:600}
.tool-summary:hover{background:#eaf3ef;color:#153f37}
.tool-caret{font-size:10px;color:#627a72;transition:transform .12s;flex-shrink:0}
.tool-summary[aria-expanded=true] .tool-caret{transform:rotate(90deg)}
.tool-title{font-family:ui-monospace,monospace;font-size:12px;font-weight:600;min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tool-meta{font-size:11px;font-weight:600;color:#556e66;background:#e8f1ed;padding:1px 7px;border-radius:99px;flex-shrink:0;white-space:nowrap}
article.msg-tool[data-tool-status=error] .tool-meta{background:#fbe3e0;color:#a33126}
.tool-body{padding:8px 10px 10px;border-top:1px solid #e1ebe6;background:#fcfefd}
.tool-out,.tool-args{margin:0;font-size:12px;line-height:1.5;max-height:360px;overflow:auto}
.tool-sub-label{margin:8px 0 3px;font-size:10.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#5d746c}
.tool-diff{font:11.5px/1.45 ui-monospace,monospace;overflow-x:auto;padding:6px 8px;border-radius:6px;background:#f5f8f6;border:1px solid #dde7e2;margin-bottom:6px;white-space:pre}
.diff-added{color:#116c52;background:#e4f7ee}
.diff-removed{color:#a33126;background:#fce8e6}
.diff-context{color:#496159}
.turn-tag{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#155648;flex-shrink:0}
article:not(.msg-tool) .tool-title{font:500 13px system-ui,sans-serif}
.msg-user .tool-body{background:#f7fbf9}
.card[data-status=not-reached] .card-box{stroke-dasharray:5 3;fill:#fcfdfc}
.card[data-status=not-reached] .status-tag{fill:#596d64}
.skill-card{margin:4px 0 8px;border:1px solid #d5e3dd;border-radius:7px;background:#f5faf7;overflow:hidden}
.md-body{font-size:13.5px;line-height:1.55;color:#1f332c;overflow-wrap:anywhere}
.md-body p{margin:4px 0}
.md-body p:first-child{margin-top:0}
.md-body p:last-child{margin-bottom:0}
.md-h{margin:10px 0 4px;font-weight:700;color:#173e36;line-height:1.3}
.md-h1{font-size:15.5px}.md-h2{font-size:14.5px}.md-h3,.md-h4{font-size:13.5px}
.md-body code{font:12px/1.4 ui-monospace,monospace;background:#e7f0ec;color:#14493b;padding:1px 4px;border-radius:4px}
.md-code-wrap{margin:6px 0;border:1px solid #d6e3dd;border-radius:7px;overflow:hidden;background:#f5f9f7}
.md-code-lang{padding:2px 8px;font:700 10px/1.6 ui-monospace,monospace;text-transform:uppercase;color:#4a665d;background:#e8f1ed;border-bottom:1px solid #d6e3dd}
.md-code{margin:0;padding:8px 10px;overflow-x:auto;font-size:12px;line-height:1.5}
.md-code code{background:transparent;padding:0;color:#1d352e}
.md-list{margin:5px 0;padding-left:20px}
.md-list li{margin:2px 0}
.md-quote{margin:6px 0;padding:4px 10px;border-left:3px solid #96b8ab;color:#476158;background:#f2f7f5;border-radius:0 6px 6px 0}
.md-hr{border:0;border-top:1px solid var(--rule);margin:8px 0}
.md-link{color:#0e7b65;text-decoration:underline;text-decoration-style:dotted}
.md-table-wrap{overflow-x:auto;margin:6px 0}
.md-table{border-collapse:collapse;width:100%;font-size:12.5px}
.md-table th,.md-table td{border:1px solid #d4e1db;padding:4px 8px;text-align:left}
.md-table th{background:#eaf2ee;font-weight:700}
details{margin-top:16px;padding:10px 12px;background:#f7faf8;border:1px solid var(--rule);border-radius:9px}
summary{cursor:pointer;font-weight:700;font-size:12.5px;color:#27473d}
@container(max-width:310px){
  nav{position:static;justify-content:center;gap:4px;padding:5px;border:0;border-top:1px solid var(--rule);border-radius:0;box-shadow:none}
  nav button{padding:5px 6px;font-size:12px;min-width:0}
  #canvas{padding-bottom:12px}
}
@container(max-width:240px){
  nav{display:grid;grid-template-columns:30px minmax(0,1fr) 30px}
  #fitAll{grid-column:1/-1;grid-row:2}
}
@container(max-width:310px){.tool-summary .tool-meta{display:none}.dialogue-controls{gap:5px}.dialogue-controls button{padding:4px 5px}}
@media(max-width:760px){
  #run-status{justify-content:flex-start}
  #choice-match{text-align:left}
  #activity .chips{gap:5px}
  #activity .chips button{padding:6px 7px;font-size:12px}
}
@media(max-width:400px){
  #activity .chips{width:100%}
  #activity .chips button{flex:1;padding:6px 2px}
  #status{letter-spacing:.03em;padding:4px 7px}
  #decision{padding:4px 7px}
  #views:not([hidden]) + #view-caption{display:none}
}
@media(max-width:560px){header{padding:10px 14px;gap:5px}#activity{padding:6px 14px}.panel-resizer{display:none}#panel{position:absolute;inset:0 0 0 auto;width:100%;padding:0 14px 24px;z-index:4}#panel-expand{display:none}#panel[data-expanded=true]{width:100%}h1,h2{font-size:18px}}
</style></head>
<body><header><div><small>Locus Pi / Workflows</small><h1 id="name">Workflow</h1><div id="summary"></div></div><div id="run-status" role="status"><span id="status" ${state && !state.runId ? "hidden" : ""}>${state ? "" : "Connecting"}</span><span id="decision" hidden></span><span id="choice-match" hidden></span></div></header>
<div id="activity" role="status" aria-live="polite"><div id="views" role="group" aria-label="Map view" hidden><button id="view-run">Run path</button><button id="view-workflow">Workflow</button></div><span id="view-caption"></span><span id="activityText">${state?.runId ? "Recorded workflow run" : state ? "Steps and possible paths" : "Connecting…"}</span><div class="chips"><button id="view-result" hidden>View result</button><button id="focus-decision" title="Show the last recorded choice matching the workflow decision" hidden>View decision</button><button id="focus-active" hidden>Focus active</button><button id="focus-issue" hidden>View agent issue</button></div></div>
<div role="status" id="notice"></div>
<main id="workspace"><div class="map-pane"><section id="canvas" aria-label="Workflow map"><svg xmlns="http://www.w3.org/2000/svg" id="map" data-view="${state?.runId ? "run" : "workflow"}" role="group" aria-label="Workflow steps" ${scene ? `width="${scene.width}" height="${scene.height}"` : ""}>${state && scene ? renderSnapshotSvg(scene) : ""}</svg></section>
<nav aria-label="Zoom"><button id="out" aria-label="Zoom out">−</button><button id="fit" title="Fit width">Fit width</button><button id="fitAll" title="Fit entire map">Fit all</button><button id="in" aria-label="Zoom in">+</button></nav></div>
<div id="panel-resizer" class="panel-resizer" role="separator" aria-orientation="vertical" aria-label="Resize inspector panel" tabindex="0" hidden></div>
<aside id="panel" hidden><div class="toolbar" id="inspector-bar"><h2 id="heading" tabindex="-1"></h2><div class="toolbar-actions"><button id="panel-expand" title="Toggle wider inspector" aria-pressed="false">Wide</button><button id="close" aria-label="Close inspector">×</button></div><div id="call-navigation" role="group" aria-label="Jump to section" hidden><button id="jump-request">Request</button><button id="jump-answer">Answer</button><button id="jump-dialogue">Dialogue</button></div></div><div id="body"></div></aside></main>
${state ? `<script id="state" type="application/json">${embeddedJson(state)}</script>` : ""}
<script>${viewerClient}</script></body></html>`;
}
