import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";

const SUPPORTED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);

function containsGit(input: string): boolean {
  return input.split(/[/\\]/).some((part) => part.toLowerCase() === ".git");
}

export function projectPaths(projectRoot: string) {
  const root = path.resolve(projectRoot);
  const physicalRoot = realpathSync(root);

  function escapes(relative: string) {
    return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative);
  }

  function inspect(candidate: string) {
    if (containsGit(candidate)) return;
    const file = path.resolve(root, candidate);
    let relative = path.relative(root, file);
    if (escapes(relative)) {
      if (!path.isAbsolute(candidate)) return;
      relative = path.relative(physicalRoot, file);
      if (escapes(relative)) return;
    }
    // Accept an alias for the root only. No path below it may redirect traversal.
    const target = path.resolve(physicalRoot, relative);
    try {
      const info = lstatSync(target);
      if (info.isSymbolicLink()) return;
      const physical = realpathSync(target);
      if (physical !== target || containsGit(path.relative(physicalRoot, physical))) return;
      return { file, physical, info };
    } catch {
      return;
    }
  }

  return { physicalRoot, inspect };
}

export async function expandPaths(
  inputs: string[],
  projectRoot: string,
  limit = 200,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const { inspect } = projectPaths(projectRoot);
  const files = new Map<string, string>();
  const visitedDirs = new Set<string>();

  async function collectFiles(candidate: string, explicit = false): Promise<void> {
    signal?.throwIfAborted();
    if (files.size >= limit) return;
    const entry = inspect(candidate);
    if (!entry) return;
    const { file, physical, info } = entry;
    if (info.isFile()) {
      if (explicit || SUPPORTED_EXTENSIONS.has(path.extname(file))) files.set(physical, file);
      return;
    }
    if (!info.isDirectory() || visitedDirs.has(physical)) return;
    visitedDirs.add(physical);
    const names = await readdir(physical);
    signal?.throwIfAborted();
    for (const name of names) {
      if (files.size >= limit) break;
      if (name === "node_modules" || name === "dist" || containsGit(name)) continue;
      await collectFiles(path.join(file, name));
    }
  }

  for (const input of inputs) {
    if (files.size >= limit) break;
    if (containsGit(input)) continue;
    const wildcard = input.search(/[*?]/);
    if (wildcard < 0) await collectFiles(input, true);
    else {
      // Globs select a tree rooted at the last complete directory before the wildcard.
      if (input.slice(wildcard).split(/[/\\]/).includes("..")) continue;
      await collectFiles(path.dirname(input.slice(0, wildcard) + "*"));
    }
  }
  return [...files.values()];
}

type Paths = ReturnType<typeof projectPaths>;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function regularFile(paths: Paths, file: string, expected?: Stats) {
  const entry = paths.inspect(file);
  if (!entry?.info.isFile() || (expected && (entry.info.dev !== expected.dev || entry.info.ino !== expected.ino))) {
    throw new Error(`Unsafe or changed project file: ${file}`);
  }
  return entry;
}

export async function readSource(paths: Paths, file: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { physical, info } = regularFile(paths, file);
  if (info.size > MAX_FILE_BYTES) return;
  const handle = await open(physical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    regularFile(paths, file, opened);
    signal?.throwIfAborted();
    if (opened.size > MAX_FILE_BYTES) return;
    const bytes = await handle.readFile({ signal });
    signal?.throwIfAborted();
    if (bytes.length > MAX_FILE_BYTES || bytes.includes(0) || !isUtf8(bytes)) return;
    return { bytes, info: opened, physical };
  } finally {
    await handle.close();
  }
}

export interface Change {
  file: string;
  beforeBytes: Buffer;
  after: string;
  info: Stats;
}

export async function writeBatch(paths: Paths, changes: Change[], signal?: AbortSignal) {
  const temps = new Map<string, Stats>();
  const committed: { change: Change; written: Stats }[] = [];

  async function stage(change: Change, rollback = false) {
    const { file, info } = change;
    const active = rollback ? undefined : signal;
    active?.throwIfAborted();
    const target = regularFile(paths, file);
    const suffix = `.ast-edit-${process.pid}-${randomUUID()}.tmp`;
    const temp = target.file + suffix;
    const handle = await open(target.physical + suffix, "wx", 0o600);
    try {
      const staged = await handle.stat();
      temps.set(temp, staged);
      regularFile(paths, temp, staged);
      active?.throwIfAborted();
      await handle.writeFile(rollback ? change.beforeBytes : change.after, { signal: active });
      await handle.chmod(info.mode & 0o7777);
      active?.throwIfAborted();
      return { change, temp, staged: await handle.stat() };
    } finally {
      await handle.close();
    }
  }

  async function install({ change, temp, staged }: Awaited<ReturnType<typeof stage>>, expected: Stats) {
    const target = regularFile(paths, change.file, expected);
    if (target.info.ctimeMs !== expected.ctimeMs) throw new Error(`Changed during apply: ${change.file}`);
    const source = regularFile(paths, temp, staged);
    if (source.info.ctimeMs !== staged.ctimeMs) throw new Error(`Changed staged file: ${temp}`);
    await rename(source.physical, target.physical);
    temps.delete(temp);
  }

  try {
    const batch = [];
    for (const change of changes) batch.push(await stage(change));
    for (const item of batch) {
      signal?.throwIfAborted();
      await install(item, item.change.info);
      committed.push({ change: item.change, written: item.staged });
      signal?.throwIfAborted();
    }
  } catch (error) {
    // Cancellation must not interrupt recovery. Try every restore even if one fails.
    const failures: unknown[] = [];
    for (const { change, written } of committed.reverse()) {
      try {
        const current = regularFile(paths, change.file, written);
        await install(await stage(change, true), current.info);
      } catch (failure) {
        failures.push(failure);
      }
    }
    for (const [temp, staged] of temps) {
      try {
        await unlink(regularFile(paths, temp, staged).physical);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "AST edit failed and recovery was incomplete");
    throw error;
  }
}
