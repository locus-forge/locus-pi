import { randomUUID } from "node:crypto";
import { type Change, projectPaths, readSource, writeBatch } from "./lib/paths.js";
import path from "node:path";
import { Lang, parse, registerDynamicLanguage } from "@ast-grep/napi";
import type { SgNode } from "@ast-grep/napi";
import pythonLanguage from "@ast-grep/lang-python";

export const AST_LANGUAGES = ["auto", "javascript", "typescript", "tsx", "python"] as const;
export type AstLanguage = (typeof AST_LANGUAGES)[number];

export interface AstMatch {
  file: string;
  line: number;
  column: number;
  text: string;
  captures: Record<string, string>;
}
export interface Replacement {
  file: string;
  before: string;
  after: string;
  replacements: number;
}
export interface Preview {
  id: string;
  createdAt: string;
  bytes: number;
  physicalRoot: string;
  order: number;
  replacements: Replacement[];
}

const MAX_PREVIEWS = 32;
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const previews = new Map<string, Preview>();
let pythonRegistered = false;
let sequence = 0;

export async function astSearch(
  pattern: string,
  files: string[],
  language: AstLanguage,
  projectRoot: string,
  signal?: AbortSignal,
  maxMatches = 500,
): Promise<{ matches: AstMatch[]; filesSearched: number; capped: boolean }> {
  signal?.throwIfAborted();
  const paths = projectPaths(projectRoot);
  const captureNames = extractCaptureNames(pattern);
  const matches: AstMatch[] = [];
  let filesSearched = 0;
  for (const file of files) {
    const source = await readSource(paths, file, signal);
    if (!source) continue;
    const root = parseFile(file, source.bytes.toString(), language);
    filesSearched++;
    for (const node of findAllMatches(file, root.root(), pattern)) {
      const range = node.range();
      matches.push({
        file,
        line: range.start.line + 1,
        column: range.start.column + 1,
        text: node.text(),
        captures: getCaptures(node, captureNames),
      });
      if (matches.length >= maxMatches) return { matches, filesSearched, capped: true };
    }
  }
  return { matches, filesSearched, capped: false };
}

export async function astPreview(
  ops: Array<{ pat: string; out: string }>,
  files: string[],
  language: AstLanguage,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<Preview> {
  signal?.throwIfAborted();
  const paths = projectPaths(projectRoot);
  const replacements: Replacement[] = [];
  let bytes = 0;
  for (const file of files) {
    const source = await readSource(paths, file, signal);
    if (!source) continue;
    const before = source.bytes.toString();
    let after = before;
    let count = 0;
    for (const op of ops) {
      signal?.throwIfAborted();
      const captureNames = extractCaptureNames(op.pat);
      const root = parseFile(file, after, language);
      let inserted = 0;
      const edits = findAllMatches(file, root.root(), op.pat).map((node) => {
        const text = renderReplacement(op.out, node, captureNames);
        inserted += Buffer.byteLength(text);
        checkBudget(inserted);
        return node.replace(text);
      });
      if (edits.length === 0) continue;
      after = root.root().commitEdits(edits);
      checkBudget(bytes + source.bytes.length + Buffer.byteLength(after));
      count += edits.length;
    }
    if (count > 0) {
      bytes += source.bytes.length + Buffer.byteLength(after);
      replacements.push({ file: source.physical, before, after, replacements: count });
    }
  }
  signal?.throwIfAborted();
  const id = `ast_${randomUUID()}`;
  const preview = {
    id,
    createdAt: new Date().toISOString(),
    replacements,
    bytes,
    physicalRoot: paths.physicalRoot,
    order: ++sequence,
  };
  let total = bytes;
  for (const cached of previews.values()) total += cached.bytes;
  for (const cached of previews.values()) {
    if (previews.size < MAX_PREVIEWS && total <= MAX_PREVIEW_BYTES) break;
    previews.delete(cached.id);
    total -= cached.bytes;
  }
  previews.set(id, preview);
  return preview;
}

function checkBudget(bytes: number) {
  if (bytes > MAX_PREVIEW_BYTES) throw new AstEngineError("Preview exceeds 32 MiB. Select fewer files or edits.");
}

export function getPreview(id: string): Preview | undefined {
  const preview = previews.get(id);
  if (preview) {
    previews.delete(id);
    previews.set(id, preview);
  }
  return preview;
}

export function getLatestPendingPreview(projectRoot: string): Preview | undefined {
  const paths = projectPaths(projectRoot);
  const latest = [...previews.values()]
    .sort((a, b) => b.order - a.order)
    .find(
      (preview) =>
        preview.physicalRoot === paths.physicalRoot &&
        preview.replacements.length > 0 &&
        preview.replacements.every(({ file }) => paths.inspect(file)?.info.isFile()),
    );
  return latest && getPreview(latest.id);
}

function projectPreview(id: string, physicalRoot: string): Preview {
  const preview = previews.get(id);
  if (!preview) throw new AstEngineError(`Unknown preview: ${id}`);
  if (preview.physicalRoot !== physicalRoot) throw new AstEngineError("Preview belongs to a different project root");
  return preview;
}

export function discardPreview(id: string, projectRoot: string): boolean {
  projectPreview(id, projectPaths(projectRoot).physicalRoot);
  return previews.delete(id);
}

export async function applyPreview(
  id: string,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<{ applied: number; stale: string[] }> {
  signal?.throwIfAborted();
  const paths = projectPaths(projectRoot);
  const preview = projectPreview(id, paths.physicalRoot);
  const stale: string[] = [];
  const changes: Change[] = [];
  for (const { file, before, after } of preview.replacements) {
    const source = await readSource(paths, file, signal);
    if (!source || source.bytes.toString() !== before) stale.push(file);
    else changes.push({ file, after, beforeBytes: source.bytes, info: source.info });
  }
  signal?.throwIfAborted();
  if (stale.length) return { applied: 0, stale };
  await writeBatch(paths, changes, signal);
  previews.delete(id);
  return { applied: changes.length, stale: [] };
}

export function astErrorMessage(error: unknown): string {
  return error instanceof AstEngineError
    ? error.message
    : `AST operation failed: ${String(error instanceof Error ? error.message : error)}`;
}

function parseFile(file: string, text: string, language: AstLanguage) {
  const lang = resolveLanguage(file, language);
  try {
    return parse(lang, text);
  } catch (error) {
    throw new AstEngineError(
      `Failed to parse ${file} as ${languageLabel(lang)}: ${String(error instanceof Error ? error.message : error)}`,
    );
  }
}

function resolveLanguage(file: string, language: AstLanguage): Lang | "python" {
  if (language !== "auto") {
    if (language === "python") registerPython();
    return languageToAstGrep(language);
  }
  const ext = path.extname(file).toLowerCase();
  if (ext === ".ts") return Lang.TypeScript;
  if (ext === ".tsx" || ext === ".jsx") return Lang.Tsx;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return Lang.JavaScript;
  if (ext === ".py") {
    registerPython();
    return "python";
  }
  throw new AstEngineError(
    `Unsupported AST language for ${file}. Use one of: .js, .jsx, .mjs, .cjs, .ts, .tsx, .py, or pass a language override.`,
  );
}

function languageToAstGrep(language: Exclude<AstLanguage, "auto">): Lang | "python" {
  switch (language) {
    case "javascript":
      return Lang.JavaScript;
    case "typescript":
      return Lang.TypeScript;
    case "tsx":
      return Lang.Tsx;
    case "python":
      return "python";
  }
}

function registerPython(): void {
  if (pythonRegistered) return;
  registerDynamicLanguage({ python: pythonLanguage });
  pythonRegistered = true;
}

function languageLabel(language: Lang | "python"): string {
  return language === "python" ? "python" : language;
}

function renderReplacement(template: string, node: SgNode, captureNames: string[]): string {
  return template.replace(/\$\$\$([A-Z][A-Z0-9_]*)|\$([A-Z][A-Z0-9_]*)/g, (token, multi, single) => {
    const name = multi ?? single;
    if (!captureNames.includes(name)) return token;
    const match = node.getMatch(name)?.text();
    if (!multi && match !== undefined) return match;
    return (
      node
        .getMultipleMatches(name)
        .map((item) => item.text())
        .join("") ||
      match ||
      ""
    );
  });
}

function getCaptures(node: SgNode, captureNames: string[]): Record<string, string> {
  const captures: Record<string, string> = {};
  for (const name of captureNames) {
    const multiple = node.getMultipleMatches(name);
    captures[name] =
      multiple.length > 1
        ? multiple.map((match) => match.text()).join("")
        : (node.getMatch(name)?.text() ?? multiple[0]?.text() ?? "");
  }
  return captures;
}

function extractCaptureNames(pattern: string): string[] {
  const names = new Set<string>();
  for (const match of pattern.matchAll(/\${1,3}([A-Z][A-Z0-9_]*)/g)) {
    const name = match[1];
    if (name) names.add(name);
  }
  return [...names];
}

function findAllMatches(file: string, node: SgNode, pattern: string): SgNode[] {
  try {
    return node.findAll(pattern);
  } catch (error) {
    throw new AstEngineError(
      `Invalid AST pattern for ${file}: ${String(error instanceof Error ? error.message : error)}`,
    );
  }
}

class AstEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AstEngineError";
  }
}
