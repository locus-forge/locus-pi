import { lstatSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

export const LOCUS_PI_ROOT_DIRNAME = ".locus-pi";

export function locusPiRootDir(projectRoot: string): string {
  return path.join(projectRoot, LOCUS_PI_ROOT_DIRNAME);
}

const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);

function containsGit(input: string): boolean {
  return input.split(/[/\\]/).some((part) => part.toLowerCase() === ".git");
}

function projectPaths(projectRoot: string) {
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

export async function expandPaths(inputs: string[], projectRoot: string, limit = 200): Promise<string[]> {
  const { inspect } = projectPaths(projectRoot);
  const files = new Map<string, string>();
  const visitedDirs = new Set<string>();

  async function collectFiles(candidate: string, explicit = false): Promise<void> {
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

export function runtimeStateDir(projectRoot: string): string {
  return path.join(projectRoot, ".locus", "runtime");
}

export function sessionJsonlPath(projectRoot: string): string {
  return path.join(runtimeStateDir(projectRoot), "session-state.jsonl");
}

export function artifactStoreDir(projectRoot: string): string {
  return path.join(runtimeStateDir(projectRoot), "artifacts");
}
