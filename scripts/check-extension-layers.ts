/**
 * Steady-state ownership checks for extensions/_shared and cross-feature imports.
 * Shared code cannot import features; shared imports follow LAYER_RANK, with operator
 * restricted to host/operator and forbidden to the other layers. The ledger covers
 * each shared file once, each global registry has one owner, and mutable state stays
 * with its declared owner. Feature-internal modules require their read facade.
 * Only declared facades may cross features. Pure value closures allow named bare imports only.
 * AST checks include static/dynamic literal imports, re-exports and type edges;
 * only purity follows value imports alone. Tests are outside the inspected tree.
 */

import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import {
  type SharedLayer,
  type FeatureInternalEntry,
  ALLOWED_CROSS_FEATURE_IMPORTS,
  LAYER_RANK,
  SHARED_LAYER_MEMBERS,
  FEATURE_INTERNAL_MODULES,
  PURE_MODULES,
  REGISTRIES,
  MUTABLE_MODULE_STATE,
} from "./lib/extension-layer-ledger.js";

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const SHARED_DIR = "extensions/_shared";
const EXTENSIONS_DIR = "extensions";
const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".mjs", ".js"]);

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  await checkExtensionLayers(process.cwd());
}

interface Classification {
  readonly layer: SharedLayer;
  readonly modulePath: string;
}

interface ImportEdge {
  readonly line: number;
  readonly specifier: string;
  readonly nonLiteral?: boolean;
  readonly typeOnly: boolean;
}

export async function checkExtensionLayers(root: string): Promise<void> {
  const failures: string[] = [];
  const ledger = buildLedger(failures);
  const imports = await inspectExtensions(root, failures);
  const sharedSources = [...imports.keys()].filter((file) => isInside(file, SHARED_DIR) && file.endsWith(".ts"));

  const byBasename = new Map<string, string>();
  for (const file of sharedSources) {
    const name = path.basename(file, ".ts");
    const previous = byBasename.get(name);
    if (previous) {
      failures.push(
        `ambiguous ledger key: ${previous} and ${file} share the basename "${name}"; ` +
          `the shared ledger is keyed by basename, so two modules may not share one.`,
      );
      continue;
    }
    byBasename.set(name, file);
  }

  // Rule 3: every shared file is declared, and every declaration resolves to one file.
  for (const [name, file] of byBasename) {
    if (ledger.has(name)) continue;
    failures.push(
      `rule 3 (complete ownership): ${file} has no shared-layer declaration. ` +
        `Add "${name}" to exactly one SHARED_LAYER_MEMBERS entry.`,
    );
  }
  for (const [name, classification] of ledger) {
    const expected = `${SHARED_DIR}/${classification.layer}/${classification.modulePath}.ts`;
    const actual = byBasename.get(name);
    if (actual === undefined) {
      failures.push(
        `rule 3 (complete ownership): shared:${classification.layer} declares "${name}" at ${expected}, but the file does not exist. Remove the stale entry or restore the owned module.`,
      );
    } else if (actual !== expected) {
      failures.push(
        `rule 3 (complete ownership): ${actual} is declared shared:${classification.layer}; its path must be ${expected}.`,
      );
    }
  }

  for (const file of sharedSources) {
    const name = path.basename(file, ".ts");
    const classification = ledger.get(name);
    for (const edge of imports.get(file)!) {
      if (!edge.specifier.startsWith(".")) continue;
      const resolved = resolveSpecifier(file, edge.specifier);
      const kindLabel = edge.typeOnly ? "type-only import" : "value import";

      if (!isInside(resolved, SHARED_DIR)) {
        failures.push(
          `rule 1 (no upward import): ${file}:${edge.line} ${kindLabel} of "${edge.specifier}" escapes ` +
            `${SHARED_DIR}/ and resolves to ${resolved}. Shared code may not import a feature directory.`,
        );
        continue;
      }
      if (!classification) continue; // Rule 3 already reports the source.

      const targetName = path.basename(resolved).replace(/\.(?:js|ts)$/, "");
      const target = ledger.get(targetName);
      if (!target) continue; // Rule 3 reports the target.
      if (layerImportAllowed(classification.layer, target.layer)) continue;
      failures.push(
        `rule 2 (layer order): ${file}:${edge.line} is shared:${classification.layer} and ${kindLabel}s ` +
          `"${edge.specifier}", which is shared:${target.layer}. ${describeAllowedTargets(classification.layer)} ` +
          `A type-only edge still encodes ownership.`,
      );
    }
  }

  failures.push(...checkFeatureBoundaries(imports));
  failures.push(...(await checkPureModules(root, imports)));

  if (failures.length > 0) {
    console.error(`Extension layer check failed with ${failures.length} violation(s):\n\n${failures.join("\n\n")}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Extension layers verified: ${sharedSources.length} shared source(s) across ${Object.keys(SHARED_LAYER_MEMBERS).length} declared layer(s), ` +
      `${REGISTRIES.length} process-global registries, ${MUTABLE_MODULE_STATE.length} mutable module bindings, ` +
      `${FEATURE_INTERNAL_MODULES.length} feature-internal module(s) behind a facade, ` +
      `${PURE_MODULES.length} pure module(s) with allowed value imports, ${ALLOWED_CROSS_FEATURE_IMPORTS.length} allowed cross-feature target(s).`,
  );
}

function buildLedger(failures: string[]): Map<string, Classification> {
  const ledger = new Map<string, Classification>();
  for (const [layer, members] of Object.entries(SHARED_LAYER_MEMBERS) as [SharedLayer, readonly string[]][]) {
    for (const modulePath of members) {
      const name = path.basename(modulePath);
      const previous = ledger.get(name);
      if (previous) {
        failures.push(
          `ledger conflict: "${name}" is declared in both shared:${previous.layer} and shared:${layer}. A module has exactly one owner.`,
        );
        continue;
      }
      ledger.set(name, { layer, modulePath });
    }
  }
  return ledger;
}

function layerImportAllowed(from: SharedLayer, to: SharedLayer): boolean {
  if (from === "operator") return to === "host" || to === "operator";
  if (to === "operator") return false;
  return LAYER_RANK[to] <= LAYER_RANK[from];
}

function describeAllowedTargets(from: SharedLayer): string {
  if (from === "operator") {
    return "The operator layer may import only the host layer and itself, by declared contract.";
  }
  const allowed = (Object.keys(LAYER_RANK) as SharedLayer[])
    .filter((layer) => layerImportAllowed(from, layer))
    .sort((a, b) => LAYER_RANK[a] - LAYER_RANK[b] || a.localeCompare(b));
  return `shared:${from} may import only: ${allowed.join(", ")}.`;
}

// ---------------------------------------------------------------------------
// Source analysis
// ---------------------------------------------------------------------------

function scriptKindFor(file: string): ts.ScriptKind {
  const extension = path.extname(file);
  if (extension === ".mjs" || extension === ".js") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function collectImportEdges(source: ts.SourceFile): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      edges.push({
        line: lineOf(source, node),
        specifier: node.moduleSpecifier.text,
        typeOnly: importDeclarationTypeOnly(node),
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      edges.push({
        line: lineOf(source, node),
        specifier: node.moduleSpecifier.text,
        typeOnly: exportDeclarationTypeOnly(node),
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      edges.push({ line: lineOf(source, node), specifier: node.argument.literal.text, typeOnly: true });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      edges.push({
        line: lineOf(source, node),
        specifier: node.moduleReference.expression.text,
        typeOnly: node.isTypeOnly,
      });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) {
        edges.push({ line: lineOf(source, node), specifier: argument.text, typeOnly: false });
      } else {
        edges.push({
          line: lineOf(source, node),
          specifier: node.expression.getText(source),
          typeOnly: false,
          nonLiteral: true,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return edges;
}

/**
 * Type-only per SPECIFIER, not per clause. `import { a, type B }` still loads
 * the module at runtime and is a value edge; `import { type A, type B }` does
 * not and is type-only. A bare `import "x"` and a default or namespace import
 * are always value edges.
 */
function importDeclarationTypeOnly(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name !== undefined) return false;
  const bindings = clause.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) return false;
  if (bindings.elements.length === 0) return false;
  return bindings.elements.every((element) => element.isTypeOnly);
}

/** The re-export mirror of `importDeclarationTypeOnly`. */
function exportDeclarationTypeOnly(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (clause === undefined || !ts.isNamedExports(clause)) return false;
  if (clause.elements.length === 0) return false;
  return clause.elements.every((element) => element.isTypeOnly);
}

interface MutableBinding {
  readonly name: string;
  readonly line: number;
  readonly reason: string;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isBindingElement(element) ? bindingNames(element.name) : []));
}

function collectMutableBindings(source: ts.SourceFile): MutableBinding[] {
  const bindings: MutableBinding[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of statement.declarationList.declarations) {
      if (isConst) {
        if (!declaration.initializer || !isMutableContainerInitializer(declaration.initializer, declaration.type))
          continue;
      }
      const reason = isConst ? "container still exposes mutation" : "rebindable let/var";
      for (const name of bindingNames(declaration.name)) {
        bindings.push({ name, line: lineOf(source, declaration), reason });
      }
    }
  }
  return bindings;
}

function isMutableContainerInitializer(node: ts.Expression, type: ts.TypeNode | undefined, frozen = false): boolean {
  // A satisfies clause checks assignability but does not change the inferred type.
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) type ??= node.type;
    node = node.expression;
  }
  while (type && ts.isParenthesizedTypeNode(type)) type = type.type;
  const wrapper =
    type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : undefined;
  // Freezing an object protects its properties, but leaves collection mutators callable.
  if (isObjectCall(node, "freeze") && node.arguments[0]) {
    return isMutableContainerInitializer(node.arguments[0], type, true);
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    switch (node.expression.text) {
      case "WeakMap":
      case "WeakSet":
        return true;
      case "Map":
        return wrapper !== "ReadonlyMap";
      case "Set":
        return wrapper !== "ReadonlySet";
    }
  }
  if (frozen) return false;
  if (isObjectCall(node, "create")) return true;
  if (wrapper === "Readonly" || wrapper === "const") return false;
  if (ts.isArrayLiteralExpression(node)) {
    return (
      wrapper !== "ReadonlyArray" &&
      !(type && ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
    );
  }
  if (!ts.isObjectLiteralExpression(node)) return false;
  return !(
    type &&
    ts.isTypeLiteralNode(type) &&
    type.members.length > 0 &&
    type.members.every(
      (member) =>
        (ts.isPropertySignature(member) || ts.isIndexSignatureDeclaration(member)) &&
        member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword),
    )
  );
}

function isObjectCall(node: ts.Expression, method: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Object" &&
    node.expression.name.text === method
  );
}

// ---------------------------------------------------------------------------
// Registries and mutable state
// ---------------------------------------------------------------------------

type ExtensionImports = Map<string, readonly ImportEdge[]>;

/** Parse each source once for import edges, registry symbols and top-level state. */
async function inspectExtensions(root: string, failures: string[]): Promise<ExtensionImports> {
  const imports: ExtensionImports = new Map();
  const missing = new Set(MUTABLE_MODULE_STATE);
  const files = (await listFiles(path.join(root, EXTENSIONS_DIR), root)).filter((file) =>
    SOURCE_EXTENSIONS.has(path.extname(file)),
  );
  const found = new Map<string, { file: string; line: number }[]>();

  for (const file of files) {
    const text = await readFile(path.join(root, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    imports.set(file, collectImportEdges(source));
    if (file.endsWith(".ts") || file.endsWith(".mts")) {
      for (const binding of collectMutableBindings(source)) {
        const owner = MUTABLE_MODULE_STATE.find((entry) => entry.file === file && entry.binding === binding.name);
        if (owner) missing.delete(owner);
        else
          failures.push(
            `rule 5 (mutable module state): ${file}:${binding.line} has undeclared mutable module-level binding "${binding.name}" (${binding.reason}). Make it immutable or declare its scope and owner in MUTABLE_MODULE_STATE.`,
          );
      }
    }
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Symbol" &&
        node.expression.name.text === "for" &&
        node.arguments.length === 1
      ) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteral(argument) && argument.text.startsWith("locus-pi.")) {
          found.set(argument.text, [...(found.get(argument.text) ?? []), { file, line: lineOf(source, node) }]);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(source, visit);
  }

  for (const entry of missing) {
    failures.push(
      `rule 5 (mutable module state): declared ${entry.scope} binding "${entry.binding}" was not found as mutable top-level state in ${entry.file}. ${entry.note} Update MUTABLE_MODULE_STATE.`,
    );
  }

  for (const [symbol, sites] of found) {
    const declared = REGISTRIES.find((entry) => entry.symbol === symbol);
    if (!declared) {
      failures.push(
        `rule 4 (registry ownership): undeclared process-global registry Symbol.for("${symbol}") at ` +
          `${sites.map((site) => `${site.file}:${site.line}`).join(", ")}. Declare exactly one owning module in REGISTRIES.`,
      );
      continue;
    }
    const strays = sites.filter((site) => site.file !== declared.owner);
    if (strays.length > 0) {
      failures.push(
        `rule 4 (registry ownership): Symbol.for("${symbol}") is owned by ${declared.owner} but is also named at ` +
          `${strays.map((site) => `${site.file}:${site.line}`).join(", ")}. Keep exactly one owner.`,
      );
    }
  }

  for (const entry of REGISTRIES) {
    const sites = found.get(entry.symbol) ?? [];
    if (sites.some((site) => site.file === entry.owner)) continue;
    failures.push(
      `rule 4 (registry ownership): declared registry Symbol.for("${entry.symbol}") was not found at its owner ${entry.owner}. Update the declaration in the same change that moves, renames, or removes the registry.`,
    );
  }

  return imports;
}

function featureDirectory(file: string): string | undefined {
  const [root, feature, child] = file.split("/");
  if (root !== EXTENSIONS_DIR || !feature || feature === "_shared" || (!child && path.posix.extname(feature) !== ""))
    return undefined;
  return `${root}/${feature}`;
}

function checkFeatureBoundaries(imports: ExtensionImports): string[] {
  const failures: string[] = [];
  const active: FeatureInternalEntry[] = [];

  for (const entry of ALLOWED_CROSS_FEATURE_IMPORTS) {
    if (!imports.has(entry.target)) {
      failures.push(
        `rule 8 (cross-feature boundary): declared target ${entry.target} does not exist. Update ALLOWED_CROSS_FEATURE_IMPORTS.`,
      );
    }
  }

  for (const entry of FEATURE_INTERNAL_MODULES) {
    if (!imports.has(entry.module)) {
      failures.push(
        `rule 6 (feature-internal facade): declared internal module ${entry.module} does not exist. Update FEATURE_INTERNAL_MODULES in the same change that moves, renames, or removes it.`,
      );
      continue;
    }
    if (!imports.has(entry.facade)) {
      failures.push(
        `rule 6 (feature-internal facade): ${entry.module} is internal to ${entry.owner}/ but its facade ${entry.facade} does not exist.`,
      );
      continue;
    }
    active.push(entry);
  }

  for (const [file, edges] of imports) {
    const from = featureDirectory(file);
    if (!from) continue;
    for (const edge of edges) {
      if (!edge.specifier.startsWith(".")) continue;
      const resolved = resolveSpecifier(file, edge.specifier);
      const to = featureDirectory(resolved);
      if (!to || from === to) continue;
      if (
        !ALLOWED_CROSS_FEATURE_IMPORTS.some(
          (entry) => entry.from === from && resolved.replace(/\.js$/, ".ts") === entry.target,
        )
      ) {
        failures.push(
          `rule 8 (cross-feature boundary): ${file}:${edge.line} imports "${edge.specifier}" across features. Only declared cross-feature facades are allowed.`,
        );
      }
      for (const entry of active) {
        if (!sameModule(resolved, entry.module) && !sameModule(`${resolved}/index`, entry.module)) continue;
        if (isInside(file, entry.owner) || file === entry.facade) continue;
        failures.push(
          `rule 6 (feature-internal facade): ${file}:${edge.line} ${edge.typeOnly ? "type-only import" : "value import"} ` +
            `of "${edge.specifier}" resolves to ${entry.module}, which is internal to ${entry.owner}/. ` +
            `Import ${entry.facade} instead — ${entry.reason}`,
        );
      }
    }
  }

  return failures;
}

/** Compare an import target with a source path, ignoring the ESM `.js`-for-`.ts` spelling. */
function sameModule(resolved: string, modulePath: string): boolean {
  return stripSourceExtension(resolved) === stripSourceExtension(modulePath);
}

function stripSourceExtension(value: string): string {
  return value.replace(/\.(?:mts|mjs|ts|js)$/, "");
}

/** Rule 7 follows only runtime edges. Type-only imports erase at compilation. */
async function checkPureModules(root: string, imports: ExtensionImports): Promise<string[]> {
  const failures: string[] = [];
  const readEdges = async (file: string): Promise<readonly ImportEdge[]> => {
    const cached = imports.get(file);
    if (cached) return cached;
    // A relative dependency may live outside the extensions tree.
    const text = await readFile(path.join(root, file), "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    const edges = collectImportEdges(source);
    imports.set(file, edges);
    return edges;
  };

  for (const entry of PURE_MODULES) {
    if (!imports.has(entry.module)) {
      failures.push(
        `rule 7 (pure modules): declared pure module ${entry.module} does not exist. Update PURE_MODULES in the same change that moves, renames, or removes it.`,
      );
      continue;
    }
    const chain = await findDisallowedImport(root, entry.module, entry.allowedBareImports, readEdges);
    if (chain === undefined) continue;
    failures.push(
      `rule 7 (pure modules): ${entry.module} reaches ${chain[chain.length - 1]} through value imports ` +
        `(${chain.join(" -> ")}). ${entry.reason} Use resolvable literal imports and only the bare dependencies declared for this root.`,
    );
  }

  return failures;
}

/** Breadth-first, so the reported chain is the shortest value path to the undeclared dependency. */
async function findDisallowedImport(
  root: string,
  entryModule: string,
  allowedBareImports: readonly string[],
  readEdges: (file: string) => Promise<readonly ImportEdge[]>,
): Promise<string[] | undefined> {
  const parents = new Map<string, string>();
  const visited = new Set<string>([entryModule]);
  const queue: string[] = [entryModule];

  while (queue.length > 0) {
    const file = queue.shift()!;
    const edges = await readEdges(file);
    for (const edge of edges) {
      if (edge.typeOnly) continue;
      if (edge.nonLiteral)
        return [...pathFromEntry(file, parents), `non-literal ${edge.specifier} at line ${edge.line}`];
      if (!edge.specifier.startsWith(".")) {
        if (allowedBareImports.includes(edge.specifier)) continue;
        return [...pathFromEntry(file, parents), edge.specifier];
      }
      const target = await resolveSourceFile(root, resolveSpecifier(file, edge.specifier));
      if (target === undefined) return [...pathFromEntry(file, parents), `unresolved ${edge.specifier}`];
      if (visited.has(target)) continue;
      visited.add(target);
      parents.set(target, file);
      queue.push(target);
    }
  }

  return undefined;
}

function pathFromEntry(file: string, parents: ReadonlyMap<string, string>): string[] {
  const chain = [file];
  let cursor = file;
  for (;;) {
    const parent = parents.get(cursor);
    if (parent === undefined) return chain;
    chain.unshift(parent);
    cursor = parent;
  }
}

/** Map one resolved ESM specifier onto the source file that actually holds it. */
async function resolveSourceFile(root: string, resolved: string): Promise<string | undefined> {
  const candidates = [
    resolved.replace(/\.mjs$/, ".mts").replace(/\.js$/, ".ts"),
    resolved,
    `${resolved}.ts`,
    `${resolved}/index.ts`,
  ];
  for (const candidate of candidates) if (await fileExists(path.join(root, candidate))) return candidate;
  return undefined;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function resolveSpecifier(fromFile: string, specifier: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(toPosix(fromFile)), specifier));
}

function isInside(candidate: string, directory: string): boolean {
  return candidate === directory || candidate.startsWith(`${directory}/`);
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

async function fileExists(absolutePath: string): Promise<boolean> {
  try {
    return (await stat(absolutePath)).isFile();
  } catch {
    return false;
  }
}

async function listFiles(absoluteDirectory: string, root: string): Promise<string[]> {
  const files: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(absoluteDirectory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const absolutePath = path.join(absoluteDirectory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(absolutePath, root)));
    else if (entry.isFile()) files.push(toPosix(path.relative(root, absolutePath)));
  }
  return files.sort();
}
