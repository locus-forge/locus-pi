/** Durable launches bind the validated value and schema to the saved launch protocol. */
import { createHash } from "node:crypto";
import {
  canonicalWorkflowJSON,
  immutableJSON,
  normalizeWorkflowStructuredContract,
  WORKFLOW_SCHEMA_DIALECT,
  type WorkflowJSONSchema,
} from "../structured-results/schema.js";
import {
  validateWorkflowTypedInput,
  type WorkflowInputFields,
  type WorkflowOperatorContext,
  type WorkflowTypedInput,
  type WorkflowTypedInputIdentity,
  type WorkflowTypedInputProjection,
} from "../dsl/input.js";

export async function prepareWorkflowTypedInput(
  fields: WorkflowInputFields,
  inputSchema: WorkflowJSONSchema | undefined,
  operatorContext?: Readonly<WorkflowOperatorContext>,
): Promise<WorkflowTypedInput | undefined> {
  const validated = await validateWorkflowTypedInput(fields, inputSchema);
  if (validated === undefined) return undefined;
  const { value, schema } = validated;
  return Object.freeze({
    value,
    schema,
    identity: workflowTypedInputIdentity(value, schema),
    ...(operatorContext === undefined ? {} : { operatorContext: Object.freeze({ ...operatorContext }) }),
  });
}

/** Named v4/v2 protocol bytes. These digests never replace in-memory equality. */
function workflowInputDigest(value: unknown): string {
  return createHash("sha256").update(canonicalWorkflowJSON(value)).digest("hex");
}
function workflowTypedInputIdentity(value: unknown, schema: WorkflowJSONSchema): WorkflowTypedInputIdentity {
  return {
    kind: "json",
    dialect: WORKFLOW_SCHEMA_DIALECT,
    valueSha256: workflowInputDigest(value),
    schemaSha256: workflowInputDigest(schema),
  };
}
export function workflowTypedInputProjection(input: WorkflowTypedInput): WorkflowTypedInputProjection {
  return {
    ...input.identity,
    ...(input.operatorContext === undefined
      ? {}
      : {
          operatorContext: {
            originRunId: input.operatorContext.originRunId,
            answerSha256: workflowInputDigest(input.operatorContext.operatorAnswer),
          },
        }),
  };
}

/** Closed authority readback; async schema validation still occurs at admission. */
export function parseWorkflowTypedInput(value: unknown): WorkflowTypedInput {
  const record = immutableJSON(value) as unknown as WorkflowTypedInput;
  if (
    record === null ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    Object.keys(record).some((key) => !["value", "schema", "identity", "operatorContext"].includes(key)) ||
    !Object.hasOwn(record, "value")
  )
    throw new Error("Invalid typed input authority");
  const schema = normalizeWorkflowStructuredContract(record.schema).schema;
  if (
    canonicalWorkflowJSON(record.identity) !== canonicalWorkflowJSON(workflowTypedInputIdentity(record.value, schema))
  )
    throw new Error("Invalid typed input identity");
  const context = record.operatorContext;
  if (
    context !== undefined &&
    (context === null ||
      typeof context !== "object" ||
      Array.isArray(context) ||
      Object.keys(context).length !== 2 ||
      typeof context.originRunId !== "string" ||
      typeof context.operatorAnswer !== "string")
  )
    throw new Error("Invalid typed operator context");
  return Object.freeze({ ...record, schema });
}
