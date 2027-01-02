/**
 * Copy one saved workflow namespace or flat root workflow between catalog sources.
 *
 * A folder namespace copies its optional root, direct children, and resources;
 * a flat root workflow copies its single `.workflow.mjs` file. Destinations are
 * claimed exclusively and never overwritten.
 */

import {
  closeSync,
  constants,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { WorkflowCatalogCurrentRow } from "./workflow-catalog.js";
import { readSelectedWorkflowSource } from "./workflow-catalog.js";
import { WORKFLOW_ENTRY_SUFFIX } from "../runtime/workflow-discovery.js";
import { WORKFLOW_ROOT_DIRNAME, WORKFLOW_SAVED_SOURCE_DIRNAME } from "../runtime/workflow-run-layout.js";

export type WorkflowCopyDestination = "project" | "personal";

export type WorkflowCopyResult =
  | {
      status: "copied";
      destination: WorkflowCopyDestination;
      destinationPath: string;
      rootName: string;
    }
  | {
      status: "exists";
      destination: WorkflowCopyDestination;
      destinationPath: string;
      conflictPath: string;
      rootName: string;
    };

/** Destinations that add a new, higher- or lower-scope editable copy. */
export function workflowCopyDestinations(row: WorkflowCatalogCurrentRow): WorkflowCopyDestination[] {
  if (folderOwnedNamespaceDirectory(row) === undefined && flatRootWorkflowPath(row) === undefined) return [];
  if (row.source === "project") return ["personal"];
  if (row.source === "personal") return ["project"];
  return ["project", "personal"];
}

/** Copy the selected namespace or flat root workflow after revalidating its current identity. */
export function copyWorkflowNamespace(
  selected: WorkflowCatalogCurrentRow,
  destination: WorkflowCopyDestination,
  projectRoot: string,
  workingDirectory: string,
): WorkflowCopyResult {
  if (!workflowCopyDestinations(selected).includes(destination)) {
    throw new Error(
      `Workflow ${JSON.stringify(selected.name)} cannot be copied from ${selected.sourceLabel} to ${copyDestinationLabel(destination)}.`,
    );
  }
  const sourceDirectory = folderOwnedNamespaceDirectory(selected);
  const flatSourcePath = sourceDirectory === undefined ? flatRootWorkflowPath(selected) : undefined;
  const isFlat = sourceDirectory === undefined;
  const boundaryRoot = destination === "project" ? path.resolve(projectRoot) : path.resolve(homedir());
  const catalogDirectory = path.join(boundaryRoot, WORKFLOW_ROOT_DIRNAME, WORKFLOW_SAVED_SOURCE_DIRNAME);
  const folderDestinationPath = path.join(catalogDirectory, selected.rootName);
  const flatDestinationPath = path.join(catalogDirectory, `${selected.rootName}${WORKFLOW_ENTRY_SUFFIX}`);
  const destinationPath = isFlat ? flatDestinationPath : folderDestinationPath;
  const conflictCandidates = isFlat
    ? [flatDestinationPath, folderDestinationPath]
    : [folderDestinationPath, flatDestinationPath];
  assertSafeDestinationChain(boundaryRoot, [WORKFLOW_ROOT_DIRNAME, WORKFLOW_SAVED_SOURCE_DIRNAME]);
  for (const conflictPath of conflictCandidates) {
    if (lstatSync(conflictPath, { throwIfNoEntry: false }) !== undefined) {
      return {
        status: "exists",
        destination,
        destinationPath,
        conflictPath,
        rootName: selected.rootName,
      };
    }
  }

  const state = readSelectedWorkflowSource(selected, projectRoot, workingDirectory);
  if (state.kind !== "ready") throw new Error(state.message);

  if (isFlat) {
    if (flatSourcePath === undefined || path.resolve(state.path) !== path.resolve(flatSourcePath)) {
      throw new Error(
        `Workflow ${JSON.stringify(selected.rootName)} changed after catalog selection. Nothing was copied; refresh /workflows list.`,
      );
    }
    const sourceBytes = readConfinedRegularFlatWorkflow(flatSourcePath, selected.source, projectRoot);
    prepareDestinationCatalog(boundaryRoot, catalogDirectory);
    writeExclusiveFile(destinationPath, sourceBytes);
    return { status: "copied", destination, destinationPath, rootName: selected.rootName };
  }

  if (path.resolve(path.dirname(state.path)) !== path.resolve(sourceDirectory)) {
    throw new Error(
      `Workflow namespace ${JSON.stringify(selected.rootName)} changed after catalog selection. Nothing was copied; refresh /workflows list.`,
    );
  }
  assertNamespaceSymlinksConfined(sourceDirectory);

  prepareDestinationCatalog(boundaryRoot, catalogDirectory);

  let claimed = false;
  try {
    mkdirSync(destinationPath);
    claimed = true;
    for (const entry of readdirSync(sourceDirectory)) {
      cpSync(path.join(sourceDirectory, entry), path.join(destinationPath, entry), {
        recursive: true,
        dereference: true,
        force: false,
        errorOnExist: true,
      });
    }
  } catch (error) {
    if (claimed) rmSync(destinationPath, { recursive: true, force: true });
    throw error;
  }

  return { status: "copied", destination, destinationPath, rootName: selected.rootName };
}

/** Read a single-file workflow only when confined to its catalog root and backed by a regular file. */
function readConfinedRegularFlatWorkflow(
  sourcePath: string,
  source: WorkflowCatalogCurrentRow["source"],
  projectRoot: string,
): Buffer {
  const leafStat = lstatSync(sourcePath);
  if (!leafStat.isFile() && !leafStat.isSymbolicLink()) {
    throw new Error(`Workflow copy source is not a regular file: ${sourcePath}`);
  }
  const sourceCatalogRoot = path.dirname(sourcePath);
  const physicalCatalogRoot = realpathSync(sourceCatalogRoot);
  if (source === "project" || source === "personal") {
    const scopeRoot = source === "project" ? path.resolve(projectRoot) : path.resolve(homedir());
    assertPathWithinBoundary(physicalCatalogRoot, realpathSync(scopeRoot), "source");
  }
  const physicalSource = realpathSync(sourcePath);
  assertPathWithinBoundary(physicalSource, physicalCatalogRoot, "source");

  const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(physicalSource, readFlags);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Workflow copy source is not a regular file: ${sourcePath}`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeExclusiveFile(destinationPath: string, content: Buffer): void {
  const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let claimed = false;
  try {
    fd = openSync(destinationPath, writeFlags, 0o644);
    claimed = true;
    writeFileSync(fd, content);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Preserve the write error if closing also fails.
      }
      fd = undefined;
    }
    if (claimed) rmSync(destinationPath, { force: true });
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Materialization may follow links only when their targets stay in this namespace. */
function assertNamespaceSymlinksConfined(sourceDirectory: string): void {
  const physicalRoot = realpathSync(sourceDirectory);
  const inspect = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const entryPath = path.join(directory, entry);
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        assertPathWithinBoundary(realpathSync(entryPath), physicalRoot);
      } else if (stat.isDirectory()) {
        inspect(entryPath);
      }
    }
  };
  inspect(sourceDirectory);
}

export function copyDestinationLabel(destination: WorkflowCopyDestination): "Project" | "User" {
  return destination === "project" ? "Project" : "User";
}

function folderOwnedNamespaceDirectory(row: WorkflowCatalogCurrentRow): string | undefined {
  const directory = path.dirname(row.originPath);
  if (path.basename(directory) !== row.rootName) return undefined;
  if (
    row.rootName === WORKFLOW_SAVED_SOURCE_DIRNAME &&
    path.basename(path.dirname(directory)) === WORKFLOW_ROOT_DIRNAME
  ) {
    return undefined;
  }
  return directory;
}

function flatRootWorkflowPath(row: WorkflowCatalogCurrentRow): string | undefined {
  if (folderOwnedNamespaceDirectory(row) !== undefined) return undefined;
  if (row.role !== "root" || row.name !== row.rootName) return undefined;
  if (path.basename(row.originPath) !== `${row.rootName}${WORKFLOW_ENTRY_SUFFIX}`) return undefined;
  return row.originPath;
}

function prepareDestinationCatalog(boundaryRoot: string, catalogDirectory: string): void {
  assertSafeDestinationChain(boundaryRoot, [WORKFLOW_ROOT_DIRNAME, WORKFLOW_SAVED_SOURCE_DIRNAME]);
  mkdirSync(catalogDirectory, { recursive: true });
  assertPathWithinBoundary(realpathSync(catalogDirectory), realpathSync(boundaryRoot));
}

function assertSafeDestinationChain(boundaryRoot: string, relativeParts: readonly string[]): void {
  let current = boundaryRoot;
  for (const part of relativeParts) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) throw new Error(`Workflow copy destination contains a symbolic link: ${current}`);
    if (!stat.isDirectory()) throw new Error(`Workflow copy destination is not a directory: ${current}`);
  }
}

function assertPathWithinBoundary(
  candidate: string,
  boundary: string,
  subject: "source" | "destination" = "destination",
): void {
  const relative = path.relative(boundary, candidate);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Workflow copy ${subject} escapes its allowed root: ${candidate}`);
  }
}
