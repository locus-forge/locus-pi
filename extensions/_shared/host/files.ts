import { lstatSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

const SUPPORTED_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);

function containsGit(input: string): boolean {
  return input.split(/[/\\]/).some((part) => part.toLowerCase() === ".git");
}

function projectPaths(projectRoot: string) {
  const root = path.resolve(projectRoot);
  const physicalRoot = realpathSync(root);

  function inspect(candidate: string) {
    const file = path.resolve(root, candidate);
    const relative = path.relative(root, file);
    if (
      containsGit(candidate) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    )
      return;
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink()) return;
      const physical = realpathSync(file);
      // Also exclude directory aliases below the root, including links into .git.
      if (physical !== path.resolve(physicalRoot, relative) || containsGit(path.relative(physicalRoot, physical)))
        return;
      return { file, physical, info };
    } catch {
      return;
    }
  }

  return { physicalRoot, inspect };
}

export async function expandPaths(inputs: string[], projectRoot: string, limit = 200): Promise<string[]> {
  const { inspect } = projectPaths(projectRoot);
  const files = new Set<string>();
  const visitedDirs = new Set<string>();

  async function collectFiles(candidate: string, explicit = false): Promise<void> {
    if (files.size >= limit) return;
    const entry = inspect(candidate);
    if (!entry) return;
    const { file, physical, info } = entry;
    if (info.isFile()) {
      if (explicit || SUPPORTED_EXTENSIONS.has(path.extname(file))) files.add(file);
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
  return [...files];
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
