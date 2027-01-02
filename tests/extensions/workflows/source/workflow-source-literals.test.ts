/**
 * Three owners read a workflow source statically and decide different things
 * about it: `catalog/workflow-meta.ts` scans a bounded prefix tolerantly,
 * `runtime/scripts/script-identity.ts` assesses identity, and
 * `tool/workflow-source-shape.ts` validates the published standard grammar.
 * They disagree about failure on purpose, but they share one lexical layer in
 * `source/workflow-source-literals.ts` and must never disagree about what a
 * literal spells.
 *
 * Each case therefore asks all three owners the same lexical question about the
 * same bytes and pins their answers together.
 */
import { runInNewContext } from "node:vm";
import { Lang, parse } from "@ast-grep/napi";
import { describe, expect, it } from "vitest";
import { staticWorkflowMeta } from "../../../../extensions/workflows/catalog/workflow-meta.js";
import { assessWorkflowSourceIdentity } from "../../../../extensions/workflows/runtime/scripts/script-identity.js";
import {
  isWorkflowNativeMethod,
  staticStringValue,
} from "../../../../extensions/workflows/source/workflow-source-literals.js";
import { standardWorkflowSourceShapeDiagnostics } from "../../../../extensions/workflows/tool/workflow-source-shape.js";

/** A lone backslash, so the sources below carry escape sequences rather than what they denote. */
const BACKSLASH = String.fromCharCode(92);
const ESCAPED_SPACE = `${BACKSLASH}u0020`;
const ESCAPED_HYPHEN = `${BACKSLASH}u002d`;

/** A standard workflow whose declared phase title is also the title it calls. */
function phasedSource(metaLines: readonly string[], calledTitle: string): string {
  return [
    "export const meta = {",
    ...metaLines,
    "};",
    `export default function run({ phase }) { phase(${JSON.stringify(calledTitle)}); return { ok: true }; }`,
    "",
  ].join("\n");
}

describe("workflow source literals shared by every static reader", () => {
  it.each([
    ["template LF", "`  Read exact files.\nPreserve π 😀.  `", "  Read exact files.\nPreserve π 😀.  "],
    ["template CRLF", "`  Read exact files.\r\nPreserve π 😀.  `", "  Read exact files.\nPreserve π 😀.  "],
    ["escaped CRLF", '"  Read exact files.\\r\\nPreserve π 😀.  "', "  Read exact files.\r\nPreserve π 😀.  "],
    ["escaped punctuation", '`  π 😀 "quoted" \\\\path \\` \\${input}  `', '  π 😀 "quoted" \\path ` ${input}  '],
    ...["\n", "\r\n", "\r"].flatMap((newline) =>
      ['"', "`"].map((quote) => [
        `${quote} continuation ${JSON.stringify(newline)}`,
        `${quote}  Read exact files. ${BACKSLASH}${newline}  Preserve π 😀.  ${quote}`,
        "  Read exact files.   Preserve π 😀.  ",
      ]),
    ),
  ])(
    "preserves the cooked value of %s without treating source wrapping as prompt wrapping",
    (_name, literal, value) => {
      const source = phasedSource(
        [
          '  name: "sample", profile: "standard", identityCoverage: "self-contained-static",',
          `  description: ${literal}, phases: [{ title: ${literal} }],`,
        ],
        value!,
      );
      // Evaluate only this test-owned literal, never a workflow module, as the JavaScript-value oracle.
      expect(runInNewContext(literal!, {}, { timeout: 1_000 })).toBe(value);
      const literalNode = parse(Lang.JavaScript, `const text = ${literal};`)
        .root()
        .find({ rule: { kind: "variable_declarator" } })
        ?.field("value");
      expect(staticStringValue(literalNode)).toBe(value);
      // Catalog display has its own intentional whitespace policy; it is not a prompt-value reader.
      expect(staticWorkflowMeta(source).description).toBe(value!.replace(/\s+/gu, " ").trim());
      expect(staticWorkflowMeta(source).phases).toEqual([{ title: value!.trim() }]);
      expect(assessWorkflowSourceIdentity(source).identityCoverage).toBe("self-contained-static");
      expect(standardWorkflowSourceShapeDiagnostics(source)).toEqual([]);
    },
  );

  it("spells quoted keys and escape sequences the same way in all three readers", () => {
    // Every key is quoted and every value carries a unicode escape, so each
    // reader has to both unquote the key and decode the value to agree.
    const source = phasedSource(
      [
        `  "name": "sample",`,
        `  "profile": "standard",`,
        `  "identityCoverage": "self-contained${ESCAPED_HYPHEN}static",`,
        `  "description": "Line${ESCAPED_SPACE}one",`,
        `  "phases": [{ "title": "Scope${ESCAPED_SPACE}check" }]`,
      ],
      "Scope check",
    );

    expect(staticWorkflowMeta(source)).toEqual({
      description: "Line one",
      profile: "standard",
      phases: [{ title: "Scope check" }],
    });
    expect(assessWorkflowSourceIdentity(source).identityCoverage).toBe("self-contained-static");
    // The checker matched the escaped declaration against the plain call, so it
    // decoded ` ` to the same space the other two readers decoded.
    expect(standardWorkflowSourceShapeDiagnostics(source)).toEqual([]);
  });

  it("rejects an interpolated template literal as non-static in all three readers", () => {
    const source = phasedSource(
      [`  name: "sample",`, `  profile: "standard",`, "  phases: [{ title: `Scope ${suffix}` }]"],
      "Scope check",
    );
    const withBinding = `const suffix = "check";\n${source}`;

    // The title is knowable only by running the module, so no reader claims it.
    expect(staticWorkflowMeta(withBinding).phases).toEqual([]);
    expect(standardWorkflowSourceShapeDiagnostics(withBinding).map((diagnostic) => diagnostic.code)).toEqual([
      "WF_META_PROFILE",
    ]);
    expect(() =>
      assessWorkflowSourceIdentity(
        [
          `const kind = "static";`,
          "export const meta = { identityCoverage: `self-contained-${kind}` };",
          "export default () => true;",
          "",
        ].join("\n"),
      ),
    ).toThrow(/must be the literal/u);
  });

  it("treats a computed key as no key in all three readers", () => {
    const source = [
      `const phasesKey = "phases";`,
      phasedSource(
        [`  name: "sample",`, `  profile: "standard",`, `  [phasesKey]: [{ title: "Scope check" }]`],
        "Scope check",
      ),
    ].join("\n");

    expect(staticWorkflowMeta(source).phases).toEqual([]);
    expect(standardWorkflowSourceShapeDiagnostics(source).map((diagnostic) => diagnostic.code)).toEqual([
      "WF_META_PROFILE",
      "WF_POLICY",
    ]);
    // The computed key declares no coverage, so the unbound import stays
    // unacknowledged — the error names the missing declaration rather than an
    // invalid one.
    expect(() =>
      assessWorkflowSourceIdentity(
        [
          `const coverageKey = "identityCoverage";`,
          `export const meta = { [coverageKey]: "entry-only" };`,
          `import "./helper.mjs";`,
          "",
        ].join("\n"),
      ),
    ).toThrow(/outside self-contained-static identity/u);
  });

  it("reads no string from a value that is not a string literal", () => {
    const numericTitle = phasedSource(
      [
        `  name: "sample",`,
        `  profile: "standard",`,
        `  description: 42,`,
        `  phases: [{ title: "Scope check" }, { title: 42 }]`,
      ],
      "Scope check",
    );

    expect(staticWorkflowMeta(numericTitle).description).toBeUndefined();
    // All three read no string from `42`; what each then does with that is its
    // own policy and stays different on purpose. The tolerant scanner distrusts
    // a partly non-literal declaration and reports no phases at all...
    expect(staticWorkflowMeta(numericTitle).phases).toEqual([]);
    // ...while the checker keeps the literal sibling and simply has no title
    // from `42`, so nothing is reported as uncalled...
    expect(standardWorkflowSourceShapeDiagnostics(numericTitle)).toEqual([]);
    // ...while a real uncalled string title in the same position still is.
    const stringTitle = numericTitle.replace("{ title: 42 }", `{ title: "Review" }`);
    expect(standardWorkflowSourceShapeDiagnostics(stringTitle).map((diagnostic) => diagnostic.code)).toEqual([
      "WF_PHASE_UNUSED_DECLARATION",
    ]);
    expect(() =>
      assessWorkflowSourceIdentity(
        ["export const meta = { identityCoverage: 42 };", "export default () => true;", ""].join("\n"),
      ),
    ).toThrow(/must be the literal/u);
  });
});

describe("isWorkflowNativeMethod explicit allowlists", () => {
  it("accepts standard own Array.prototype and String.prototype methods for matching kinds", () => {
    for (const method of ["map", "filter", "flat", "push", "toSorted", "toLocaleString", "toString", "with"]) {
      expect(isWorkflowNativeMethod(method, "array"), `array:${method}`).toBe(true);
      expect(isWorkflowNativeMethod(method), `any:${method}`).toBe(true);
    }
    for (const method of ["trim", "charAt", "replace", "replaceAll", "split", "toString", "valueOf"]) {
      expect(isWorkflowNativeMethod(method, "string"), `string:${method}`).toBe(true);
      expect(isWorkflowNativeMethod(method), `any:${method}`).toBe(true);
    }
    expect(isWorkflowNativeMethod("flat", "string")).toBe(false);
    expect(isWorkflowNativeMethod("push", "string")).toBe(false);
    expect(isWorkflowNativeMethod("toLocaleString", "string")).toBe(false);
    expect(isWorkflowNativeMethod("trim", "array")).toBe(false);
    expect(isWorkflowNativeMethod("charAt", "array")).toBe(false);
    expect(isWorkflowNativeMethod("valueOf", "array")).toBe(false);
  });

  it("rejects Object.prototype keys and monkey-patched prototype methods", () => {
    const objectPrototypeKeys = [
      "constructor",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "__proto__",
    ];
    for (const key of objectPrototypeKeys) {
      expect(isWorkflowNativeMethod(key), `any:${key}`).toBe(false);
      expect(isWorkflowNativeMethod(key, "array"), `array:${key}`).toBe(false);
      expect(isWorkflowNativeMethod(key, "string"), `string:${key}`).toBe(false);
    }

    const arrayProto = Array.prototype as unknown as Record<string, unknown>;
    const stringProto = String.prototype as unknown as Record<string, unknown>;
    const objectProto = Object.prototype as unknown as Record<string, unknown>;
    arrayProto.__locusPatchedArrayMethod = () => {};
    stringProto.__locusPatchedStringMethod = () => {};
    objectProto.__locusPatchedObjectMethod = () => {};
    try {
      expect(isWorkflowNativeMethod("__locusPatchedArrayMethod")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedArrayMethod", "array")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedStringMethod")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedStringMethod", "string")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedObjectMethod")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedObjectMethod", "array")).toBe(false);
      expect(isWorkflowNativeMethod("__locusPatchedObjectMethod", "string")).toBe(false);
    } finally {
      delete arrayProto.__locusPatchedArrayMethod;
      delete stringProto.__locusPatchedStringMethod;
      delete objectProto.__locusPatchedObjectMethod;
    }
  });
});
