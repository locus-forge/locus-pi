import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/).filter(Boolean));
const EMPTY_SET: ReadonlySet<string> = new Set();

export const GIT_QUERY_SUBCOMMANDS: ReadonlySet<string> = words(
  "branch describe diff diff-files diff-index diff-tree grep log ls-files merge-base name-rev rev-parse show status",
);

export const GIT_DIFF_SUBCOMMANDS: ReadonlySet<string> = words("diff diff-files diff-index diff-tree log show");

const BLOCKED_OPTION_REASON = "git_read blocks output, configuration, pager, signature, and external-process options.";
const BLOCKED_PATH_REASON = "git_read blocks paths outside the repository boundary.";
const THRESHOLD_VALUE = /^\d+%?(?:\/\d+%?)?$/;
const DIGITS_ONLY = /^\d+$/;
const NON_EMPTY = /^.+$/;

interface SubcommandOptionPolicy {
  /** Bare `--flag` only; never consumes the next argv token. */
  boolFlags: ReadonlySet<string>;
  /** `--flag=value` only; never consumes the next argv token. */
  attachedValueFlags: ReadonlySet<string>;
  /** `--flag <value>` or `--flag=<value>` for flags that unconditionally consume one value in Git. */
  separateValueFlags: ReadonlySet<string>;
  separateValuePatterns?: ReadonlyMap<string, RegExp>;
  shortBoolFlags: ReadonlySet<string>;
  /** Short flags that may consume either attached remainder or next separate argv token. */
  shortValueFlags: ReadonlySet<string>;
  shortValuePatterns?: ReadonlyMap<string, RegExp>;
  /** Short flags that may consume an attached remainder only (never the next argv token). */
  shortAttachedValueFlags?: ReadonlyMap<string, RegExp>;
}

const COMMON_DIFF_BOOL =
  "stat numstat shortstat summary name-only name-status patch no-patch raw check dirstat full-index binary " +
  "ignore-space-at-eol ignore-space-change ignore-all-space ignore-blank-lines no-renames find-renames " +
  "find-copies find-copies-harder break-rewrites irreversible-delete minimal patience histogram cumulative " +
  "compact-summary no-color color color-words word-diff no-ext-diff no-textconv relative quiet no-prefix " +
  "function-context indent-heuristic no-indent-heuristic abbrev reverse pickaxe-all pickaxe-regex " +
  "ita-invisible-in-index ita-visible-in-index exit-code";

const COMMON_DIFF_ATTACHED =
  "stat numstat dirstat dirstat-by-file unified inter-hunk-context diff-filter diff-algorithm src-prefix " +
  "dst-prefix line-prefix anchored word-diff word-diff-regex submodule ws-error-highlight color color-words " +
  "color-moved color-moved-ws relative find-renames find-copies break-rewrites abbrev ignore-submodules";

const DIFF_SHORT_ATTACHED: ReadonlyMap<string, RegExp> = new Map<string, RegExp>([
  ["M", THRESHOLD_VALUE],
  ["C", THRESHOLD_VALUE],
  ["B", THRESHOLD_VALUE],
  ["U", DIGITS_ONLY],
  ["l", DIGITS_ONLY],
  ["S", NON_EMPTY],
  ["G", NON_EMPTY],
  ["L", NON_EMPTY],
]);

const DIFF_POLICY: Readonly<SubcommandOptionPolicy> = {
  boolFlags: words(`${COMMON_DIFF_BOOL} cached staged`),
  attachedValueFlags: words(COMMON_DIFF_ATTACHED),
  separateValueFlags: EMPTY_SET,
  shortBoolFlags: words("p s u w b R W U M C B q"),
  shortValueFlags: EMPTY_SET,
  shortAttachedValueFlags: DIFF_SHORT_ATTACHED,
};

const SUBCOMMAND_POLICIES: Readonly<Record<string, SubcommandOptionPolicy>> = {
  describe: {
    boolFlags: words("all tags long always exact-match first-parent broken contains debug dirty abbrev"),
    attachedValueFlags: words("match exclude abbrev candidates dirty mark"),
    separateValueFlags: words("match exclude candidates"),
    separateValuePatterns: new Map([["candidates", DIGITS_ONLY]]),
    shortBoolFlags: EMPTY_SET,
    shortValueFlags: EMPTY_SET,
  },
  diff: DIFF_POLICY,
  "diff-files": DIFF_POLICY,
  "diff-index": DIFF_POLICY,
  "diff-tree": {
    boolFlags: words(`${COMMON_DIFF_BOOL} root recursive no-commit-id oneline abbrev-commit no-abbrev-commit`),
    attachedValueFlags: words(`${COMMON_DIFF_ATTACHED} format pretty date`),
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: words("p s u w b r t m q R W U"),
    shortValueFlags: EMPTY_SET,
    shortAttachedValueFlags: DIFF_SHORT_ATTACHED,
  },
  grep: {
    boolFlags: words(
      "cached untracked line-number column files-with-matches files-without-match count name-only only-matching " +
        "ignore-case word-regexp invert-match extended-regexp basic-regexp fixed-strings perl-regexp full-name " +
        "no-color color heading break show-function function-context null quiet all-match and or not " +
        "recurse-submodules no-recurse-submodules text binary no-textconv no-messages no-exclude-standard " +
        "exclude-standard",
    ),
    attachedValueFlags: words("max-count after-context before-context context threads color max-depth"),
    separateValueFlags: words("max-count after-context before-context context threads max-depth"),
    separateValuePatterns: new Map([
      ["max-count", DIGITS_ONLY],
      ["after-context", DIGITS_ONLY],
      ["before-context", DIGITS_ONLY],
      ["context", DIGITS_ONLY],
      ["threads", DIGITS_ONLY],
      ["max-depth", DIGITS_ONLY],
    ]),
    shortBoolFlags: words("n l L c o i w v E G F P H h z q I a W p s"),
    shortValueFlags: words("e m A B C"),
    shortValuePatterns: new Map([
      ["m", DIGITS_ONLY],
      ["A", DIGITS_ONLY],
      ["B", DIGITS_ONLY],
      ["C", DIGITS_ONLY],
    ]),
  },
  log: {
    boolFlags: words(
      `${COMMON_DIFF_BOOL} oneline graph decorate no-decorate abbrev-commit no-abbrev-commit full-history ` +
        "first-parent merges no-merges topo-order date-order author-date-order all branches tags remotes follow " +
        "boundary simplify-by-decoration ancestry-path dense sparse cherry-pick left-only right-only left-right " +
        "cherry-mark source parents children regexp-ignore-case fixed-strings extended-regexp all-match " +
        "invert-grep no-notes show-linear-break",
    ),
    attachedValueFlags: words(
      `${COMMON_DIFF_ATTACHED} max-count skip min-parents max-parents since after until before author committer ` +
        "grep format pretty date decorate encoding branches tags remotes glob exclude",
    ),
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: words("p s u w b i F E m r q W R U"),
    shortValueFlags: words("n"),
    shortValuePatterns: new Map([["n", DIGITS_ONLY]]),
    shortAttachedValueFlags: DIFF_SHORT_ATTACHED,
  },
  "ls-files": {
    boolFlags: words(
      "cached deleted modified others ignored unmerged killed exclude-standard directory no-empty-directory " +
        "full-name error-unmatch stage sparse eol deduplicate recurse-submodules debug resolve-undo abbrev",
    ),
    attachedValueFlags: words("exclude abbrev format"),
    separateValueFlags: words("exclude format"),
    shortBoolFlags: words("c d m o i u k t v s z"),
    shortValueFlags: words("x"),
  },
  "merge-base": {
    boolFlags: words("all is-ancestor independent octopus fork-point"),
    attachedValueFlags: EMPTY_SET,
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: EMPTY_SET,
    shortValueFlags: EMPTY_SET,
  },
  "name-rev": {
    boolFlags: words("tags name-only always all undefined no-undefined"),
    attachedValueFlags: words("refs exclude"),
    separateValueFlags: words("refs exclude"),
    shortBoolFlags: EMPTY_SET,
    shortValueFlags: EMPTY_SET,
  },
  "rev-parse": {
    boolFlags: words(
      "short verify quiet abbrev-ref show-toplevel show-superproject-working-tree show-cdup show-prefix " +
        "is-inside-work-tree is-inside-git-dir is-bare-repository symbolic symbolic-full-name branches tags " +
        "remotes all revs-only no-revs flags no-flags sq sq-quote",
    ),
    attachedValueFlags: words("abbrev-ref short branches tags remotes exclude glob disambiguate prefix path-format"),
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: words("q"),
    shortValueFlags: EMPTY_SET,
  },
  show: {
    boolFlags: words(`${COMMON_DIFF_BOOL} oneline abbrev-commit no-abbrev-commit`),
    attachedValueFlags: words(`${COMMON_DIFF_ATTACHED} format pretty date`),
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: words("p s u w b q R W U"),
    shortValueFlags: words("n"),
    shortValuePatterns: new Map([["n", DIGITS_ONLY]]),
    shortAttachedValueFlags: DIFF_SHORT_ATTACHED,
  },
  status: {
    boolFlags: words(
      "short branch show-stash ahead-behind no-ahead-behind porcelain long verbose ignored untracked-files " +
        "no-renames find-renames column no-column renames no-lock-index",
    ),
    attachedValueFlags: words("porcelain untracked-files ignore-submodules ignored find-renames column"),
    separateValueFlags: EMPTY_SET,
    shortBoolFlags: words("s b v z u"),
    shortValueFlags: EMPTY_SET,
    shortAttachedValueFlags: new Map([["u", /^(?:no|normal|all)$/]]),
  },
};

export type GitReadValidation = { ok: true; args: string[] } | { ok: false; reason: string };

export function validateGitReadArgs(args: readonly string[], cwd: string): GitReadValidation {
  const subcommand = args[0]!;
  if (!GIT_QUERY_SUBCOMMANDS.has(subcommand)) {
    return { ok: false, reason: `git_read blocks mutating or unsupported subcommand: ${subcommand}` };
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
      if (equals !== -1) {
        const value = arg.slice(equals + 1);
        if (!policy.attachedValueFlags.has(name) && !policy.separateValueFlags.has(name)) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        const pattern = policy.separateValuePatterns?.get(name);
        if (pattern !== undefined && !pattern.test(value)) return { ok: false, reason: BLOCKED_OPTION_REASON };
        if (isFormatFlag(name) && !isValidFormatOption(subcommand, name, value)) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        continue;
      }
      if (policy.boolFlags.has(name)) continue;
      if (policy.separateValueFlags.has(name)) {
        const next = rest[index + 1];
        if (next === undefined) return { ok: false, reason: BLOCKED_OPTION_REASON };
        const pattern = policy.separateValuePatterns?.get(name);
        if (pattern !== undefined && !pattern.test(next)) return { ok: false, reason: BLOCKED_OPTION_REASON };
        if (isFormatFlag(name) && !isValidFormatOption(subcommand, name, next)) {
          return { ok: false, reason: BLOCKED_OPTION_REASON };
        }
        index += 1;
        continue;
      }
      return { ok: false, reason: BLOCKED_OPTION_REASON };
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      if (subcommand === "log" && /^-\d+$/.test(arg)) continue;
      const bundle = arg.slice(1);
      for (let charIndex = 0; charIndex < bundle.length; charIndex += 1) {
        const flag = bundle[charIndex]!;
        if (policy.shortValueFlags.has(flag)) {
          const value = charIndex + 1 < bundle.length ? bundle.slice(charIndex + 1) : rest[index + 1];
          if (value === undefined) return { ok: false, reason: BLOCKED_OPTION_REASON };
          const pattern = policy.shortValuePatterns?.get(flag);
          if (pattern !== undefined && !pattern.test(value)) return { ok: false, reason: BLOCKED_OPTION_REASON };
          if (charIndex + 1 === bundle.length) index += 1;
          break;
        }
        const attachedPattern = policy.shortAttachedValueFlags?.get(flag);
        if (attachedPattern !== undefined && charIndex + 1 < bundle.length) {
          if (attachedPattern.test(bundle.slice(charIndex + 1))) break;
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

function isFormatFlag(name: string): boolean {
  return name === "format" || name === "pretty";
}

const BUILTIN_PRETTY_FORMATS = words("oneline short medium full fuller reference email raw");
const SAFE_SINGLE_PLACEHOLDERS: ReadonlySet<string> = new Set("HhTtPpsfbBdDemnS");
const SAFE_TWO_CHAR_PLACEHOLDER = /^[ac][nNeElLdDrtIish]/;
const SAFE_HEX_ESCAPE = /^x[0-9a-fA-F]{2}/;
const SAFE_LS_FILES_ATOM = /^%\([a-zA-Z0-9:._-]+\)/;

function isValidFormatOption(subcommand: string, name: string, value: string): boolean {
  if (subcommand === "ls-files") return isSafeLsFilesFormat(value);
  if (BUILTIN_PRETTY_FORMATS.has(value)) return true;
  if (value.startsWith("format:") || value.startsWith("tformat:")) {
    return isSafePrettyFormatBody(value.slice(value.indexOf(":") + 1));
  }
  return name === "format" && value.includes("%") && isSafePrettyFormatBody(value);
}

function isSafePrettyFormatBody(body: string): boolean {
  for (let i = 0; i < body.length;) {
    if (body[i] !== "%") {
      i += 1;
      continue;
    }
    const rest = body.slice(i + 1);
    if (rest.startsWith("%")) {
      i += 2;
      continue;
    }
    const hex = SAFE_HEX_ESCAPE.exec(rest);
    if (hex !== null) {
      i += 1 + hex[0].length;
      continue;
    }
    const offset = rest[0] === "+" || rest[0] === "-" || rest[0] === " " ? 1 : 0;
    const afterMod = rest.slice(offset);
    if (SAFE_TWO_CHAR_PLACEHOLDER.test(afterMod)) {
      i += 1 + offset + 2;
      continue;
    }
    if (afterMod.length > 0 && SAFE_SINGLE_PLACEHOLDERS.has(afterMod[0]!)) {
      i += 1 + offset + 1;
      continue;
    }
    return false;
  }
  return true;
}

function isSafeLsFilesFormat(value: string): boolean {
  for (let i = 0; i < value.length;) {
    if (value[i] !== "%") {
      i += 1;
      continue;
    }
    if (value[i + 1] === "%") {
      i += 2;
      continue;
    }
    const atom = SAFE_LS_FILES_ATOM.exec(value.slice(i));
    if (atom === null) return false;
    i += atom[0].length;
  }
  return true;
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
  } else if (candidate.startsWith(":")) {
    const shortMatch = /^([/!^]*):?(.*)$/s.exec(candidate.slice(1));
    if (shortMatch === null) return false;
    if (shortMatch[1]!.includes("/") && (realRepoRoot === undefined || realCwd !== realRepoRoot)) return false;
    candidate = shortMatch[2]!;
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
  let stat;
  try {
    stat = lstatSync(targetPath, { throwIfNoEntry: false });
  } catch {
    return false;
  }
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
