import { makeStrictJsonSchema, resolveJsonSchemaStrictSampling } from "@earendil-works/pi-ai/api/constrained-sampling";
import { describe, expect, it } from "vitest";
import {
  type WorkflowAgentAnyOptions,
  type WorkflowAgentStructuredOptions,
} from "../../../../../extensions/workflows/runtime/agent/contract.js";
import { createWorkflowAgentOutput } from "../../../../../extensions/workflows/runtime/agent/output.js";
import { createWorkflowStructuredCall } from "../../../../../extensions/workflows/runtime/structured-results/return.js";
import {
  canonicalWorkflowJSON,
  compileWorkflowSchema,
  immutableJSON,
  normalizeWorkflowStructuredContract,
} from "../../../../../extensions/workflows/runtime/structured-results/schema.js";
import { createWorkflowRuntime } from "../../../../../extensions/workflows/runtime/workflow-runtime.js";
import { rawTurn, structuredSdk } from "../../../../fixtures/agent-runtime/structured-sdk.js";

describe("locus-json-subset-v1 conformance on installed TypeBox", () => {
  it.each([
    [{ type: "null" }, null, true],
    [{ type: "boolean" }, "true", false],
    [{ type: "boolean" }, false, true],
    [{ type: "string" }, "", true],
    [{ type: "number" }, 1.5, true],
    [{ type: "integer" }, 1.5, false],
    [{ type: "integer" }, 2, true],
    [{ type: "number", minimum: 1, maximum: 2 }, 0.9, false],
    [{ type: "number", minimum: 1, maximum: 2 }, 2, true],
    [{ type: "string", minLength: 1, maxLength: 1 }, "e\u0301", true],
    [{ type: "string", minLength: 1, maxLength: 1 }, "👨‍👩‍👧‍👦", true],
    [{ type: "string", minLength: 1, maxLength: 1 }, "🇫🇷", true],
    [{ type: "string", minLength: 2 }, "e\u0301", false],
    [{ type: "object", properties: { id: { type: "string" } } }, {}, true],
    [{ type: "object", properties: { id: { type: "string" } }, required: ["id"] }, {}, false],
    [{ type: "object", additionalProperties: false }, { id: "extra" }, false],
    [{ type: "object", additionalProperties: true }, { id: "extra" }, true],
    [{ type: "object" }, { id: "extra" }, true],
    [{ type: "object" }, [], false],
    [{ type: "object" }, null, false],
    [{ type: "array" }, [null, true, { id: "extra" }], true],
    [{ type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 }, [], false],
    [{ type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 }, ["a", "b"], true],
    [{ type: "array", items: { type: "string" } }, [1], false],
    [
      {
        type: "null",
        enum: [null],
        title: "Null",
        description: "Only null",
        $schema: "https://json-schema.org/draft/2020-12/schema",
      },
      null,
      true,
    ],
    [{ type: "string", enum: ["a", "b"] }, "c", false],
  ])("checks %j against %j without normalization", async (schema, data, valid) => {
    const original = JSON.stringify(data);
    const validator = await compileWorkflowSchema(normalizeWorkflowStructuredContract(schema));
    expect(validator.errors(immutableJSON(data)).length === 0).toBe(valid);
    expect(JSON.stringify(data)).toBe(original);
  });
  it("detaches the schema before Compile and keeps its declared optional/unknown-key behavior", async () => {
    const input = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false };
    const contract = normalizeWorkflowStructuredContract(input);
    input.additionalProperties = true;
    input.properties.id.type = "number";
    const check = await compileWorkflowSchema(contract);
    expect(check.errors({ id: "x" })).toEqual([]);
    expect(check.errors({ other: true }).length).toBeGreaterThan(0);
  });
  it("preserves own __proto__ keys while canonicalizing object order and negative zero", () => {
    const data = JSON.parse('{"__proto__":{"x":1},"z":-0,"a":1}');
    const frozen = immutableJSON(data) as Record<string, unknown>;
    expect(Object.hasOwn(frozen, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(frozen)).toBe(Object.prototype);
    expect(canonicalWorkflowJSON(frozen)).toBe('{"__proto__":{"x":1},"a":1,"z":0}');
  });
  it("sorts integer-looking keys lexically in canonical bytes", () => {
    expect(canonicalWorkflowJSON({ "2": "two", "10": "ten" })).toBe('{"10":"ten","2":"two"}');
  });
  it("rejects a sparse array even when a side property disguises its length", () => {
    const data: unknown[] = [];
    data.length = 1;
    Object.assign(data, { extra: null });
    expect(() => immutableJSON(data)).toThrow();
  });
  it.each([Infinity, NaN, JSON.parse("1e400"), undefined, [undefined]])(
    "rejects non-JSON %j before canonical serialization",
    (data) => {
      expect(() => canonicalWorkflowJSON(data)).toThrow();
    },
  );
});

function declaration(options: unknown) {
  let calls = 0;
  const output = createWorkflowAgentOutput({
    runId: "structured-declaration",
    now: () => "2026-10-06T00:00:00.000Z",
    emit: () => {},
    currentPhase: () => undefined,
    branchContext: () => undefined,
    activeGroupFields: () => ({}),
    runAgentAttempt: async () => {
      calls++;
      throw new Error("child must not start");
    },
  });
  const runtime = createWorkflowRuntime({
    runId: "structured-declaration",
    agentRunner: async () => {
      calls++;
      throw new Error("child must not start");
    },
  });
  return {
    dispatch: () => output.dispatchWorkflowAgentShape(options as WorkflowAgentAnyOptions),
    run: () => runtime.dsl.agent("Return data", options as WorkflowAgentStructuredOptions),
    calls: () => calls,
    journal: runtime.getJournal,
  };
}

describe("structured runtime declaration before child admission", () => {
  it.each(["null", "boolean", "string", "number", "integer", "array", "object"])(
    "selects the opt-in path for a %s root without starting a child",
    (type) => {
      const test = declaration({ schema: { type, ...(type === "array" ? { items: { type: "null" } } : {}) } });
      expect(test.dispatch()).toBe("structured");
      expect(test.calls()).toBe(0);
    },
  );
  it.each([{ validate: () => [] }, { repair: { maxAttempts: 2 } }])("refuses removed options %j", async (options) => {
    const test = declaration(options);
    await expect(test.run()).rejects.toThrow(/was removed/);
    expect(test.journal()).toEqual([]);
    expect(test.calls()).toBe(0);
  });
  it.each([
    { schema: { type: ["string", "null"] } },
    { schema: { type: "string", pattern: "a" } },
    { schema: { type: "number", minLength: 1 } },
    { schema: { type: "object", required: ["missing"] } },
    { schema: { type: "object", properties: null } },
    { schema: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 1 } },
  ])("names unsupported schema before spending a child: %j", async (options) => {
    const test = declaration(options);
    await expect(test.run()).rejects.toThrow(/unsupported-schema/);
    expect(test.journal()).toEqual([]);
    expect(test.calls()).toBe(0);
  });
  it.each([
    { choice: ["a", "b"] },
    { choiceFallback: "a" },
    { result: "report" },
    { repair: { maxAttempts: 0 } },
    { repair: { maxAttempts: 1.5 } },
    { repair: { maxAttempts: 2, alias: true } },
    { validate: "model reported valid" },
  ])("refuses incompatible or malformed declarations %j", async (options) => {
    const test = declaration({ schema: { type: "null" }, ...options });
    await expect(test.run()).rejects.toThrow();
    expect(test.journal()).toEqual([]);
    expect(test.calls()).toBe(0);
  });
});

it.each(["validate", "repair", "outputTransport"])(
  "refuses declared removed %s even when undefined",
  async (option) => {
    for (const extra of [{}, { schema: { type: "null" } }, { result: "report" }, { choice: ["a", "b"] }]) {
      const test = declaration({ ...extra, [option]: undefined });
      await expect(test.run()).rejects.toThrow(`agent ${option} was removed`);
      expect(test.calls()).toBe(0);
      expect(test.journal()).toEqual([]);
    }
  },
);

const toolFor = (schema: unknown) =>
  createWorkflowStructuredCall(normalizeWorkflowStructuredContract(schema)).controller().tool!;

describe("standard Pi constrained sampling with the caller's actual schema", () => {
  it.each([
    [{ type: "null" }, null],
    [{ type: "boolean" }, true],
    [{ type: "string", enum: ["known"] }, "known"],
    [{ type: "number", minimum: 0, maximum: 2 }, 1],
    [{ type: "integer", enum: [9007199254740992] }, 9007199254740992],
    [{ type: "array", items: { type: "boolean" }, minItems: 1 }, [true]],
    [
      { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      { id: "known" },
    ],
  ])("sends exact schema %j with prefer and preserves canonical roots", async (schema, value) => {
    const result = await structuredSdk({ schema: schema as any }, [rawTurn([JSON.stringify({ value })])]);
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(value);
    const wire = (result.payloads[0] as any).input
      .find((item: any) => item.type === "additional_tools")
      .tools.find((tool: any) => tool.name === "workflow_return");
    expect(wire.parameters).toEqual({
      type: "object",
      properties: { value: schema },
      required: ["value"],
      additionalProperties: false,
    });
    expect(wire.strict).toBe(true);
    expect((result.payloads[0] as any).text?.format).toBeUndefined();
    expect(wire.description).not.toContain(JSON.stringify(schema));
    if (typeof value === "object" && value !== null) expect(Object.isFrozen(result.value)).toBe(true);
  });

  it.each([
    [{ type: "object", properties: { id: { type: "string" } }, additionalProperties: false }, {}],
    [{ type: "object", properties: { id: { type: "string" } } }, { extra: true }],
    [{ type: "object", additionalProperties: true }, { extra: true }],
    [{ type: "array" }, [null, { extra: true }]],
    [{ type: "array", items: { type: "object" } }, [{ extra: true }]],
    [{ type: "string", minLength: 1, maxLength: 1 }, "👨‍👩‍👧‍👦"],
    [{ type: "string", minLength: 1, maxLength: 1 }, "e\u0301"],
  ])("keeps non-projectable schema %j on the same validated tool path", async (schema, value) => {
    const tool = toolFor(schema);
    expect(tool.constrainedSampling).toBeUndefined();
    expect(tool.parameters.properties).toEqual({ value: schema });
    const result = await structuredSdk({ schema: schema as any }, [rawTurn([JSON.stringify({ value })])]);
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(value);
    const wire = (result.payloads[0] as any).input
      .find((item: any) => item.type === "additional_tools")
      .tools.find((tool: any) => tool.name === "workflow_return");
    expect(wire.parameters).toEqual(tool.parameters);
    expect(wire.strict).not.toBe(true);
    expect(result.counters).toMatchObject({ sessions: 1, generations: 1, tools: 1 });
  });

  it("guards the actual Pi conversion's optional-property/null and unknown-key changes", () => {
    const tool = toolFor({ type: "object", properties: { id: { type: "string" } } });
    const projected = makeStrictJsonSchema(tool.parameters as any) as any;
    expect(projected.properties.value).toMatchObject({ required: ["id"], additionalProperties: false });
    expect(projected.properties.value.properties.id).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(tool.parameters.properties).toEqual({ value: { type: "object", properties: { id: { type: "string" } } } });
    expect(tool.constrainedSampling).toBeUndefined();
  });

  it("leaves provider/model capability and unsupported-keyword fallback to Pi", () => {
    const tool = toolFor({ type: "string" }) as any;
    expect(tool.constrainedSampling).toEqual({ type: "json_schema", strict: "prefer" });
    expect(resolveJsonSchemaStrictSampling(tool, true)).toBe(true);
    expect(resolveJsonSchemaStrictSampling(tool, false)).toBeUndefined();
    expect(resolveJsonSchemaStrictSampling(tool, true, (key) => key === "type")).toBeUndefined();
  });

  it("advertises the caller schema on correction while keeping prior evidence in the same session", async () => {
    const schema = { type: "string", enum: ["known"] };
    const result = await structuredSdk({ schema }, [rawTurn(['{"value":"invented"}']), rawTurn(['{"value":"known"}'])]);
    expect(result.error).toBeUndefined();
    expect(result.counters).toMatchObject({ sessions: 1, generations: 2, effects: 0, tools: 1 });
    const correction = result.payloads[1] as any;
    // Pi keeps initial declarations in the cached prefix and announces removals in place.
    const declared = correction.input.find((item: any) => item.type === "additional_tools").tools;
    expect(declared.map((tool: any) => tool.name)).toEqual(["workflow_return", "fixture_work"]);
    expect(declared[0].parameters.properties.value).toEqual(schema);
    expect(declared[0].strict).toBe(true);
    expect(correction.input).toContainEqual({
      role: "developer",
      content: "The following tools are no longer available. Do not call them:\n- fixture_work",
    });
    expect(JSON.stringify(correction.input)).toContain("invented");
    expect(result.acceptance?.structuredReceipt?.spent).toMatchObject({ outputAttempts: 2, toolCalls: 1 });
  });
});
