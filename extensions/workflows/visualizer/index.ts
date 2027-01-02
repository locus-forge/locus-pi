import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureWorkflowDirectoryNoSymlink, workflowSourcePreviewHtmlPath } from "../runtime/workflow-run-layout.js";
import { sourceGraph } from "./graph.js";
import { layoutWorkflowGraph } from "./layout.js";
import { renderWorkflowDocument } from "./document.js";

const MAX_RETAINED_SOURCE_PREVIEWS = 3;
const SOURCE_PREVIEW_SUFFIX_RE = /^(?:[0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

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
  const html = renderWorkflowDocument({
    graph,
    scene: layoutWorkflowGraph(graph.nodes),
    calls: [],
    status: "Source preview",
  });
  const hash12 = createHash("sha256").update(html, "utf8").digest("hex").slice(0, 12);
  const previewDirName = `${id}-${hash12}`;
  const file = workflowSourcePreviewHtmlPath(projectRoot, previewDirName);
  const physicalRoot = realpathSync(projectRoot);
  const previewDir = path.dirname(file);
  ensureWorkflowDirectoryNoSymlink(physicalRoot, previewDir);
  writePreviewHtmlAtomically(physicalRoot, previewDir, file, html);
  pruneWorkflowSourcePreviews(physicalRoot, path.dirname(previewDir), id, previewDirName);
  return { htmlPath: file, url: pathToFileURL(file).href, graph };
}

function writePreviewHtmlAtomically(physicalRoot: string, previewDir: string, file: string, html: string): void {
  assertRegularOrAbsentPreviewFile(file);
  const tempFile = path.join(previewDir, `.index-${process.pid}-${randomUUID()}.tmp`);
  let tempCreated = false;
  try {
    const fd = openSync(
      tempFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    tempCreated = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, html, "utf8");
    } finally {
      closeSync(fd);
    }
    ensureWorkflowDirectoryNoSymlink(physicalRoot, previewDir);
    assertRegularOrAbsentPreviewFile(file);
    renameSync(tempFile, file);
    tempCreated = false;
  } finally {
    if (tempCreated) {
      try {
        unlinkSync(tempFile);
      } catch {
        // Ignore cleanup failure after an earlier write/rename error.
      }
    }
  }
}

function assertRegularOrAbsentPreviewFile(file: string): void {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error("Unsafe preview file");
  }
}

function pruneWorkflowSourcePreviews(
  physicalRoot: string,
  previewsRoot: string,
  id: string,
  keepDirName: string,
): void {
  const expectedRoot = path.join(physicalRoot, ".locus-pi", "previews", "workflows");
  const rootStat = lstatSync(previewsRoot, { throwIfNoEntry: false });
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  if (realpathSync(previewsRoot) !== expectedRoot) return;
  const prefix = `${id}-`;
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
  for (const entry of readdirSync(previewsRoot, { withFileTypes: true })) {
    if (entry.name === keepDirName) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    if (!SOURCE_PREVIEW_SUFFIX_RE.test(entry.name.slice(prefix.length))) continue;
    const fullPath = path.join(previewsRoot, entry.name);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    candidates.push({ name: entry.name, fullPath, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const stale of candidates.slice(MAX_RETAINED_SOURCE_PREVIEWS - 1)) {
    const stat = lstatSync(stale.fullPath, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (realpathSync(stale.fullPath) !== path.join(expectedRoot, stale.name)) continue;
    rmSync(stale.fullPath, { recursive: true, force: true });
  }
}
