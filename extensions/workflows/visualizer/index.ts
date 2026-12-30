import { randomUUID } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureWorkflowDirectoryNoSymlink, workflowSourcePreviewHtmlPath } from "../runtime/workflow-run-layout.js";
import { sourceGraph } from "./graph.js";
import { layoutWorkflowGraph } from "./layout.js";
import { renderWorkflowDocument } from "./document.js";

export { renderLiveBootstrapDocument, renderWorkflowDocument } from "./document.js";
export {
  projectWorkflowRun,
  readWorkflowTranscript,
  writeWorkflowRunSnapshotHtml,
  type ViewerState,
  type ViewerOptions,
} from "./projection.js";
export type { ViewerDisplayLookup, ViewerDisplay, DialogueItem } from "./sessions.js";
export {
  startWorkflowViewerServer,
  type LiveViewerRunBinding,
  type LiveViewerServer,
  type LiveViewerServerOptions,
} from "./server.js";
export {
  createWorkflowViewerController,
  liveWorkflowDisplayLookup,
  type ActiveWorkflowViewerEntry,
  type WorkflowViewerController,
  type WorkflowViewerControllerOptions,
  type WorkflowViewerMetadata,
} from "./run/lifecycle.js";
export {
  formatTerminalViewerLine,
  formatTerminalViewerLines,
  handleWorkflowViewCommand,
  registerWorkflowViewTool,
  workflowViewCompletions,
  type TerminalViewerLineOptions,
} from "./pi/surface.js";

export function renderWorkflowSourcePreview(input: { projectRoot: string; target: string; workingDirectory?: string }) {
  const { projectRoot, target, workingDirectory } = input;
  const graph = sourceGraph(projectRoot, target, workingDirectory);
  const id =
    graph.meta.name
      .replace(/[^a-zA-Z0-9]+/gu, "-")
      .replace(/^-+/u, "")
      .slice(0, 80) || "workflow";
  const file = workflowSourcePreviewHtmlPath(projectRoot, id + "-" + randomUUID());
  const html = renderWorkflowDocument({
    graph,
    scene: layoutWorkflowGraph(graph.nodes),
    calls: [],
    status: "Source preview",
  });
  ensureWorkflowDirectoryNoSymlink(realpathSync(projectRoot), path.dirname(file));
  writeFileSync(file, html, { flag: "wx", mode: 0o600 });
  return { htmlPath: file, url: pathToFileURL(file).href, graph };
}
