---
title: Architecture and repository boundaries
type: overview
status: active
owner: locus-pi maintainers
tags: [architecture, repository]
updated: "2026-10-07T21:05:25Z"
source_commit: "f94a891581d1"
update_event: "user_request"
context: "changes=XL files=32 task=T-149"
description: "Correct the workflow agent result owner summary for structured JSON"
---

# Architecture and repository boundaries

## Sources of truth

Public behavior is defined by the intersection of:

1. `package.json#pi.extensions` — the extension entrypoints Pi loads;
2. `extensions/<name>/manifest.json` — declared tools, commands, hooks, permissions, risk, tests, and manual;
3. extension source and focused tests;
4. the shipped workflow registry under `examples/workflows/`;
5. the npm allowlist in `package.json#files`.

A file merely existing in the repository does not make it a default extension, supported workflow, or npm package surface.

## Repository layout

```text
extensions/              extension implementations
extensions/_shared/      shared host, operator, runtime, model, and agent-runtime layers
extensions/workflows/    workflow runtime and co-located extension manual
examples/workflows/      installed reusable workflows and their guides
skills/                  bundled Pi skills
scripts/                 validation and public-repository materialization
tests/                   focused and integration tests
docs/                    small cross-cutting public guides
```

Extension-specific documentation is co-located in `extensions/<name>/README.md`. This keeps behavior, manifest metadata, tests, and documentation reviewable in one change.

## Extension dependency rule

Shared infrastructure under `extensions/_shared/` does not create a feature dependency. A direct feature dependency exists only when one `extensions/<feature>/` directory imports another feature directory.

The only feature dependency is `agents → workflows`. The agent drill loads the read-only facade `extensions/workflows/run/run-read.ts` when a slotted row needs a saved phase or earlier rounds. Starting agents alone loads no workflow modules. Shared code owns the project root, background run registry, tool card primitives and fleet rendering. The agents extension connects the fleet component to the operator widget.

Run `npm run check:layers` to check the boundaries declared in `scripts/lib/extension-layer-ledger.ts`.

- **Rule 5** checks exported and private top-level bindings in extension `.ts` and `.mts` files. Use readonly types, `as const` or frozen values for fixed literal tables. Maps and sets need `ReadonlyMap` and `ReadonlySet` because `Readonly<Map<…>>` still exposes mutators. Declare mutable state, including weak collections, in `MUTABLE_MODULE_STATE` with its file, binding, scope and purpose.
- **Rule 7** follows transitive value imports from `PURE_MODULES`. Each root declares its own `allowedBareImports`. Input validation allows `typebox/compile`, and the DSL core also allows `node:async_hooks`. Progress and session presentation allow only `@earendil-works/pi-tui`. Handoff and disposition allow no bare imports. Relative value imports must resolve, and dynamic imports and `require` calls need literal specifiers. Type-only edges are excluded. The DSL validates input in `dsl/input.ts`, while durable launches compute saved identities in `scripts/input-identity.ts`. Handoff and result semantics stay in `outcome/handoff-contract.ts` and `outcome/disposition.ts` so the core stays independent of filesystem access.
- **Rule 8** checks relative imports between features against `ALLOWED_CROSS_FEATURE_IMPORTS`, including type imports, literal dynamic imports and re-exports. Each target must exist. A facade entry grants access only to that file from the named feature. Importing the feature directory itself is also checked.

## Workflow runtime owners

`extensions/workflows/runtime/` is organised by what a module owns, with imports pointing one way: the composition roots import the owners, never the reverse.

- `workflow-runtime.ts` assembles the DSL; `workflow-runner.ts` is the host entry that claims a run, admits it, executes it and finalizes it. Both re-export the names callers always imported from them, so a reader can start at either root.
- Execution owners behind the DSL: `dsl/execution-state.ts` (the one root leaf gate, counters and deadline shared by a root run and its saved children), `dsl/groups.ts` (group barriers and branch context), `agent/contract.ts` / `agent/call.ts` / `agent/attempt.ts` (the agent request contract, the logical call with its replay identity and transport retries, and one physical attempt), `agent/output.ts` (plain/report/choice/structured dispatch, named refusal of removed shaped-result options, and choices accepted only from a confirmed tool receipt) and `dsl/fusion.ts` (Fusion composition). All stay in the fs-free closure the layer checker proves for the core.
- Host owners behind the runner: `lifecycle/run-admission.ts` (target → source snapshot → workspace identity → launch binding, in that order, after the run claim and first journal line), `lifecycle/run-resume.ts` (the resume authority the tool and operator handoff share), `scripts/saved-child.ts` (one saved-child level, driven through an injected launcher so it never imports the runner) and `lifecycle/run-finalization.ts` (terminal precedence: abort, evidence, handoff, terminal text, lease, report, `result.json`).
- Persistence owners: `records/journal-format.ts` (the event contract and strict codec), `records/journal.ts` (claim, append, listing, queries), `records/result.ts` (result write and tolerant readback), `lifecycle/run-snapshot.ts` (whether the executed bytes are still provable), `records/artifact-format.ts` / `records/artifacts.ts` (format vs the mutable store), `location-state/workspace.ts` / `location-state/workspace-state.ts` (workspace identity vs the fenced lease and checkpoints) and `workflow-run-layout.ts` (storage roots and confinement).
- Everything outside `extensions/workflows/` reads persisted runs through `extensions/workflows/run/run-read.ts`; the layer checker lists the persisted-run owners as feature-internal so that door stays the only one.

File size is a growth ratchet rather than a ceiling: `npm run check:topology` (part of `check:push`) fails on growth since the base ref, and `.locus-topology.toml` records the few accepted exceptions with an owner and a revisit trigger.

## Runtime state

Local runtime state is intentionally outside the public source surface and ignored by Git:

- `.locus-pi/runs/<runId>/` — workflow outputs and machine evidence;
- `.locus-pi/workspaces/<generated-run-name>/` — native runtime coordination and navigation; agent files use exact caller-assigned prompt destinations;
- `.locus-pi/plans/<run-name>/` — legacy workflow workspaces; an existing one stays bound in place, and new named workspaces go to `.locus-pi/workspaces/`;
- `.locus-pi/workflow-state/v1/<hash>/` — active workspace leases and saved-child checkpoints; the directory may be empty after a lease is released;
- `.locus-pi/config.toml` — [project settings](configuration.md) for standalone agent concurrency.
- `.locus-pi/fusion/config.json` — project-local Fusion configuration;
- `.locus/runtime/` — session, artifact, and diagnostic state used by Locus extensions;
- `.tasks/` — optional local task state and explicit bridges;
- caller-assigned exact file paths — ordinary agent-written handoffs and deliverables, independently of native state.

Runtime state may contain project paths, prompts, model output, transcripts, or other private material. Do not commit it.

## Workflow precedence

Workflow discovery is first-wins by name. Project and user workflows can override package names according to the runtime discovery order. `/workflows list` shows the effective live catalog and source.

Package workflows are reviewed release assets. Project and user workflows remain local trusted code and receive no package support promise merely because the runtime can discover them.

## Publication boundary

The public repository keeps source, tests, package metadata, stable guides, extension manuals, examples, and legal/support files. The following belong outside the public Git history:

- task drafts and planning state;
- private roadmaps and product notes;
- ADR and decision history not required to use or contribute to the current code;
- source-audit working notes and local upstream checkouts;
- generated reports, transcripts, benchmarks, evaluations, and runtime artifacts;
- diagnostic export manifests and workstation-specific paths.

`.gitignore` prevents new local files in these categories from being added accidentally. It does not hide files already tracked; publication cleanup must remove them from the index and, when necessary, rewrite Git history before making the repository public.
