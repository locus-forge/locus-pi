/**
 * catalog/workflow-meta.ts — the bounded static metadata scanner.
 *
 * It owns everything that reads a workflow's declared `meta` without importing
 * or executing the module: the bounded prefix read, the tolerant literal parse,
 * and the description/profile/phases interpretation behind catalog rows,
 * generated public catalogs and repository source checks. Its only workflows
 * import is the shared lexical layer in `source/workflow-source-literals.ts`,
 * so a script that only needs a description does not pull in the catalog's
 * presentation, the run journal or the runtime.
 *
 * It is deliberately NOT the strict authoring grammar. What a standard
 * published workflow source may contain is decided by
 * `tool/workflow-source-shape.ts`; this module stays tolerant and answers with
 * "unclassified" and empty phases instead of failing.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { Lang, parse } from "@ast-grep/napi";
import type { SgNode } from "@ast-grep/napi";
import { staticObjectKey, staticStringValue, unwrapParentheses } from "../source/workflow-source-literals.js";

const WORKFLOW_METADATA_SCAN_BYTES = 64 * 1024;
const WORKFLOW_METADATA_EXTENDED_SCAN_BYTES = 512 * 1024;
const WORKFLOW_MAX_ADMISSION_SCAN_BYTES = 16 * 1024 * 1024;
const DESCRIPTION_MAX_CHARS = 96;
const OUTPUT_DIR_REMOVED_MESSAGE =
  "Workflow meta.outputDir was removed: assign exact file destinations in agent prompts; execution cwd and native workspace remain separate";

/** One statically declared stage from a workflow's exported `meta.phases`. */
export interface WorkflowMetaPhase {
  title: string;
  detail?: string;
}

/** Everything the bounded static scan accepts from one literal exported `meta`. */
export interface WorkflowStaticMeta {
  description: string;
  profile: WorkflowAuthoringProfile;
  /** Empty when nothing was declared, or when a declaration was not fully literal. */
  phases: WorkflowMetaPhase[];
}

export type WorkflowAuthoringProfile = "standard" | "dataflow-v1" | "legacy" | "integration" | "unclassified";

interface StaticWorkflowMetaFields {
  description: string | undefined;
  profile: WorkflowAuthoringProfile;
  phases: WorkflowMetaPhase[];
}

type TopLevelBinding = { statement: SgNode; value: SgNode | null | undefined; isConst: boolean };
type ExportedMetaEntry = {
  exportStatement: SgNode;
  resolvedObjects: readonly SgNode[];
  bindingStatements: readonly SgNode[];
  incomplete: boolean;
};

/**
 * Read a bounded 64 KiB prefix and accept metadata from a top-level exported
 * literal `meta` (`export const meta = { ... }` or `export { local as meta }`).
 * When a file exceeds 64 KiB and a `meta` declaration starts within the first
 * 64 KiB but straddles byte 65,536 (or splits UTF-8 across it), the same
 * regular-file descriptor extends up to 512 KiB to finish parsing cleanly.
 * No module is imported or executed: this function only ever holds source bytes.
 */
export function readWorkflowMeta(file: string): WorkflowStaticMeta {
  let meta: StaticWorkflowMetaFields;
  try {
    meta = readStaticWorkflowMetaFromFile(file);
  } catch {
    return { description: "description unavailable", profile: "unclassified", phases: [] };
  }
  return {
    description: meta.description ?? "no description",
    profile: meta.profile,
    phases: meta.phases,
  };
}

/** Description-only projection of {@link readWorkflowMeta}. */
export function readWorkflowMetaDescription(file: string): string {
  return readWorkflowMeta(file).description;
}

/** Admission-only removal guard. Inspects the full regular workflow file (up to a fail-closed cap) without executing it. */
export function assertWorkflowOutputDirRemoved(file: string): void {
  const maxBytes = WORKFLOW_MAX_ADMISSION_SCAN_BYTES;
  const descriptor = openRegularFile(file, maxBytes);
  let source: string;
  try {
    const bytes = readBytesFromDescriptor(descriptor, 0, maxBytes + 1);
    if (bytes.length > maxBytes) throw new Error(`Workflow source exceeds maximum ${maxBytes}-byte scan limit`);
    source = bytes.toString("utf8");
  } finally {
    closeSync(descriptor);
  }
  const root = parse(Lang.JavaScript, source).root();
  const bindings = topLevelBindings(root, true);
  for (const entry of exportedMetaEntries(root, bindings, true)) {
    if (entry.resolvedObjects.some((object) => objectDeclaresOutputDir(object, bindings))) {
      throw new Error(OUTPUT_DIR_REMOVED_MESSAGE);
    }
  }
}

/**
 * Parse one source string and project every accepted literal `meta` field.
 * Both direct `export const meta = { ... }` and `export { local as meta }`
 * top-level `const` bindings are accepted; non-literal values yield undefined
 * description and empty phases.
 */
export function staticWorkflowMeta(source: string): StaticWorkflowMetaFields {
  const parsed = parseStaticMetaEntries(source);
  return parsed === undefined
    ? { description: undefined, profile: "unclassified", phases: [] }
    : extractWorkflowMetaFromEntries(parsed.entries);
}

/** Declared phases from one bounded source prefix; empty when nothing literal was declared. */
export function staticWorkflowMetaPhases(source: string): WorkflowMetaPhase[] {
  return staticWorkflowMeta(source).phases;
}

/** One declared-or-observed phase group for a finished or in-flight run. */
export interface WorkflowPhaseGroup {
  title: string;
  detail?: string;
  /** The workflow's `meta.phases` named this stage before the run started. */
  declared: boolean;
  /** The run actually emitted a `phase()` line with this exact title. */
  reached: boolean;
}

/**
 * Match a static declaration against the titles a run actually emitted.
 * Declared order is kept; an observed title with no declaration is appended in
 * first-seen order as its own undeclared group. Nothing fails on a mismatch —
 * a `phase()` inside a branch may legitimately never run, and a drifted
 * declaration is evidence a reader should see, not a rule to enforce.
 */
export function matchWorkflowPhaseGroups(
  declared: readonly WorkflowMetaPhase[],
  observedTitles: readonly string[],
): WorkflowPhaseGroup[] {
  const observed = new Set(observedTitles);
  const declaredTitles = new Set(declared.map((phase) => phase.title));
  const groups: WorkflowPhaseGroup[] = declared.map((phase) => ({
    title: phase.title,
    ...(phase.detail !== undefined ? { detail: phase.detail } : {}),
    declared: true,
    reached: observed.has(phase.title),
  }));
  const appended = new Set<string>();
  for (const title of observedTitles) {
    if (declaredTitles.has(title) || appended.has(title)) continue;
    appended.add(title);
    groups.push({ title, declared: false, reached: true });
  }
  return groups;
}

/**
 * Accept `phases: [{ title: <static string>, detail?: <static string> }, ...]`
 * and nothing else. One non-literal entry discards the whole array: a partially
 * read pipeline would describe a shape the workflow does not have, with no
 * marker telling the reader so.
 */
function staticMetaPhases(node: SgNode | null | undefined): WorkflowMetaPhase[] {
  if (node == null || node.kind() !== "array") return [];
  const declared: WorkflowMetaPhase[] = [];
  for (const element of node.children()) {
    if (isStructuralLiteralNode(element)) continue;
    if (element.kind() !== "object") return [];
    // A spread, shorthand, or method member means the element is not fully
    // literal, so the declaration cannot be trusted as a whole.
    if (element.children().some((child) => !isStructuralLiteralNode(child) && child.kind() !== "pair")) return [];
    const pairs = element.children().filter((child) => child.kind() === "pair");
    const title = staticStringValue(
      pairs.find((pair) => staticObjectKey(pair.field("key")) === "title")?.field("value"),
    );
    if (title === undefined || title.trim() === "") return [];
    const detailPair = pairs.find((pair) => staticObjectKey(pair.field("key")) === "detail");
    if (detailPair !== undefined) {
      const detail = staticStringValue(detailPair.field("value"));
      if (detail === undefined) return [];
      const compacted = detail.replace(/\s+/gu, " ").trim();
      declared.push(
        compacted === "" ? { title: title.trim() } : { title: title.trim(), detail: compactCatalogText(compacted) },
      );
      continue;
    }
    declared.push({ title: title.trim() });
  }
  return declared;
}

/** Punctuation and comments carry no declaration; everything else must be literal. */
function isStructuralLiteralNode(node: SgNode): boolean {
  const kind = node.kind();
  return kind === "{" || kind === "}" || kind === "[" || kind === "]" || kind === "," || kind === "comment";
}

function readStaticWorkflowMetaFromFile(file: string): StaticWorkflowMetaFields {
  const descriptor = openRegularFile(file);
  try {
    const limit = WORKFLOW_METADATA_SCAN_BYTES;
    // Read one byte past 64 KiB so EOF vs truncation is decided on this exact fd.
    const initial = readBytesFromDescriptor(descriptor, 0, limit + 1);
    const prefixBytes = initial.length > limit ? initial.subarray(0, limit) : initial;
    const prefixSource = prefixBytes.toString("utf8");
    const prefix = parseStaticMetaEntries(prefixSource);
    if (prefix === undefined) return { description: undefined, profile: "unclassified", phases: [] };

    const beforeEnd = (node: SgNode): boolean => !nodeHasError(node) && node.range().end.index < prefixSource.length;
    const completeInPrefix =
      prefix.entries.length > 0 &&
      prefix.entries.every(
        (e) =>
          !e.incomplete &&
          beforeEnd(e.exportStatement) &&
          e.bindingStatements.every(beforeEnd) &&
          e.resolvedObjects.every((obj) => obj.text().endsWith("}") && beforeEnd(obj)),
      );
    const statements = prefix.root.children().filter((c) => c.kind() !== "comment");
    const last = statements[statements.length - 1];
    const truncatedTail =
      hasTrailingIncompleteUtf8(prefixBytes) ||
      prefix.entries.length > 0 ||
      nodeHasError(prefix.root) ||
      (last !== undefined && (last.range().end.index === prefixSource.length || !last.text().endsWith(";")));
    if (initial.length <= limit || completeInPrefix || !truncatedTail) {
      return extractWorkflowMetaFromEntries(prefix.entries);
    }

    const remaining = WORKFLOW_METADATA_EXTENDED_SCAN_BYTES - initial.length;
    const extra = readBytesFromDescriptor(descriptor, initial.length, remaining);
    const extendedSource = (extra.length > 0 ? Buffer.concat([initial, extra]) : initial).toString("utf8");
    const extended = parseStaticMetaEntries(extendedSource);
    if (extended === undefined) return { description: undefined, profile: "unclassified", phases: [] };
    const byteAt = (index: number): number => Buffer.byteLength(extendedSource.slice(0, index), "utf8");
    const straddles = (s: SgNode): boolean =>
      byteAt(s.range().start.index) < limit && byteAt(s.range().end.index) >= limit;
    return extractWorkflowMetaFromEntries(
      extended.entries.filter(
        (e) => byteAt(e.exportStatement.range().start.index) < limit || e.bindingStatements.some(straddles),
      ),
    );
  } finally {
    closeSync(descriptor);
  }
}

function parseStaticMetaEntries(source: string): { root: SgNode; entries: ExportedMetaEntry[] } | undefined {
  try {
    const root = parse(Lang.JavaScript, source).root();
    return { root, entries: exportedMetaEntries(root, topLevelBindings(root, false), false) };
  } catch {
    return undefined;
  }
}

function extractWorkflowMetaFromEntries(entries: readonly ExportedMetaEntry[]): StaticWorkflowMetaFields {
  let description: string | undefined;
  let profile: WorkflowAuthoringProfile = "unclassified";
  let phases: WorkflowMetaPhase[] = [];

  for (const entry of entries) {
    for (const value of entry.resolvedObjects) {
      const pairs = value.children().filter((child) => child.kind() === "pair");
      const pairValue = (key: string) => pairs.find((p) => staticObjectKey(p.field("key")) === key)?.field("value");
      if (description === undefined) {
        const literal = staticStringValue(pairValue("description"))?.replace(/\s+/gu, " ").trim();
        if (literal) description = compactCatalogText(literal);
      }
      const declared = staticStringValue(pairValue("profile"));
      if (declared !== undefined && ["standard", "dataflow-v1", "legacy", "integration"].includes(declared))
        profile = declared as WorkflowAuthoringProfile;
      if (phases.length === 0) phases = staticMetaPhases(pairValue("phases"));
    }
  }
  return { description, profile, phases };
}

function isVariableDeclaration(node: SgNode): boolean {
  return node.kind() === "lexical_declaration" || node.kind() === "variable_declaration";
}

function identifierName(node: SgNode | null | undefined): string | undefined {
  return node?.kind() === "identifier" ? staticObjectKey(node) : undefined;
}

function topLevelBindings(root: SgNode, allowMutableBindings: boolean): Map<string, TopLevelBinding[]> {
  const bindings = new Map<string, TopLevelBinding[]>();
  const record = (name: string, b: TopLevelBinding): void => {
    (bindings.get(name) ?? bindings.set(name, []).get(name)!).push(b);
  };

  for (const statement of root.children()) {
    const declarations = isVariableDeclaration(statement)
      ? [statement]
      : statement.kind() === "export_statement" && !statement.children().some((c) => c.kind() === "from")
        ? statement.children().filter(isVariableDeclaration)
        : [];
    for (const declaration of declarations) {
      const isConst = declaration.children().some((c) => c.kind() === "const");
      for (const declarator of declaration.children()) {
        const name = declarator.kind() === "variable_declarator" ? identifierName(declarator.field("name")) : undefined;
        if (name !== undefined) record(name, { statement, value: declarator.field("value"), isConst });
      }
    }
  }

  if (allowMutableBindings) {
    for (const statement of root.children()) {
      const expr =
        statement.kind() === "expression_statement"
          ? unwrapParentheses(statement.children().find((c) => c.kind() !== "comment"))
          : undefined;
      const isAssign =
        expr?.kind() === "assignment_expression" ||
        (expr?.kind() === "augmented_assignment_expression" &&
          ["??=", "||=", "&&="].includes(expr.field("operator")?.text() ?? ""));
      const name = isAssign ? identifierName(unwrapParentheses(expr!.field("left") ?? undefined)) : undefined;
      if (name !== undefined && bindings.has(name))
        record(name, { statement, value: expr!.field("right"), isConst: false });
    }
  }
  return bindings;
}

function exportedMetaEntries(
  root: SgNode,
  bindings: ReadonlyMap<string, readonly TopLevelBinding[]>,
  allowMutableBindings: boolean,
): ExportedMetaEntry[] {
  const entries: ExportedMetaEntry[] = [];
  const push = (exportStatement: SgNode, target: SgNode | undefined, extraIncomplete = false): void => {
    const resolved = resolveTopLevelNodes(target, bindings, allowMutableBindings);
    entries.push({
      exportStatement,
      resolvedObjects: resolved.nodes.filter((node) => node.kind() === "object"),
      bindingStatements: resolved.bindingStatements,
      incomplete: extraIncomplete || resolved.unresolvedIdentifier,
    });
  };
  for (const statement of root.children()) {
    if (statement.kind() !== "export_statement" || statement.children().some((c) => c.kind() === "from")) continue;
    for (const declaration of statement.children().filter(isVariableDeclaration)) {
      if (!allowMutableBindings && !declaration.children().some((c) => c.kind() === "const")) continue;
      for (const declarator of declaration.children()) {
        const nameNode = declarator.kind() === "variable_declarator" ? declarator.field("name") : null;
        if (identifierName(nameNode) !== "meta") continue;
        const valueNode = unwrapParentheses(declarator.field("value") ?? undefined);
        const incompleteValue =
          valueNode === undefined ||
          (valueNode.kind() === "object" && (nodeHasError(valueNode) || !valueNode.text().endsWith("}")));
        push(statement, allowMutableBindings ? (nameNode ?? undefined) : valueNode, incompleteValue);
      }
    }
    const clause = statement.children().find((c) => c.kind() === "export_clause");
    for (const specifier of clause?.children() ?? []) {
      const local = specifier.kind() === "export_specifier" ? specifier.field("name") : null;
      if (local != null && staticObjectKey(specifier.field("alias") ?? local) === "meta") push(statement, local);
    }
  }
  return entries;
}

function resolveTopLevelNodes(
  input: SgNode | null | undefined,
  bindings: ReadonlyMap<string, readonly TopLevelBinding[]>,
  allowMutableBindings: boolean,
): { nodes: SgNode[]; bindingStatements: SgNode[]; unresolvedIdentifier: boolean } {
  const nodes = new Map<number, SgNode>();
  const bindingStatements: SgNode[] = [];
  const visitedNames = new Set<string>();
  const stack: Array<SgNode | null | undefined> = [input];
  let unresolvedIdentifier = false;

  while (stack.length > 0) {
    const node = unwrapParentheses(stack.pop() ?? undefined);
    if (node === undefined) continue;
    if (node.kind() !== "identifier") {
      if (!nodes.has(node.id())) nodes.set(node.id(), node);
      continue;
    }
    const name = staticObjectKey(node);
    if (name === undefined || visitedNames.has(name)) continue;
    visitedNames.add(name);
    const candidates = bindings.get(name);
    if (candidates === undefined) unresolvedIdentifier = true;
    else {
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        const b = candidates[i]!;
        if (!allowMutableBindings && !b.isConst) continue;
        bindingStatements.push(b.statement);
        if (b.value == null || nodeHasError(b.statement)) unresolvedIdentifier = true;
        stack.push(b.value);
      }
    }
  }
  return { nodes: [...nodes.values()], bindingStatements, unresolvedIdentifier };
}

function objectDeclaresOutputDir(
  rootObject: SgNode,
  bindings: ReadonlyMap<string, readonly TopLevelBinding[]>,
): boolean {
  const seen = new Set<number>();
  const stack: SgNode[] = [rootObject];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node.id())) continue;
    seen.add(node.id());
    for (const child of node.children()) {
      const kind = child.kind();
      if (kind === "spread_element") {
        const target = child.children().find((e) => e.kind() !== "..." && e.kind() !== "comment");
        for (const n of resolveTopLevelNodes(target, bindings, true).nodes) if (n.kind() === "object") stack.push(n);
        continue;
      }
      if (kind === "shorthand_property_identifier" && staticObjectKey(child) === "outputDir") return true;
      if (kind !== "pair" && kind !== "method_definition") continue;
      const key = child.field("key") ?? child.field("name");
      if (staticObjectKey(key) === "outputDir") return true;
      if (key?.kind() !== "computed_property_name") continue;
      const expr = key.children().find((e) => e.kind() !== "[" && e.kind() !== "]" && e.kind() !== "comment");
      if (resolveTopLevelNodes(expr, bindings, true).nodes.some((n) => staticStringValue(n) === "outputDir"))
        return true;
    }
  }
  return false;
}

function nodeHasError(node: SgNode): boolean {
  return node.kind() === "ERROR" || node.find({ rule: { kind: "ERROR" } }) !== null;
}

function hasTrailingIncompleteUtf8(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  for (let c = 0, i = bytes.length - 1; ; c += 1, i -= 1) {
    if (i < 0) return true;
    const b = bytes[i]!;
    if (c === 3 || (b & 0xc0) !== 0x80)
      return c + 1 < (b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1);
  }
}

function openRegularFile(file: string, maxFileBytes?: number): number {
  const descriptor = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("Workflow source path is not a regular file");
    if (maxFileBytes !== undefined && stat.size > maxFileBytes)
      throw new Error(`Workflow source exceeds maximum ${maxFileBytes}-byte scan limit`);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function readBytesFromDescriptor(descriptor: number, startOffset: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const size = Math.min(WORKFLOW_METADATA_SCAN_BYTES, maxBytes - total);
    const chunk = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, chunk, 0, size, startOffset + total);
    if (bytesRead === 0) break;
    chunks.push(bytesRead === size ? chunk : chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function compactCatalogText(value: string): string {
  if (value.length <= DESCRIPTION_MAX_CHARS) return value;
  const candidate = value.slice(0, DESCRIPTION_MAX_CHARS - 1);
  const boundary = candidate.lastIndexOf(" ");
  return `${(boundary > DESCRIPTION_MAX_CHARS / 2 ? candidate.slice(0, boundary) : candidate).trimEnd()}…`;
}

/** Readable interpretation of the same tolerant catalog profile enum. */
export function workflowAuthoringProfileExplanation(profile: WorkflowAuthoringProfile): string {
  if (profile === "dataflow-v1") return "dataflow-v1 (checked data computations and visible owned DSL edges)";
  if (profile === "standard") return "standard (compact public source shape; not a runtime mode)";
  if (profile === "integration") return "integration (integration-test source shape; not a runtime mode)";
  if (profile === "legacy") return "legacy (compatibility source shape; not a runtime mode)";
  return "unclassified (no recognized source-shape contract)";
}
