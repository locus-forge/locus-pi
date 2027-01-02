---
title: Agent results and output acceptance
type: guide
status: active
updated: "2027-01-02T03:01:03Z"
source_commit: "44b668a4f4b6"
update_event: "user_request"
context: "changes=XL files=50"
description: "Exact text, choices with optional public explanations, and immutable structured results."
---

# Agent results and output acceptance

[Workflow documentation](index.md) · [Authoring guide](create.md) · [Operator guide](running.md)

Audience: workflow authors and bridge/host maintainers. This file owns the agent result API.

An `agent()` call supports these result contracts:

- **Plain text.** `agent(prompt)` resolves to the child's exact, full, non-empty final text.
  `result: "report"` is the same call observed as a whole execution report.
- **One exact choice.** `agent(prompt, { choice: [...] })` resolves to one declared string.
  Add `result: "decision"` to receive `{ decision, reason? }` from that same call.
- **Structured JSON v4.** `agent(prompt, { label: "literal", schema: ... })` resolves to an
  immutable JSON value after raw-protocol validation, whole child completion and storage.
  Both source-check profiles admit literal schemas with bounded, schema-proven consumption.
  Initial submission plus one same-session correction are package-owned; `validate`,
  `repair` and `outputTransport` are removed and refused before work or replay.

Readable text remains the default. For shared reports or agent-owned product files, assign
exact destinations in prompts and pass those same files to their consumers. Native runtime
workspaces own coordination and navigation. The runtime persists every answer before
terminal `agent_end`; execution metadata and diagnostics stay in journal and result evidence.

## The principle

Stated here once. Every other workflow document links to this section instead of
repeating it, so there is one place to correct if it ever changes.

1. **The runtime never rejects or truncates an answer because of its own size policy.**
   A bound on answer length, item count or artifact size is either a consumer's declared
   contract, a provider's real API parameter, or it does not exist. A removed bound is
   not replaced by a smaller number, and not by a prompt asking the child to "keep it
   under N characters" — that is the same policy rewritten in English, and it fails the
   same way: the work is already paid for when the bound bites.
2. **Budgets stop spending, not answers.** Time, turns, tool calls and agents are
   resolved from the approved launch defaults and explicit author/operator settings,
   checked before the next spend, and printed as `unbounded` where neither sets a value. A run that ends on one is _stopped by
   budget_ — a statement about what it may still spend, never a verdict on the answers
   it already produced, all of which stay stored and readable. See
   [run budget](budgets.md#run-budget) for the axes.
   Child session preparation additionally has a configurable 120-second startup limit;
   see [startup timing](../../extensions/workflows/README.md#child-startup-timing).
3. **A capability that cannot be honoured is refused before the child starts.** If a
   transport or model cannot carry a declared contract, the call fails by name up front
   (`output-contract-unavailable`) rather than imitating the capability by grading the
   finished answer.

Three things stay separate throughout, and the journal keeps them separate: whether
execution FINISHED, whether the result is ACCEPTABLE to its consumer, and whether the
stored data is AVAILABLE. An invalid result is still stored and still readable.

## API

```js
// Plain text: the exact full answer, nothing parsed.
const review = await agent(`Review the work against this whole task. Report missing evidence.\n${input}`, {
  label: "review",
});
// Only use a fallback if the workflow has a meaningful branch for uncertainty.
const route = await agent(
  `Choose accept if every check passed, revise for an actionable finding, or blocked for missing evidence.\nTask: ${input}\nReview: ${review}`,
  { label: "route", choice: ["accept", "revise", "blocked"], choiceFallback: "blocked" },
);
if (route === "blocked") return { ok: false, status: "blocked", summary: "Review unresolved" };
```

A choice child submits `workflow_return({ value })` or `workflow_return({ value, reason })`.
For any declared member, including `accept` and `revise`, the agent can supply a short
public explanation of the outcome. For example, it can submit
`workflow_return({ value: "accept", reason: "All required checks passed." })`.
Ask for an observable result or finding. Private reasoning is outside this contract.
Omit `reason` when there is nothing to add. If supplied, it must be a nonblank string.
The runtime preserves its exact text.

The caller declares the allowed members. With the default string result, existing
checks such as `route === "revise"` still work even if the agent gave a reason.
With `result: "decision"`, await the call and branch on `review.decision`. The frozen
record omits `reason` when absent. The [DSL example](dsl.md#agent) passes optional
feedback to the editor. A plain text child receives no return tool.

The choice v3 contract carries one package-owned same-session clarification: two submissions in
total, the first proposal plus one correction turn. Every choice call journals
`[workflow:return] <label>: contract v3, 1 same-session clarification turn(s) (package default 1)`.
The count is not configurable.

## Removed shaped-result options

These options were removed. Each one is refused **by name, before any child starts and
before the replay lookup**, with the replacement below. A fresh run and a resumed run whose
source still declares one fail with the same sentence, so an old shaped receipt is never
reinterpreted under the reduced contract.

| Removed                                 | Use instead                                                                                                                                                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handoffs`                              | Have an agent write the exact caller-assigned destination in its prompt and return readable text; pass caller-owned work units through `items()`; or loop with a bounded `for` and route each pass with `choice`. |
| `output`                                | Drop it: plain `agent(prompt)` already returns the exact full text.                                                                                                                                               |
| `returnVia`                             | Drop it: a choice call always returns through `workflow_return`, and a plain call returns exact text.                                                                                                             |
| `maxAnswerChars`, `schemaMaxLength`     | Both are refused by name; state a length requirement in the prompt.                                                                                                                                               |
| `validate`, `repair`, `outputTransport` | Use schema constraints and ordinary workflow decisions; the runtime owns one correction and one validated tool path.                                                                                              |
| Fusion `schema`, `validate`             | The judge returns exact text; state the required format in the prompt, or have a later agent write the exact caller-assigned destination in its prompt from the judge's text.                                     |

Both source-check profiles admit the bounded [literal-schema form](source-shape.md#checked-structured-results).
The removed `validate`, `repair` and `outputTransport` options remain refused in both
source and runtime; the package owns correction and the standard validated tool path.

## Choice v3 same-session lifecycle

1. Pi must expose the active return tool, tool restriction and readback, cancellation,
   request preparation, pre-tool checks and turn completion. Missing capabilities fail
   with `output-contract-unavailable` before the first prompt.
2. The child can work before submitting. Submit `workflow_return` on its own. The runtime
   blocks a mixed batch of work and return calls before either tool executes, in either
   order. Earlier work is preserved. These checks cover calls in Pi's assistant message.
3. One valid submission ends the turn without a closing model reply. Identical valid
   duplicates with distinct call IDs count once. The member and optional reason must
   agree. Conflicting returns, including a valid member beside a malformed return,
   fail with `output-contract-conflict`.
4. A missing return, malformed arguments, nonmember or mixed batch spends one attempt.
   The host allows one correction in that session with only the return tool active.
   Even a request for work consumes this last response. Queued input cannot extend it.
5. Tool, turn and deadline limits remain cumulative. Cancellation, tool denial, a failed
   final tool result, truncation or failed evidence storage precludes delivery.

Assistant turns are SDK model cycles (`turn_start`), including normal tool use before the
first proposal. The same cumulative `maxTurns` limit applies to plain and choice
children. A long review can exhaust turns without ever calling `workflow_return`; inspect
its transcript before diagnosing a format-repair loop.

Format repair is not semantic retry: a declared member is not evidence that the decision
is right. A required verifier stays required, and content review is a separate agent call
with the original goal and exact feedback, never a hidden continuation of choice
clarification.

Only `value` and optional `reason` are allowed. The runtime compares `value` directly
with the declared strings. It never extracts a member from an array, nested object,
Markdown or JSON text. A correction replaces the entire proposal, including its reason.

## Choice v3 canonical value and evidence

The answer artifact and replay entry store a JSON string for a member alone and
a JSON object `{ "value": "revise", "reason": "The date is missing." }` when explained.
The runtime rechecks the member and explanation before delivering either result shape.
A rejected proposal, a final message or a tool result alone cannot supply a reason.

`agent_end.outputAcceptance` contains `{ source: "tool", toolName: "workflow_return", attempts }`
only on success. `callId`, child session evidence and group `itemPath` bind it to the
execution. Missing fresh-execution acceptance receipts fail closed. Replayed calls use
recorded answers and existing replay provenance; they do not invent a new session receipt.

Choice decisions emit a runtime journal log with `message: "[workflow:choice]"` and
`choiceDecision`: `value`, `source: "validated" | "fallback"`, `returnVia` (always
`"tool"` on a fresh run, `"text"` in historical journals) and optional attempts.
`choiceDecision.agentReason` belongs only to a validated tool decision for that
`callId`. **Final result** shows the full explanation as plain text beside the
selected choice in the live viewer and standalone HTML.

After two recoverable rejections the child fails with `output-contract-exhausted`.
The caller gets a `WorkflowAgentExecutionError` unless an explicit `choiceFallback`
selects a declared branch. In that case the child stays failed. The caller receives
the fallback string or `{ decision: fallback }`. Only the journal carries the technical
`choiceDecision.reason` of `"output-contract-exhausted"`. Technical failures still throw.

In the run's `runtime/journal.ndjson`, match `runId` and `callId` across
`[workflow:choice-rejected]` (attempt and reason in `choiceRejection`), the terminal
event and `[workflow:choice]`. A repaired choice keeps the earlier rejection.
The project error index at `.locus-pi/logs/errors.jsonl` is best effort.
A failed required choice append prevents delivery and successful replay.

Older journals stay readable: `schemaValidation.source: "script"` and the `script-rejected`
cause may appear on records written while `validate` existed.

## Structured results v4

### Checked authoring and TypeScript results

Both `standard` and `orchestration-only` accept a direct options object with distinct,
explicit static properties, a literal `label`, and a `schema` that is literal data or
one unshadowed top-level literal `const`. Spreads, shorthand, computed properties,
dynamic schemas and helper-built declarations are not admitted. The checker uses the
same `locus-json-subset-v1` dialect as runtime; it does not require closed objects,
required-only properties, or array `items`.

Await the result before inspecting it. Source may keep unchanged aliases, return the
whole value, read required declared named fields, compare declared enum/boolean values
with exact `===`/`!==` identities, and use proven array `length`, `.map()` or `for…of`.
String values may flow unchanged into prompts, logs and text publication; scalar values
may interpolate directly in those sinks' templates. Optional/unknown fields, all
unchecked indexing, schema-result destructuring, transformations and field mutation
remain rejected. An optional-property guard does not establish presence. Untyped array
items and unproven mapped/group shapes remain opaque. Map JSON projections must be
synchronous and contain no pending Promises or functions; deferred branch functions
are consumed only by the supported `parallel()` composition. Awaiting a mapped array
does not await its elements. Plain model text stays opaque.
See [source rules](source-shape.md#checked-structured-results) and the
[checked examples](dsl.md#agent).

The TypeScript `schema` overload returns `Promise<WorkflowSchemaResult<Schema>>`.
A schema literal infers deeply readonly fields and arrays, required versus optional
properties, and primitive enum members. Broad or dynamic schemas fall back to readonly
JSON rather than a caller-selected asserted result type. Open objects preserve unknown
JSON fields; arrays without `items` contain readonly JSON values. Runtime normalization
and validation remain authoritative; TypeScript inference does not widen the checked
JavaScript grammar or turn a model claim into verified evidence.

### Trusted runtime schema inputs

Reviewed trusted runtime JavaScript may assemble schema constraints from authoritative
caller data. The checked grammar instead requires a complete literal schema or one
literal top-level schema constant; it does not evaluate nested declaration expressions:

```js
const allowedIds = ["record-17", "record-23"];
const record = await agent("Return one authoritative record id from the supplied evidence.", {
  label: "record",
  schema: {
    type: "object",
    properties: { id: { type: "string", enum: allowedIds } },
    required: ["id"],
    additionalProperties: false,
  },
});
```

`schema` selects v4. The removed `validate`, `repair` and `outputTransport` options fail by name before a child exists or replay begins.
It cannot combine with choice, fallback or report mode. `output`, `returnVia` and
`handoffs` remain removed aliases. Choice v3 has its own replay policy revision.

**Host boundary.** V4 uses the existing Pi coding-agent SDK `openai-codex` Responses
route, with Pi **>=1.8.0 and actual raw/admission/tool/cancellation capabilities**.
Other routes and hosts missing those capabilities fail with `output-contract-unavailable` before the prompt.
Version alone is insufficient: callbacks must be installable and chainable, active-tool
restriction must round-trip, and raw call identity/final arguments/terminal status must
remain observable. This route is
one return tool carrying the caller's actual schema under `parameters.properties.value`.
For the semantics-preserving subset, it requests Pi's standard
`constrainedSampling: { type: "json_schema", strict: "prefer" }`. Pi owns model and
provider support, including falling back to ordinary tool sampling. Locus does not
select a second transport, force tool selection, or change model, authentication or permissions.

Strict preference requires every object to explicitly reject additional properties
and require all declared properties, every array to declare an item schema, and no
string length bounds anywhere. Pi's strict conversion otherwise makes optional
properties required/nullable and closes open objects; provider string length also
cannot preserve this dialect's grapheme counts. Such schemas use the same ordinary
validated tool with the exact schema and no strict preference. Canonical validation
and raw terminal proof remain authoritative in both cases. This uses Pi's
[constrained sampling contract](https://github.com/earendil-works/pi/blob/v1.0.0/packages/ai/README.md#constrained-sampling-for-tools),
not a package-owned model allowlist. Broader provider support in Pi does not establish
raw-observer support in Locus; other routes, including public OpenAI Responses, still
fail the explicit v4 capability check.

**Dialect `locus-json-subset-v1`.** Every schema node is an object with one string
`type`: `null`, `boolean`, `string`, `number`, `integer`, `array` or `object`.
Allowed keywords are primitive `enum`; object `properties`, `required`, boolean
`additionalProperties`; array single-schema `items`, `minItems`, `maxItems`; string
`minLength`, `maxLength`; number/integer `minimum`, `maximum`; and string `title` and
`description`. Optional `$schema` must be exactly
`https://json-schema.org/draft/2020-12/schema`. This named subset is not a full draft
implementation. Other keywords, unions, refs, patterns, formats, wrong placement,
invalid bounds or required keys outside properties fail `unsupported-schema` before work.

Object, array, scalar and null roots are supported. Omitted or true
`additionalProperties` preserves unknown keys; false rejects them. Declared properties
remain optional unless required. Array items may be omitted. String length counts
**grapheme clusters**, including a combining sequence or family emoji as one, matching
the tested TypeBox engine. Integer means a finite JS number with no fractional part;
it does not imply safe-integer precision. Encode exact large numbers or decimals as strings.
No coercion, null deletion, defaults, trimming, truncation or fence removal occurs.
The preflight gate verifies the supported route and writable/readable host hooks; actual
provider events and terminal observation remain necessary to accept a value. A future
host with a writable hook that never delivers events fails closed as unknown.
Schema validation uses lazy TypeBox Compile/Check/Errors after the host capability gate.

**Proposal and terminal evidence.** The only envelope is exactly `{value: JSONValue}`
in finalized raw tool arguments with observed call identity. Partial deltas and Pi's
repaired/normalized arguments cannot supply a proposal. Canonical JSON sorts object
keys, preserves array order and finite numbers, and treats -0 as 0. Null is a value,
not a missing proposal. Identical accepted duplicates are idempotent; different ones
fail `output-contract-conflict`. Schema, candidates and receipts are detached and frozen.

A completed tool proposal remains provisional until the whole child and required
storage finish. The nonempty response identity and complete terminal tool set must agree
with observed item IDs, call IDs, names and finalized raw arguments. Missing, additional,
renamed or changed terminal evidence cannot commit a value. A mixed return/work-tool batch
is one rejected submission: no sibling tool executes, in either order, and only the
remaining correction allowance is available. Research in earlier turns is unaffected. Repeated executable item-added/done frames
fail before tool dispatch; exact argument-finalization duplicates remain safe. Protocol refusal before or after a proposal is `output-refused`;
incomplete is `output-incomplete`; provider errors remain failures; lost terminal/raw
observation is `output-protocol-unknown`. None is inferred from English narrative or
converted into a success. A failed store has no authoritative structured receipt.

**Domain constraints.** Encode finite allowed values with `enum` using authoritative
caller data. Cross-field or domain decisions that exceed this dialect belong in
trusted workflow source after the awaited result. Schema acceptance is not evidence
that tests or required reviews happened. No custom validation/repair callback runs
inside the output acceptance loop.

**Allowances.** There are **2 submissions**: the initial one and one package-owned
correction. This allowance is not configurable. Each distinct finalized return,
including one rejected by the host before execution, and each completed output turn
without a return consumes one slot. Partial events or repeated observations of the
same call id do not consume another. Ordinary research before the first return uses
the caller's ordinary budgets without spending output slots. After submitting, only
the return tool is admitted; missing returns in correction turns still consume slots.
The host's automatic loop and the outer clarification loop share that ledger and deny
further generation/dispatch at exhaustion. Already dispatched effects are not rolled back.

Corrections reuse the same child and remaining output/turn/tool/time allowances. The
existing transport `attempts` default remains 1. Explicit fresh retries still require
the existing eligible failure and workspace rules, consume a physical root invocation,
and retain one logical ledger and remaining declared timeout. V4 permits such a retry
only before any model turn has been dispatched: uncertain effects, refusal, schema,
author/configuration, cancellation and lost observation never earn a fresh child.
No new global turn/tool/time defaults or durable restart clock is introduced; omitted
axes remain unbounded. A new explicit run receives a new ledger and preserves earlier evidence.

**Replay.** Only a committed v4 receipt replays: exact contract/dialect/schema digest,
observer revision (`codex-responses-v3`), full source or [proven prefix](replay.md#continuing-a-repaired-workflow) and caller-input identities, applied allowances, spent
counters, completed raw turn/call provenance, and schema validation outcome must
agree. Changed closure source or caller inputs refuses reuse. Uncovered
external callbacks/imports or non-replayable source cannot resume v4. The runner uses
conservative lexical coverage: source-declared functions and local aliases can be covered;
ambient/free callbacks, `globalThis`/`process`, reflection and nonliteral property indexes
are unproven. Callable coverage follows direct source functions and their local aliases, explicit DSL/intrinsic
operations and a named standard instance-method subset. Arbitrary member callbacks,
function parameters used as callees, call-returned callees and unproven callback arguments
are unavailable for replay. Mutations, spreads and opaque agent option objects are also
unproven in this subset. Visible default arrow entries and direct `const { agent } = dsl`
bindings share the supported entry coverage. A `.map()` receiver proven to be an awaited
structured array, including a required nested array or unchanged alias, can retain its
source-owned callback closure. This does not prove generalized numeric-loop replay:
loop updates remain conservatively unproven, even when the source checker accepts the loop. Source-owned object callbacks need a declaration on their actual
receiver. This can
refuse replay for otherwise valid trusted JavaScript; it does not restrict fresh execution
or establish a sandbox or a full JavaScript dependency proof. Current validation
runs again on immutable replayed data; mismatches are
`replay-contract-failure`, without correction or a new child for that failed call.
A rejected offered receipt is settled as failure, excluded from successful reuse
counts, and closes reuse of the remaining prefix even if trusted code catches the
error. A later ordinary call must run fresh; a confirmed interrupted-recovery
prefix refusal remains terminal for that controller. Missing/uncommitted receipts,
unknown effects or incomplete ledgers fail closed. Earlier `codex-responses-v1` and `codex-responses-v2` receipts
remain readable but cannot be reused: v1 does not prove exact terminal membership, and
v2 does not prove executable-frame multiplicity or unique work-call identities.
Repeated executable added/done frames and ambiguous call identities are rejected before
dispatch; matching argument-evidence and terminal repeats remain harmless. Mixed batches
are classified before proposal validation and consume one bounded correction allowance.
V2/v3 records are never upgraded.
A custom runtime embedder must supply verified source/input identities and a current host
version reader for v4 replay. Warm sessions and durable elapsed time across restarts are
outside this contract.

The existing child/result and replay stores retain the immutable receipt. The operational
`agent_end.outputAcceptance` is only `{source:"tool", toolName:"workflow_return", attempts,
contractVersion:4}`; raw arguments and full receipts are not copied into each journal event.

## Historical native structured results v5

The bespoke native Responses transport and `outputTransport` selector have been removed.
Existing v5 result artifacts, journal entries and immutable receipts remain readable
with their original native identity and phase evidence. They cannot become current
v4 tool acceptance, and attempting structured replay refuses without a new model call.
Earlier v4 receipts requiring a removed custom validator are likewise refused rather
than silently dropping their recorded validation authority. Explicitly start a new run
with `schema` to obtain a current result.

## Command completed, answer rejected

Observed failure: a composer wrote its output, then returned
`{"type":"string","enum":["success","failed"]}`. This lists choices but selects none. The
runtime rejects it; accepting the first member would invent success. A file left on disk
does not resolve the missing decision.

For agents that execute commands or write files, report the outcome as a choice:

```js
const result = await agent(
  'Run the command once. Call workflow_return({value:"success"}) only after exit 0; otherwise submit {value:"failed"}. Correct the answer format using the same command evidence, without repeating the command.',
  {
    label: "compose",
    title: "Compose output files",
    choice: ["success", "failed"],
  },
);
if (result === "failed") throw new Error("Composition failed or was not confirmed; output files may exist.");
```

A simple narrative lookup still uses plain `agent(prompt, { label, title })`; do not add
tools or extra verification agents to it.

## Standard exact choice — `agent({ choice })`

Omit `choiceFallback` when proceeding without a valid judgment would be wrong.
Even if `blocked` is a member, the following call throws on exhaustion.

```js
const route = await agent(
  `Choose accept for a complete review, revise for findings or blocked for insufficient evidence.\n${review}`,
  {
    label: "route",
    choice: ["accept", "revise", "blocked"],
  },
);
```

Declare at least two unique nonblank strings. The runtime imposes no member count or
length ceiling. A fallback must exactly match a member. Use the [API example](#api)
when a safe stop is preferable to an exception. Never use approval as the fallback
for a gate that needs independent judgment.

Name each member after the action its branch takes, and never use a word that
also reads as a verdict for a different branch. Rework is `fix` or `revise`,
never `correct`, `ok`, `right` or `fine`. Observed failure: a reviewer asked for
"an explicit verdict: pass, correct, or failed" wrote "Verdict: correct — no
actionable corrections required", meaning _the work is right_; its router then
chose the `correct` rework branch, and the workflow exhausted its correction
rounds without reaching final verification. Let a reviewer report findings, and let the router prompt define every
member by the condition that selects it (for example, `fix` when at least one
actionable finding remains).

The kickoff prompt lists exact values and explains the optional `reason` field.
Only the [accepted tool submission](#choice-v3-same-session-lifecycle) supplies
the choice. Plain-text calls still use their final message.
An [older choice record](recovery-and-continuation.md#replay-across-this-release-boundary)
can make an ordinary resume run the call again.

## Cheap one-shot decisions without a second primitive

There is no direct model-call node. `llm(prompt, opts?)` existed until 0.2.x and was
removed: two model-calling surfaces forced an author to choose one before writing a
stage. The replacement for a gate or a classification is a choice child run:

```js
const gate = await agent(`Does this change need tool work? ${input}`, {
  label: "gate",
  choice: ["needs-work", "no-work"],
});
if (gate === "needs-work") {
  /* … */
}
```

That keeps one execution path, one journal shape, one option set, and one retry budget.

**Model and host permissions.** The manifest still declares `models: true`: child agent
sessions reach models through the host. Trusted workflow JavaScript can use
network-capable Node builtins or explicitly downgraded installed modules, so manifest
filesystem, subprocess, network and browser fields are conservative `*`/enabled
declarations. Those fields describe possible host capability; they do not add a DSL
primitive.

**Budget.** Each child run normally records token/cost `usage` on its `agent_end` journal
line. If artifact adoption throws after the child answered, the sole terminal `error`
line carries the same usage; transport errors that never produced an answer carry none.
`/workflows status` sums both executed terminal shapes per run (`tokens=… cost=$…`).
Observational only — there is no hard cap.

**Replay across this release.** Choice uses v3; structured calls use a distinct v4 receipt. See the single
[release-boundary account](recovery-and-continuation.md#replay-across-this-release-boundary)
before resuming an older run.

---

## Agent execution reports

`await dsl.agent(prompt, { result: "report", label: "review" })` returns opaque host-rendered text. The child still writes ordinary narrative. A successful report includes its exact accepted answer and execution status. A captured failure includes the declared cause, summary, diagnostics and available artifact/trace pointers, without inventing an agent answer. This is an observation of a call, not acceptance of its findings or proof of task completion.

Use it when a substantive arbiter should receive a failed reviewer alongside successful checks. Forward whole reports in prompts. The arbiter evaluates findings, evidence and missing coverage, then recommends correction, another review, a disclosed limitation or a concrete stop. Preserve every failed/missing/skipped check in the downstream handoff. Ordinary `agent()` still returns exact text or throws; ordinary `parallel()` remains fail-closed. A parallel group of report-mode calls can return all eligible observations without dropping a failed sibling.

The initial capture set is deliberately narrow: terminal `failed`/`blocked` outcomes classified as `provider-error`, `empty-answer` or `answer-too-long`. Provider errors are observed on the first attempt; the transport retry option does not retry them. Inspect possible side effects before requesting another worker. A failed review was not completed, even if a downstream arbiter delivers a useful artifact.

Cancellation, unclassified/raw thrown errors, uncertain timeout/shutdown, global invocation/deadline limits, workspace/permission/operator failures, unavailable SDK, output protocol failures and persistence errors propagate. Failures classified on replayed answers also propagate: tightening the current answer bound cannot silently turn a previously successful review into a failure report and rerun the suffix.

`result: "report"` is exclusive to plain text. It cannot combine with `choice`, `choiceFallback`, `schema`, `validate` or `repair`. Use `result: "decision"` only with `choice`. Invalid declarations fail before child execution. Report mode imposes no output schema or answer limit. The source checker validates directly declared option pairs and keeps report text opaque. Runtime validation applies to every call.

The real child status and raw answer remain in journal/artifact/replay records. Captured failures remain replay `ok:false`, so resume reruns that call and the following suffix. Successful reports omit volatile run/call ids and live-only metadata, keeping their rendered bytes stable when the raw answer is replayed. A runtime log records when a failed child was captured as an observation. Reports do not change result/partial semantics or `consumeTextArtifact` admission: the latter still requires a successful source run and verified artifact provenance, not completed independent review.
