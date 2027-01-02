import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

export const GIT_QUERY_SUBCOMMANDS: ReadonlySet<string> = words(
  "branch describe diff diff-files diff-index diff-tree grep log ls-files merge-base name-rev rev-parse show status",
);

export const GIT_DIFF_SUBCOMMANDS: ReadonlySet<string> = words("diff diff-files diff-index diff-tree log show");

const BLOCKED_OPTION_REASON = "git_read blocks output, configuration, pager, signature, and external-process options.";
const BLOCKED_PATH_REASON = "git_read blocks paths outside the repository boundary.";
const THRESHOLD_VALUE = /^\d+%?(?:\/\d+%?)?$/;

interface SubcommandOptionPolicy {
  boolFlags: ReadonlySet<string>;
  valueFlags: ReadonlySet<string>;
  optionalValueFlags: ReadonlySet<string>;
  shortBoolFlags: ReadonlySet<string>;
  shortValueFlags: ReadonlySet<string>;
  shortOptionalValueFlags?: ReadonlyMap<string, RegExp>;
  allowNumericDash?: boolean;
}

const COMMON_DIFF_BOOL =
  "stat numstat shortstat summary name-only name-status patch no-patch raw check dirstat full-index binary " +
  "ignore-space-at-eol ignore-space-change ignore-all-space ignore-blank-lines no-renames find-renames " +
  "find-copies find-copies-harder break-rewrites irreversible-delete minimal patience histogram cumulative " +
  "compact-summary no-color color color-words word-diff no-ext-diff no-textconv relative quiet no-prefix " +
  "function-context indent-heuristic no-indent-heuristic abbrev reverse pickaxe-all pickaxe-regex " +
  "ita-invisible-in-index ita-visible-in-index exit-code";

const COMMON_DIFF_VALUE =
  "unified inter-hunk-context diff-filter diff-algorithm src-prefix dst-prefix line-prefix anchored " +
  "word-diff-regex submodule dirstat-by-file ws-error-highlight color-moved color-moved-ws relative " +
  "find-renames find-copies abbrev stat ignore-submodules";

const COMMON_DIFF_OPTIONAL =
  "stat numstat dirstat color color-words word-diff color-moved color-moved-ws find-renames find-copies " +
  "break-rewrites relative ignore-submodules abbrev submodule";

const DIFF_POLICY: SubcommandOptionPolicy = {
  boolFlags: words(`${COMMON_DIFF_BOOL} cached staged`),
  valueFlags: words(COMMON_DIFF_VALUE),
  optionalValueFlags: words(COMMON_DIFF_OPTIONAL),
  shortBoolFlags: words("p s u w b R W M C B q"),
  shortValueFlags: words("U S G l"),
  shortOptionalValueFlags: new Map([
    ["M", THRESHOLD_VALUE],
    ["C", THRESHOLD_VALUE],
    ["B", THRESHOLD_VALUE],
  ]),
};

const SUBCOMMAND_POLICIES: Readonly<Record<string, SubcommandOptionPolicy>> = {
  describe: {
    boolFlags: words("all tags long always exact-match first-parent broken contains debug dirty abbrev"),
    valueFlags: words("match exclude abbrev candidates dirty mark"),
    optionalValueFlags: words("dirty abbrev"),
    shortBoolFlags: new Set(),
    shortValueFlags: new Set(),
  },
  diff: DIFF_POLICY,
  "diff-files": DIFF_POLICY,
  "diff-index": DIFF_POLICY,
  "diff-tree": {
    boolFlags: words(`${COMMON_DIFF_BOOL} root recursive no-commit-id oneline abbrev-commit no-abbrev-commit`),
    valueFlags: words(`${COMMON_DIFF_VALUE} format pretty date`),
    optionalValueFlags: words(`${COMMON_DIFF_OPTIONAL} format pretty`),
    shortBoolFlags: words("p s u w b r t m q R W"),
    shortValueFlags: words("U S G l"),
  },
  grep: {
    boolFlags: words(
      "cached untracked line-number column files-with-matches files-without-match count name-only only-matching " +
        "ignore-case word-regexp invert-match extended-regexp basic-regexp fixed-strings perl-regexp full-name " +
        "no-color color heading break show-function function-context null quiet all-match and or not " +
        "recurse-submodules no-recurse-submodules text binary no-textconv no-messages no-exclude-standard " +
        "exclude-standard",
    ),
    valueFlags: words("regexp max-count after-context before-context context threads color max-depth parent-basename"),
    optionalValueFlags: words("color"),
    shortBoolFlags: words("n l L c o i w v E G F P H h z q I a W p s"),
    shortValueFlags: words("e m A B C"),
  },
  log: {
    boolFlags: words(
      `${COMMON_DIFF_BOOL} oneline graph decorate no-decorate abbrev-commit no-abbrev-commit full-history ` +
        "first-parent merges no-merges topo-order date-order author-date-order all branches tags remotes follow " +
        "boundary simplify-by-decoration ancestry-path dense sparse cherry-pick left-only right-only left-right " +
        "cherry-mark source parents children regexp-ignore-case fixed-strings extended-regexp all-match " +
        "invert-grep no-notes show-linear-break",
    ),
    valueFlags: words(
      `${COMMON_DIFF_VALUE} max-count skip min-parents max-parents since after until before author committer ` +
        "grep format pretty date decorate encoding branches tags remotes glob exclude",
    ),
    optionalValueFlags: words(`${COMMON_DIFF_OPTIONAL} decorate branches tags remotes format pretty`),
    shortBoolFlags: words("p s u w b i F E m r q W R"),
    shortValueFlags: words("n U S G L l"),
    allowNumericDash: true,
  },
  "ls-files": {
    boolFlags: words(
      "cached deleted modified others ignored unmerged killed exclude-standard directory no-empty-directory " +
        "full-name error-unmatch stage sparse eol deduplicate recurse-submodules debug resolve-undo abbrev",
    ),
    valueFlags: words("exclude abbrev format"),
    optionalValueFlags: words("abbrev"),
    shortBoolFlags: words("c d m o i u k t v s z"),
    shortValueFlags: words("x"),
  },
  "merge-base": {
    boolFlags: words("all is-ancestor independent octopus fork-point"),
    valueFlags: new Set(),
    optionalValueFlags: new Set(),
    shortBoolFlags: new Set(),
    shortValueFlags: new Set(),
  },
  "name-rev": {
    boolFlags: words("tags name-only always all undefined no-undefined"),
    valueFlags: words("refs exclude"),
    optionalValueFlags: new Set(),
    shortBoolFlags: new Set(),
    shortValueFlags: new Set(),
  },
  "rev-parse": {
    boolFlags: words(
      "short verify quiet abbrev-ref show-toplevel show-superproject-working-tree show-cdup show-prefix " +
        "is-inside-work-tree is-inside-git-dir is-bare-repository symbolic symbolic-full-name branches tags " +
        "remotes all revs-only no-revs flags no-flags sq sq-quote",
    ),
    valueFlags: words("abbrev-ref short branches tags remotes exclude glob disambiguate prefix path-format"),
    optionalValueFlags: words("short abbrev-ref branches tags remotes"),
    shortBoolFlags: words("q"),
    shortValueFlags: new Set(),
  },
  show: {
    boolFlags: words(`${COMMON_DIFF_BOOL} oneline abbrev-commit no-abbrev-commit`),
    valueFlags: words(`${COMMON_DIFF_VALUE} format pretty date`),
    optionalValueFlags: words(`${COMMON_DIFF_OPTIONAL} format pretty`),
    shortBoolFlags: words("p s u w b q R W"),
    shortValueFlags: words("n U S G l"),
  },
  status: {
    boolFlags: words(
      "short branch show-stash ahead-behind no-ahead-behind porcelain long verbose ignored untracked-files " +
        "no-renames find-renames column no-column renames no-lock-index",
    ),
    valueFlags: words("porcelain untracked-files ignore-submodules ignored find-renames column"),
    optionalValueFlags: words("porcelain untracked-files ignore-submodules ignored find-renames column"),
    shortBoolFlags: words("s b v z u"),
    shortValueFlags: new Set(),
    shortOptionalValueFlags: new Map([["u", /^(?:no|normal|all)$/]]),
  },
};

export type GitReadValidation = { ok: true; args: string[] } | { ok: false; reason: string };

export function validateGitReadArgs(args: readonly string[], cwd: string): GitReadValidation {
  const subcommand = args[0]!;
  if (!GIT_QUERY_SUBCOMMANDS.has(subcommand)) {
    return {
      ok: false,
      reason: `git_read blocks mutating or unsupported subcommand: ${subcommand}`,
    };
  }
  if (subcommand === "branch") {
    if (args.length === 2 && args[1] === "--show-current") return { ok: true, args: [...args] };
    return { ok: false, reason: "git_read allows `branch` only for showing the current branch." };
  }

  const policy = SUBCOMMAND_POLICIES[subcommand]!;
  const rest = args.slice(1);
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      const hasInlineValue = equals !== -1;
      const inlineValue = hasInlineValue ? arg.slice(equals + 1) : undefined;
      if (hasInlineValue) {
        if (!policy.valueFlags.has(name) && !policy.optionalValueFlags.has(name)) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        if ((name === "format" || name === "pretty") && inlineValue?.includes("%G")) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        continue;
      }
      if (policy.optionalValueFlags.has(name) || policy.boolFlags.has(name)) continue;
      if (policy.valueFlags.has(name)) {
        const next = rest[index + 1];
        if (next === undefined) return { ok: false, reason: BLOCKED_OPTION_REASON };
        if ((name === "format" || name === "pretty") && next.includes("%G")) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        index += 1;
        continue;
      }
      return { ok: false, reason: BLOCKED_OPTION_REASON };
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      if (policy.allowNumericDash && /^-\d+$/.test(arg)) continue;
      const bundle = arg.slice(1);
      for (let charIndex = 0; charIndex < bundle.length; charIndex += 1) {
        const flag = bundle[charIndex]!;
        if (policy.shortValueFlags.has(flag)) {
          if (charIndex + 1 < bundle.length) break;
          if (index + 1 >= rest.length) return { ok: false, reason: BLOCKED_OPTION_REASON };
          index += 1;
          break;
        }
        const optionalPattern = policy.shortOptionalValueFlags?.get(flag);
        if (optionalPattern !== undefined && charIndex + 1 < bundle.length) {
          if (optionalPattern.test(bundle.slice(charIndex + 1))) break;
        }
        if (!policy.shortBoolFlags.has(flag)) return { ok: false, reason: BLOCKED_OPTION_REASON };
      }
      continue;
    }
    positionals.push(arg);
  }

  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return { ok: false, reason: BLOCKED_PATH_REASON };
  }
  const realRepoRoot = findGitRepoRoot(realCwd);
  if (subcommand === "diff" && realRepoRoot === undefined) {
    return { ok: false, reason: BLOCKED_PATH_REASON };
  }
  for (const operand of positionals) {
    if (!isOperandInsideCwd(operand, realCwd, realRepoRoot)) {
      return { ok: false, reason: BLOCKED_PATH_REASON };
    }
  }
  return { ok: true, args: [...args] };
}

function findGitRepoRoot(startDir: string): string | undefined {
  let current = startDir;
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isOperandInsideCwd(operand: string, realCwd: string, realRepoRoot: string | undefined): boolean {
  let candidate = operand;
  if (candidate.startsWith(":(")) {
    const closeIndex = candidate.indexOf(")");
    if (closeIndex === -1) return false;
    const magic = candidate.slice(2, closeIndex).split(",");
    if (magic.includes("top") && (realRepoRoot === undefined || realCwd !== realRepoRoot)) return false;
    candidate = candidate.slice(closeIndex + 1);
  } else if (candidate.startsWith(":!") || candidate.startsWith(":^")) {
    candidate = candidate.slice(2);
  }
  if (candidate === "") return true;
  if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) return false;
  if (path.isAbsolute(candidate)) {
    const resolved = path.resolve(candidate);
    return isInsideRoot(resolved, realCwd) && isRealTargetInsideRoot(resolved, realCwd);
  }
  if (candidate === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)) {
    const resolved = path.resolve(realCwd, candidate);
    return isInsideRoot(resolved, realCwd) && isRealTargetInsideRoot(resolved, realCwd);
  }
  return isRealTargetInsideRoot(path.resolve(realCwd, candidate), realCwd);
}

function isRealTargetInsideRoot(targetPath: string, realCwd: string, depth = 0): boolean {
  if (depth > 16) return false;
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat === undefined) return true;
  try {
    return isInsideRoot(realpathSync(targetPath), realCwd);
  } catch {
    if (!stat.isSymbolicLink()) return false;
    try {
      const next = path.resolve(path.dirname(targetPath), readlinkSync(targetPath));
      return isInsideRoot(next, realCwd) && isRealTargetInsideRoot(next, realCwd, depth + 1);
    } catch {
      return false;
    }
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}
