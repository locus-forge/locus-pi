/** Explicit input admission; no filesystem, host or execution policy. */
import {
  immutableJSON,
  normalizeWorkflowStructuredContract,
  compileWorkflowSchema,
  validateWorkflowProposal,
  type WORKFLOW_SCHEMA_DIALECT,
  type WorkflowJSONSchema,
} from "../structured-results/schema.js";

export type WorkflowInputValue =
  null | boolean | number | string | readonly WorkflowInputValue[] | { readonly [key: string]: WorkflowInputValue };
export interface WorkflowInputFields {
  input?: string;
  inputValue?: WorkflowInputValue;
}
export interface WorkflowTypedInputIdentity {
  kind: "json";
  dialect: typeof WORKFLOW_SCHEMA_DIALECT;
  valueSha256: string;
  schemaSha256: string;
}
export interface WorkflowOperatorContext {
  originRunId: string;
  operatorAnswer: string;
}
export interface WorkflowTypedInput {
  value: WorkflowInputValue;
  schema: WorkflowJSONSchema;
  identity: WorkflowTypedInputIdentity;
  operatorContext?: Readonly<WorkflowOperatorContext>;
}
export type WorkflowTypedInputProjection = WorkflowTypedInputIdentity & {
  operatorContext?: { originRunId: string; answerSha256: string };
};

/** Own-field presence matters. Detach before any callback, wait or caller mutation. */
export function snapshotWorkflowInput(fields: WorkflowInputFields): WorkflowInputFields {
  if (!Object.hasOwn(fields, "inputValue")) return fields.input === undefined ? {} : { input: fields.input };
  if (Object.hasOwn(fields, "input")) throw new Error("inputValue and input are mutually exclusive");
  const property = Object.getOwnPropertyDescriptor(fields, "inputValue")!;
  if (!("value" in property)) throw new Error("inputValue requires JSON data properties");
  try {
    return { inputValue: immutableJSON(property.value) };
  } catch (error) {
    throw new Error(`inputValue: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function validateWorkflowTypedInput(
  fields: WorkflowInputFields,
  inputSchema: WorkflowJSONSchema | undefined,
): Promise<Pick<WorkflowTypedInput, "value" | "schema"> | undefined> {
  const typed = Object.hasOwn(fields, "inputValue");
  if (!typed && inputSchema === undefined) return undefined;
  if (!typed || inputSchema === undefined) {
    const hint = typed ? "" : "; use inputValue matching meta.inputSchema; legacy input cannot launch a typed workflow";
    throw new Error(`typed input requires explicit inputValue and meta.inputSchema${hint}`);
  }
  const value = immutableJSON(fields.inputValue);
  const contract = normalizeWorkflowStructuredContract(inputSchema);
  const schema = contract.schema;
  const invalid = validateWorkflowProposal(value, await compileWorkflowSchema(contract));
  if (invalid !== undefined) {
    const hint =
      typeof value === "string" && (schema.type === "object" || schema.type === "array")
        ? `; received inputValue as a string. Pass a native JSON ${schema.type} directly, without JSON.stringify or extra quoting.`
        : "";
    throw new Error(`typed input does not satisfy inputSchema: ${invalid}${hint}`);
  }
  return Object.freeze({ value, schema });
}
