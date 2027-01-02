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

type TopLevelBinding = { id: number; statement: SgNode; value: SgNode | null | undefined; isConst: boolean };
type ResolvedBindingNode = { node: SgNode; trail: readonly SgNode[] };
type ExportedMetaEntry = {
  exportStatement: SgNode;
  resolvedObjects: readonly ResolvedBindingNode[];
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

/** Admission-only removal guard. Inspects the full regular workflow file without executing it. */
export function assertWorkflowOutputDirRemoved(file: string): void {
  const descriptor = openRegularFile(file);
  let source: string;
  try {
    source = readBytesFromDescriptor(descriptor, 0).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
  const root = parse(Lang.JavaScript, source).root();
  const bindings = topLevelBindings(root, true);
  for (const entry of exportedMetaEntries(root, bindings, true)) {
    if (entry.resolvedObjects.some((resolved) => objectDeclaresOutputDir(resolved.node, bindings))) {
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
    const exceedsPrefix = initial.length > limit;
    const prefixBytes = exceedsPrefix ? initial.subarray(0, limit) : initial;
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
          e.resolvedObjects.every((r) => r.node.text().endsWith("}") && beforeEnd(r.node) && r.trail.every(beforeEnd)),
      );
    const last = prefix.root
      .children()
      .filter((child) => child.kind() !== "comment")
      .at(-1);
    const truncatedTail =
      hasTrailingIncompleteUtf8(prefixBytes) ||
      prefix.entries.length > 0 ||
      nodeHasError(prefix.root) ||
      (last !== undefined && (last.range().end.index === prefixSource.length || !last.text().endsWith(";")));
    if (!exceedsPrefix || completeInPrefix || !truncatedTail) return extractWorkflowMetaFromEntries(prefix.entries);

    const remain = WORKFLOW_METADATA_EXTENDED_SCAN_BYTES - initial.length;
    const extra = remain > 0 ? readBytesFromDescriptor(descriptor, initial.length, remain) : Buffer.alloc(0);
    const extendedSource = (extra.length > 0 ? Buffer.concat([initial, extra]) : initial).toString("utf8");
    const extended = parseStaticMetaEntries(extendedSource);
    if (extended === undefined) return { description: undefined, profile: "unclassified", phases: [] };
    const byteAt = (index: number): number => Buffer.byteLength(extendedSource.slice(0, index), "utf8");
    return extractWorkflowMetaFromEntries(
      extended.entries.filter(
        (e) =>
          byteAt(e.exportStatement.range().start.index) < limit ||
          e.resolvedObjects.some((r) =>
            r.trail.some((s) => byteAt(s.range().start.index) < limit && byteAt(s.range().end.index) >= limit),
          ),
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
    for (const { node: value } of entry.resolvedObjects) {
      const pairs = value.children().filter((child) => child.kind() === "pair");
      const pairValue = (key: string) => pairs.find((p) => staticObjectKey(p.field("key")) === key)?.field("value");
      if (description === undefined) {
        const literal = staticStringValue(pairValue("description"));
        if (literal !== undefined && literal.trim() !== "") {
          description = compactCatalogText(literal.replace(/\s+/gu, " ").trim());
        }
      }
      const declared = staticStringValue(pairValue("profile"));
      if (declared !== undefined && ["standard", "dataflow-v1", "legacy", "integration"].includes(declared)) {
        profile = declared as WorkflowAuthoringProfile;
      }
      if (phases.length === 0) phases = staticMetaPhases(pairValue("phases"));
    }
  }
  return { description, profile, phases };
}

function isVariableDeclaration(node: SgNode): boolean {
  return node.kind() === "lexical_declaration" || node.kind() === "variable_declaration";
}

function topLevelBindings(root: SgNode, allowMutableBindings: boolean): Map<string, TopLevelBinding[]> {
  const bindings = new Map<string, TopLevelBinding[]>();
  const record = (name: string, binding: TopLevelBinding): void => {
    const list = bindings.get(name) ?? [];
    list.push(binding);
    bindings.set(name, list);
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
        const nameNode = declarator.kind() === "variable_declarator" ? declarator.field("name") : null;
        const name = nameNode?.kind() === "identifier" ? staticObjectKey(nameNode) : undefined;
        if (name !== undefined)
          record(name, { id: declarator.id(), statement, value: declarator.field("value"), isConst });
      }
    }
  }

  if (allowMutableBindings) {
    for (const statement of root.children()) {
      if (statement.kind() !== "expression_statement") continue;
      const expr = unwrapParentheses(statement.children().find((c) => c.kind() !== "comment"));
      const kind = expr?.kind();
      const op = expr?.field("operator")?.text() ?? "";
      if (
        kind !== "assignment_expression" &&
        !(kind === "augmented_assignment_expression" && ["??=", "||=", "&&="].includes(op))
      ) {
        continue;
      }
      const left = unwrapParentheses(expr!.field("left") ?? undefined);
      const name = left?.kind() === "identifier" ? staticObjectKey(left) : undefined;
      if (name !== undefined && bindings.has(name)) {
        record(name, { id: expr!.id(), statement, value: expr!.field("right"), isConst: false });
      }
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
      resolvedObjects: resolved.nodes.filter((item) => item.node.kind() === "object"),
      incomplete: extraIncomplete || resolved.unresolvedIdentifier,
    });
  };
  for (const statement of root.children()) {
    if (statement.kind() !== "export_statement" || statement.children().some((c) => c.kind() === "from")) continue;
    for (const declaration of statement.children().filter(isVariableDeclaration)) {
      if (!allowMutableBindings && !declaration.children().some((c) => c.kind() === "const")) continue;
      for (const declarator of declaration.children()) {
        const nameNode = declarator.kind() === "variable_declarator" ? declarator.field("name") : null;
        if (nameNode?.kind() !== "identifier" || staticObjectKey(nameNode) !== "meta") continue;
        const valueNode = unwrapParentheses(declarator.field("value") ?? undefined);
        const incompleteValue =
          valueNode === undefined ||
          (valueNode.kind() === "object" && (nodeHasError(valueNode) || !valueNode.text().endsWith("}")));
        push(statement, valueNode, incompleteValue);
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
  seen = new Set<number>(),
  trail: readonly SgNode[] = [],
): { nodes: ResolvedBindingNode[]; unresolvedIdentifier: boolean } {
  const node = unwrapParentheses(input ?? undefined);
  if (node === undefined || seen.has(node.id())) return { nodes: [], unresolvedIdentifier: false };
  if (node.kind() !== "identifier") return { nodes: [{ node, trail }], unresolvedIdentifier: false };
  const name = staticObjectKey(node);
  const candidates = name === undefined ? [] : bindings.get(name);
  if (candidates === undefined) return { nodes: [], unresolvedIdentifier: true };

  const nextSeen = new Set(seen).add(node.id());
  const nodes: ResolvedBindingNode[] = [];
  let unresolvedIdentifier = false;
  for (const b of candidates) {
    if ((!allowMutableBindings && !b.isConst) || nextSeen.has(b.id)) continue;
    if (b.value == null || nodeHasError(b.statement)) unresolvedIdentifier = true;
    const child = resolveTopLevelNodes(b.value, bindings, allowMutableBindings, new Set(nextSeen).add(b.id), [
      ...trail,
      b.statement,
    ]);
    nodes.push(...child.nodes);
    unresolvedIdentifier ||= child.unresolvedIdentifier;
  }
  return { nodes, unresolvedIdentifier };
}

function objectDeclaresOutputDir(
  node: SgNode,
  bindings: ReadonlyMap<string, readonly TopLevelBinding[]>,
  seen = new Set<number>(),
): boolean {
  if (seen.has(node.id())) return false;
  seen.add(node.id());
  return node.children().some((child) => {
    const kind = child.kind();
    if (kind === "spread_element") {
      const target = child.children().find((e) => e.kind() !== "..." && e.kind() !== "comment");
      return resolveTopLevelNodes(target, bindings, true).nodes.some(
        (r) => r.node.kind() === "object" && objectDeclaresOutputDir(r.node, bindings, seen),
      );
    }
    if (kind === "shorthand_property_identifier") return staticObjectKey(child) === "outputDir";
    if (kind !== "pair" && kind !== "method_definition") return false;
    const key = child.field("key") ?? child.field("name");
    if (staticObjectKey(key) === "outputDir") return true;
    if (key?.kind() !== "computed_property_name") return false;
    const expr = key.children().find((e) => e.kind() !== "[" && e.kind() !== "]" && e.kind() !== "comment");
    return resolveTopLevelNodes(expr, bindings, true).nodes.some((n) => staticStringValue(n.node) === "outputDir");
  });
}

function nodeHasError(node: SgNode): boolean {
  return node.kind() === "ERROR" || node.find({ rule: { kind: "ERROR" } }) !== null;
}

function hasTrailingIncompleteUtf8(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  let continuations = 0;
  let index = bytes.length - 1;
  while (index >= 0 && continuations < 3 && (bytes[index]! & 0xc0) === 0x80) {
    continuations += 1;
    index -= 1;
  }
  if (index < 0) return true;
  const lead = bytes[index]!;
  const expected =
    lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return continuations + 1 < expected;
}

function openRegularFile(file: string): number {
  const descriptor = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error("Workflow source path is not a regular file");
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function readBytesFromDescriptor(descriptor: number, startOffset: number, maxBytes?: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (maxBytes === undefined || total < maxBytes) {
    const size =
      maxBytes === undefined ? WORKFLOW_METADATA_SCAN_BYTES : Math.min(WORKFLOW_METADATA_SCAN_BYTES, maxBytes - total);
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
