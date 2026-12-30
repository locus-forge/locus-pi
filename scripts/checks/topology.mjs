import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { delimiter, join, posix } from "node:path";
import { parse } from "smol-toml";

// CI has no Locus installation. Apply its meaningful-file rule to the same
// Git inventory even there. Local Locus also checks line growth and renames.
const base = process.env.LOCUS_TOPOLOGY_BASE ?? "origin/dev";
if (!base || base.startsWith("-")) throw new Error("Expected a non-option Git base ref.");
const config = parse(readFileSync(".locus-topology.toml", "utf8"));
const excluded = new Set([
  ".cache",
  ".git",
  ".hg",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".svn",
  ".tox",
  ".venv",
  "__pycache__",
  "build",
  "cache",
  "coverage",
  "dist",
  "generated",
  "node_modules",
  "target",
  "vendor",
  "venv",
  ...(config.exclude_dirs ?? []),
]);

const counts = new Map();
function count(file) {
  const directory = posix.dirname(file);
  if (directory === "." || directory.split("/").some((part) => excluded.has(part))) return;
  if ([".md", ".markdown", ".mdown", ".mkd"].includes(posix.extname(file).toLowerCase())) return;
  if (
    config.exclude_paths?.some((pattern) =>
      pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : posix.matchesGlob(file, pattern),
    )
  )
    return;
  counts.set(directory, (counts.get(directory) ?? 0) + 1);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

// The size limit is absolute, even on a branch forked before the cleanup.
// Check the line comparison base even on hosts without Locus.
git("merge-base", "HEAD", base);

for (const file of new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0"))) {
  if (!file) continue;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size) count(file);
}

for (const [directory, files] of counts) {
  // Its eight public workflows and diagram ship and copy together.
  const limit = directory === "examples/workflows/post-code-review" ? 9 : 7;
  if (files > limit) {
    console.error(
      `directory-files ${directory}: ${files} meaningful direct files (limit ${limit}). Group by responsibility.`,
    );
    process.exitCode = 1;
  }
}

const result = spawnSync("locus", ["topology", "check", "--base", base], { stdio: "inherit" });
if (result.error?.code === "ENOENT") {
  // An existing launcher with a missing interpreter also reports ENOENT.
  if (process.env.PATH?.split(delimiter).some((dir) => lstatSync(join(dir, "locus"), { throwIfNoEntry: false })))
    throw result.error;
  console.log("Directory check ran. Install Locus to also check file line growth.");
} else if (result.error) {
  throw result.error;
} else if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
}
