import { renderSnapshotSvg } from "./layout.js";
import { flattenGraph } from "./graph.js";
import { viewerClient } from "./browser/client.js";
import type { ViewerState } from "./projection.js";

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
:root{font:14px/1.5 system-ui,sans-serif;color:#20332f;background:#f6f8f5;--green:#006e55;--rule:#d5dfdb}
body{margin:0;display:flex;flex-direction:column;height:100dvh}
header,nav,.tabs,.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
header{background:white;padding:16px 22px;border-bottom:1px solid var(--rule);justify-content:space-between}
header>div{min-width:0;flex:1 1 320px}
small,h3,#status,.kind{letter-spacing:.09em;font-size:11px;font-weight:700;text-transform:uppercase;color:var(--green)}
#status{background:#e5f4ed;padding:6px 12px;border-radius:18px}
#summary{color:#61746d;font-size:13px;overflow-wrap:anywhere}
h1,h2{margin:0;line-height:1.3;overflow-wrap:anywhere;font-size:21px;letter-spacing:-.03em}
h3{margin:18px 0 4px}
#notice:not(:empty){background:#fff1d4;padding:9px 20px;color:#794b00;overflow-wrap:anywhere}
main{position:relative;flex:1;min-height:0;display:flex}
#canvas{flex:1;overflow:auto;background:radial-gradient(#d7e1db .9px,transparent 1px) 0 0/18px 18px;padding-bottom:65px}
svg{display:block;margin:auto}
path{fill:none;stroke:#93ada3;stroke-width:1.6;stroke-linejoin:round}
.feedback{stroke:#9878c2;stroke-dasharray:6 4}
.loop{fill:#efeaf877;stroke:#cbbce0;stroke-dasharray:4 3}
g{cursor:pointer;outline:none}
g rect{fill:#fff;stroke:#bbcec6;stroke-width:1.2}
g[data-kind=phase] rect{fill:#153f37;stroke:#153f37}
g[data-kind=phase] text{fill:#f6fff9}
g:is([data-kind=if],[data-kind=switch],[data-kind=awaitOperator]) rect{fill:#fff5dc;stroke:#e8c782}
g[data-kind=route] rect{fill:#fdfbf4}
g[data-kind=loop] rect{fill:#f4effd;stroke:#b899d6}
text{font:600 14px system-ui;fill:#243831}
.small{font:12px system-ui;fill:#50675f}
.kind{fill:var(--green);font-size:10px}
g[data-status=completed] rect,path[data-status=completed]{stroke:#1b9a76;stroke-width:2}
g[data-status=running] rect,path[data-status=running]{stroke:#1470d2;stroke-width:2.6}
g:is([data-status=failed],[data-status=unavailable]) rect,path[data-status=failed]{stroke:#bc4539;stroke-width:2}
g:is(:hover,:focus,[aria-pressed=true]) rect{stroke:#0e7b65;stroke-width:3.5}
nav{position:absolute;left:14px;bottom:14px;background:white;border:1px solid var(--rule);border-radius:11px;padding:5px;box-shadow:0 3px 14px #203b3112}
button{font:inherit;font-weight:600;padding:6px 11px;color:#27473d;background:#f2f6f3;border:1px solid transparent;cursor:pointer;border-radius:7px}
button:hover,button[aria-pressed=true]{background:#155648;color:white}
aside{width:min(440px,44vw);overflow:auto;padding:18px;background:white;border-left:1px solid var(--rule);overflow-wrap:anywhere}
.toolbar{justify-content:space-between;flex-wrap:nowrap;position:sticky;top:-18px;background:white;padding:12px 0}
.tabs{margin:15px 0}
pre{font:13px/1.55 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0}
article{margin:8px 0;padding:12px;background:#f3f7f4;border-radius:9px}
@media(max-width:760px){header{padding:10px 14px;gap:5px}aside{position:absolute;inset:0 0 0 auto;width:min(440px,100%)}h1,h2{font-size:18px}}
</style></head>
<body><header><div><small>Locus Pi / Workflows</small><h1 id="name">Workflow</h1><div id="summary"></div></div><span id="status">${state ? "Snapshot" : "Connecting"}</span></header>
<div role="status" id="notice"></div>
<main><section id="canvas" aria-label="Workflow map"><svg xmlns="http://www.w3.org/2000/svg" id="map" role="group" aria-label="Workflow steps" ${state ? `width="${state.scene.width}" height="${state.scene.height}"` : ""}>${state ? renderSnapshotSvg(state.scene, flattenGraph(state.graph.nodes)) : ""}</svg></section>
<nav aria-label="Zoom"><button id="out" aria-label="Zoom out">−</button><button id="fit" title="Fit width">Fit</button><button id="in" aria-label="Zoom in">+</button></nav>
<aside id="panel" hidden><div class="toolbar"><h2 id="heading"></h2><button id="close" aria-label="Close inspector">×</button></div><div id="body"></div></aside></main>
${state ? `<script id="state" type="application/json">${embeddedJson(state)}</script>` : ""}
<script>${viewerClient}</script></body></html>`;
}
