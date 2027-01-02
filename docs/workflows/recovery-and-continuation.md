---
title: Recovery and operator continuation
type: guide
status: active
updated: "2027-01-02T03:01:04Z"
source_commit: "44b668a4f4b6"
update_event: "user_request"
context: "changes=XL files=50"
description: "Align the documented workflow host floor with Pi 0.84.3."
---

# Recovery and operator continuation

[Workflow documentation](index.md) · [Authoring guide](create.md) · [Operator guide](running.md)

Audience: operators recovering a run and authors selecting a handoff. Ordinary Repair + Continue remains owned by [Resume and replay](replay.md#resume-and-replay); this file owns the conservative explicit interrupted-run extension.

| Mechanism             | Boundary                                                                           |
| --------------------- | ---------------------------------------------------------------------------------- |
| Semantic continuation | Same run, a verifier selects another fresh worker with exact goal/result/feedback  |
| Format clarification  | Same logical call and same child session, only the output contract is corrected    |
| Replay                | Rerun source, reuse a matching recorded call prefix, then execute a fresh suffix   |
| Human continuation    | Terminal awaiting_operator, verified artifacts and operator answer start a new run |
| Generated workflow    | New source is authored before execution; not a completion mechanism by itself      |

## Explicit interrupted-run recovery

`workflow({ ..., resumeFromRunId, recoverInterrupted: true })` is an opt-in admission path for a missing terminal `result.json`. It is not a general retry switch, not the default Repair + Continue route, and not a promise to resume arbitrary in-flight effects. It requires the structured tool; no new slash-command flag is introduced.

New root runs persist an output-free version-3 host-owned launch binding before child work, with target/source snapshot, physical workspace identity and an exact fingerprint of input, caller items, resolved budgets and no-operator mode. Old output-format bindings and diagnostic/runtime runs without that fingerprint remain readable but require a fresh migrated run; they do not gain hard-crash recovery authority.

Admission requires the identical target, source and caller inputs; a healthy self-contained orchestration-only source with no imports; no saved children or grouped execution; a complete labelled serial journal/replay prefix; and no started-but-unconfirmed call, error, damaged/truncated record or clock/random recording. A present-but-corrupt result is not treated as a missing result. The existing workspace lease must be acquired; the evidence is checked again under that lease. Live or unverifiable lease owners are not silently taken over.

No terminal success envelope is manufactured. An admission-only metadata projection has `ok:false`, is never persisted as a result, and is used solely to validate the existing workspace/replay path. The new run produces its own real terminal result. Under this mode a mismatch inside the confirmed prefix throws instead of executing that prefix afresh, and ending before consuming the confirmed prefix is an error. Ordinary repaired-source replay remains unchanged when this flag is absent.

This conservative first version refuses parallel/nested runs and unconfirmed effects. That is narrower than a general durable execution engine, deliberately. A child may have changed a file before its completion record was durable; runtime cannot infer exactly-once semantics for that window. Use idempotency/receipts or operator reconciliation, not blind continuation. Do not delete or edit runtime evidence to force admission.

A confirmed cached answer does not recreate files or recheck an externally changed repository. Do not change the workspace, provider routes or agent profiles while relying on old evidence. Require fresh verification before irreversible external effects. Filesystem/power-loss durability and real Pi execution require their own acceptance evidence; process-kill prefix tests do not establish those stronger guarantees.

### Reconcile an unconfirmed call

Missing `agent_end`, `workflow_end` and `result.json` after process loss do not
prove that the child did nothing. Preserve the evidence and identify the actual
process and descendants by PID/start, working directory and stream paths. Check
for a newer matching run and respect the existing workspace lease before any
continuation. If descendants or external operations are still active or unknown,
resolve that concrete effect first. An unexplained exit is not proof of a signal,
OOM or timeout.

The project owner inspects the current diff, accepted scope, partial artifacts,
command records and any external readback. Record what is retained, incomplete
or uncertain and whether the completed prefix's prerequisites are still usable.
This is reconciliation of current state, not acceptance of the interrupted child.
Existing authorization for scoped repair and continuation remains sufficient;
preserve real safety and external-action boundaries.

If an authorized checkpoint commit occurred between attempts, reconcile content
separately from `HEAD`, index and inventory changes. Keep the original step-entry
baseline tar and manifest through the checkpoint and recovery. Compare the full
current step against that baseline, including additions and deletions; a clean
working-tree diff after commit does not mean the step made no changes. Explain
checkpoint/report-only differences separately and validate actual content changes
against the accepted scope. Do not replace the baseline with the new commit or
require historical `HEAD` equality as a substitute for that comparison. A checkpoint
already authorized by the owner needs no repeat approval and proves no acceptance.

If a verified terminal ancestor has the same target, physical workspace and
original semantic input, ordinary `--resume <ancestorRunId>` is a supported new
branch after that reconciliation. Preserve the suitable prefix's exact requests;
repair the first fresh stage to inspect retained changes and finish or repair the
accepted work. Keep downstream review and QA fresh. Verify the source and actual
prefix reuse. Report the terminal ancestor as `resumeFromRunId` and the orphan as
separate reconciliation context; do not claim direct recovery of the orphan.

If the prefix is no longer suitable, make an earlier stage fresh or author an
explicitly declared fresh recovery workflow from current state. If no terminal
ancestor is usable, no prefix replay is available through this route. Neither
path deletes partial work, fabricates a terminal record, edits historical replay,
skips required checks or retries an unconfirmed external effect blindly. Runtime
does not perform the domain reconciliation or guarantee exactly-once effects.

## Replay across this release boundary

Two independent things changed what a recorded call's key contains, and an operator
resuming an older run meets whichever comes first.

**Explicit budgets, and this is the one that reaches plain text too.** `timeoutMs`,
`toolCalls` and `turns` are part of every call's canonical request, and the package
defaults that used to fill them — `86400000`, `1000`, `1000` — are gone. A call that
inherited them now sends `null` on those axes, so its key differs from the recorded one
whatever kind of call it is. **A run recorded before this release therefore re-runs from
its first agent call, plain text included**, reported as `key-mismatch` at that call. The
exception is a run that declared each of those budgets explicitly: nothing was inherited,
the keys are unchanged, and it replays exactly as before.

**Choice replay uses v3 with policy revision 2.** An older v3 success lacks proof
that the child stopped at submission and that every return was checked. The new
canonical request changes its replay key (`key-mismatch`). Earlier contract versions
can report `return-contract-changed`. An ordinary resume may run the changed call
and its suffix again. Check prior effects before resuming. Recovery that requires
a confirmed prefix refuses a mismatch. A fallback leaves a failed child record,
so it cannot replay as a validated choice.

What is not done to old runs. No historical journal, result or replay record is
rewritten, no historical key is recomputed, and a call recorded as failed never becomes
an accepted one by being read under the new contract. An old record stays inspectable as evidence of
what that run actually did; it simply stops being a substitute for executing the call
again. Treat the boundary the way any other fresh suffix is treated: the replayed prefix
must still have left the workspace and project tree in the state the fresh calls expect.
See [output acceptance](agent-results.md#the-principle) for what changed in the
contract itself.

## Human continuation

`awaitOperator({ reason, operatorHandoff? })` declares a terminal disposition and does not pause the JavaScript stack. Return immediately. A resumable handoff places references under `operatorHandoff.continuationArtifactRefs`, not a top-level `artifactRefs` property. The handoff service validates claims, target/workspace identity and artifact digests, then starts a new run with the real operator answer. It does not synthesize approval.

`continuation` and `resumeFromRunId` remain mutually exclusive. In `noOperator` mode the gate fails closed. A reason-only awaiting_operator stop explains the blocker but is not automatically a fully bound handoff. See the [compatibility example](../../extensions/workflows/references/examples/human-continuation.workflow.mjs); standard source must not claim permission to inspect arbitrary artifact objects.

### Answer a pending handoff

An actionable `awaiting_operator` handoff opens directly in the primary editor
after Pi becomes idle — automatically only for runs this session launched,
their continuations included. A question left by an earlier session stays in
its run's evidence until asked for: open the `/workflows` menu and choose
`continue` for the oldest pending one project-wide, or type
`/workflows continue <runId>` for a named one. The menu provides contextual
workflow/run selection for `info`, `result`, `run`, `continue`, and `stop`, not
one combined picker. Multiple handoffs are oldest-first and show
`Question 1 of N`; answering launches one integrity-checked continuation before
the next item opens.

- **Esc or Ctrl+C postpones the handoff.** No continuation starts. The pending
  indicator stays visible and idle events skip this run for the session. Use
  `/workflows continue <runId>` to answer from the first question. Postponement
  discards partial replies.
- **Decline / Stop waiting** starts the continuation with a refusal and any
  answers already given. To decline all questions without opening the prompt,
  use `/workflows continue <runId> --decline`. The workflow decides how to
  handle the refusal. Choose **Type response** to enter a free-text answer.

A retryable handoff — one whose continuation consumed
an answer and then failed — never reopens unprompted; the idle pump prints a
one-line notice (once per session) naming the run; `/workflows` then opens the
menu so `continue` can reopen it.

A question may bind one published continuation artifact as
`detailArtifactRef`. Before the question becomes actionable, the runtime proves
that the reference belongs to the source run and is one of its continuation
artifacts. The question service then re-reads and digest-verifies the indexed
text, redacts secrets, bounds it to 4096 bytes and 12 lines, and renders it above
the choices. Select questions retain the workflow/run context line and may show
declared options plus the built-in custom-answer row; workflow JavaScript never
parses or interpolates the artifact text into UI strings.

Only `/workflows stop` cancels a workflow; flat `/workflow-stop` remains a
compatibility alias for the same cancellation owner.

`/workflows continue <runId>` collects answers interactively in TUI and RPC.
Use either `--decline` or `--answer <text>` for non-interactive continuation.
Only a single question accepts `--answer`. For that question, closed selections require an exact label, while custom-enabled
questions accept other non-empty text. Multi-question handoffs fail closed
instead of guessing how one string should be distributed.

Mode behavior stays explicit:

| Pi mode            | Question projection                            | Answer collection                          |
| ------------------ | ---------------------------------------------- | ------------------------------------------ |
| TUI                | Automatic primary-editor select/text component | Arrows, Enter, or inline custom text       |
| RPC                | Command/static projection                      | Native bidirectional extension UI requests |
| JSON/print         | Readable one-way lifecycle output              | `--answer <text>` or `--decline`           |
| Embedded child SDK | Existing `session.subscribe(...)` observation  | Not applicable                             |

The minimum supported host floor for automatic questions is Pi 0.84.3. The exact tested Pi version is pinned in the development dependencies and may be newer. Locus
serializes its own inline components and rechecks the current idle session before
mounting. Pi exposes no global custom-UI lock for unrelated third-party
extensions, so `/workflows` opens the recovery menu if another extension
displaces the question.
