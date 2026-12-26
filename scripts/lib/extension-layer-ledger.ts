// ---------------------------------------------------------------------------
// Ledger: shared layers
// ---------------------------------------------------------------------------

export type SharedLayer = "host" | "operator" | "runtime" | "model" | "agent-runtime";

/**
 * Rank is the only thing rule 2 compares, EXCEPT for `operator`, which is
 * narrowed by name in `layerImportAllowed` in both directions: it may reach only
 * `host` and itself, and no other layer may reach it. Operator UI is a leaf
 * consumer — a shared layer that depended on it would drag command registration
 * and rendering into foundational code.
 */
export const LAYER_RANK: Record<SharedLayer, number> = {
  host: 0,
  operator: 1,
  runtime: 2,
  model: 2,
  "agent-runtime": 3,
};

export const SHARED_LAYER_MEMBERS: Record<SharedLayer, readonly string[]> = {
  host: [
    "pi-api",
    "error-text",
    "error-journal",
    "files",
    "validation",
    "redaction",
    "render-profile",
    "render-scheduler",
    "safe-output",
  ],
  operator: [
    "command-ui",
    "command-ui/admission",
    "widget-render",
    "operator-ui",
    "operator-status",
    "operator-input",
    "operator-interaction",
    "operator-keys",
    "operator-question",
    "operator-notify",
    "viewer-geometry",
  ],
  /** `runtime-capabilities` constructs and reports on the session store, so runtime owns it.
   *  `long-timer` is pure `setTimeout` arithmetic with no host binding at all, and both the
   *  agent host and the workflow runtime arm deadlines through it, so it sits at the lowest
   *  layer either of them can reach. */
  runtime: [
    "session-core",
    "artifacts",
    "event-bus",
    "runtime-capabilities",
    "long-timer",
    "execution-budget",
    "execution-scheduler",
    "execution-state",
  ],
  model: [
    "model-role-config",
    "model-settings",
    "live-model-display",
    "workflow-model-resolve",
    "session-tool-transport",
  ],
  "agent-runtime": [
    "agents",
    "agent-context-extras",
    "agent-evidence-evaluator",
    "agent-execution-prompt",
    /** The closed failure-cause list is value-imported by workflow runtime; keep this module import-free. */
    "agent-failure-cause",
    "agent-live-panel",
    "status-line-render",
    "agent-live-store",
    "activity-store",
    "agent-live-transcript",
    "agent-names",
    "agent-read-only-policy",
    "agent-runner",
    "agent-sdk-host",
    "session/startup",
    "session/startup-format",
    "session/lifetime",
    "session/state",
    "session/live-events",
    "session/turn-driver",
    "output-acceptance/agent-output-admission",
    "output-acceptance/agent-output-contract",
    "agent-system-prompt",
    "fleet-menu",
  ],
};

// ---------------------------------------------------------------------------
// Feature-internal facade (rule 6)
// ---------------------------------------------------------------------------

const WORKFLOW_READ_FACADE = "extensions/workflows/run/run-read.ts";
const WORKFLOW_LOCATION_FACADE = "extensions/workflows/runtime/workflow-output.ts";
const WORKFLOW_AGENT_BRIDGE_FACADE = "extensions/workflows/runtime/workflow-agent-bridge.ts";

// ---------------------------------------------------------------------------
// Feature-internal modules (rule 6)
// ---------------------------------------------------------------------------

export interface FeatureInternalEntry {
  readonly module: string;
  readonly owner: string;
  readonly facade: string;
  readonly reason: string;
}

export const FEATURE_INTERNAL_MODULES: readonly FeatureInternalEntry[] = [
  ...[
    "graph",
    "render/scene",
    "analysis/annotations",
    "browser/dialogue",
    "browser/inspector-structure",
    "browser/markdown",
    "browser/run-path",
    "pi/export",
    "render/diagram",
    "render/run-scene",
    "render/text",
    "analysis/decisions",
    "analysis/iterations",
    "render/routes",
    "render/geometry",
    "render/control",
    "layout",
    "document",
    "browser/client",
    "browser/canvas",
    "browser/inspector",
    "sessions",
    "projection",
    "run/evidence",
    "server",
    "run/lifecycle",
    "pi/surface",
  ].map((module) => ({
    module: `extensions/workflows/visualizer/${module}.ts`,
    owner: "extensions/workflows",
    facade: "extensions/workflows/visualizer/index.ts",
    reason: "Workflow previews and run-qualified evidence reads share one viewer boundary.",
  })),
  ...["skills-fs", "skills-destinations"].map((module) => ({
    module: `extensions/workflows/command/skill-doctor/${module}.ts`,
    owner: "extensions/workflows",
    facade: "extensions/workflows/command/skills.ts",
    reason: "The workflow skill installer owns physical destinations, staged writes and rollback.",
  })),
  {
    module: "extensions/agents/side-chat/session.ts",
    owner: "extensions/agents",
    facade: "extensions/agents/side-chat/chat.ts",
    reason: "The temporary Pi conversation belongs to its parent chat and must never be launched as an agent.",
  },
  {
    module: "extensions/agents/fleet/command-center/model.ts",
    owner: "extensions/agents",
    facade: "extensions/agents/fleet/command-center/center.ts",
    reason: "Repository hints and activity rows are Command Center presentation, not runtime launch authority.",
  },
  {
    module: "extensions/model/selector/options.ts",
    owner: "extensions/model",
    facade: "extensions/model/index.ts",
    reason: "Selector choices and capability labels are model-extension presentation, not shared routing policy.",
  },
  {
    module: "extensions/workflows/runtime/workflow-input.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/runtime/workflow-runtime.ts",
    reason: "Input admission and serialized JSON identity belong to workflows; other features consume the DSL facade.",
  },
  ...(
    [
      ["structured", "static schema decoding and shape facts are internal source proofs, not an evaluation API."],
      ["structured-rules", "bounded structured value uses belong to the source-check diagnostic boundary."],
      ["provenance-query", "binding-model queries are internal facts consumed by source diagnostics."],
      [
        "agent-options",
        "static agent-option policy is internal; consumers use the diagnostic-producing source-check facade.",
      ],
    ] as const
  ).map(([module, reason]) => ({
    module: `extensions/workflows/source/workflow-source-${module}.ts`,
    owner: "extensions/workflows",
    facade: "extensions/workflows/tool/workflow-source-shape.ts",
    reason,
  })),
  {
    module: "extensions/workflows/runtime/structured-results/types.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/runtime/workflow-runtime.ts",
    reason: "schema-derived readonly outputs are exported through the public WorkflowDsl type owner.",
  },
  {
    module: "extensions/workflows/source/profiles/workflow-source-dataflow.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/tool/workflow-source-check-tool.ts",
    reason:
      "Dataflow source policy is internal to workflow authoring and runtime admission; other features use source diagnostics.",
  },
  {
    module: "extensions/workflows/source/profiles/workflow-source-profile.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/catalog/workflow-meta.ts",
    reason:
      "Full-source profile/module and shared phase/label policy belongs to workflows; catalog consumers use its public metadata projection.",
  },
  {
    module: "extensions/workflows/runtime/structured-results/source-coverage.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/runtime/workflow-script-identity.ts",
    reason: "v4 closure coverage is an internal AST policy; callers use the script identity assessment.",
  },
  {
    module: "extensions/workflows/runtime/workflow-workspace-state.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_LOCATION_FACADE,
    reason:
      "workspace checkpoints and navigation consume the opaque workflow lease; other features consume them only through the stable location facade.",
  },
  {
    module: "extensions/workflows/runtime/location-state/workflow-location-lease.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_LOCATION_FACADE,
    reason:
      "native workspace writer fencing is a workflow-runtime authority; other features consume only the stable location facade.",
  },
  {
    module: "extensions/workflows/runtime/location-state/workflow-lease-evidence.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_LOCATION_FACADE,
    reason:
      "same-host liveness and terminal-result force proof are internal lease policy, not cross-feature run evidence APIs.",
  },
  {
    module: "extensions/workflows/runtime/location-state/workflow-state-files.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_LOCATION_FACADE,
    reason:
      "symlink-safe state file primitives serve only workflow lease/checkpoint owners and are not a shared filesystem layer.",
  },
  {
    module: "extensions/workflows/runtime/location-state/workflow-child-task.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_AGENT_BRIDGE_FACADE,
    reason:
      "the actual execution-cwd note in a child's task text is composed by the agent bridge when it spawns the child; any other reader reaches the composer and its prompt separator through the bridge's re-export.",
  },
  {
    module: "extensions/workflows/runtime/workflow-journal.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the journal owns run layout and append/write operations; outside consumers receive only the read operations exposed by the workflow facade.",
  },
  {
    module: "extensions/workflows/runtime/workflow-journal-format.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the strict line codec decides what counts as readable run evidence, so validating a persisted line outside the feature reads a run around the facade; the line TYPES stay reachable through workflow-runtime.ts, which re-exports them.",
  },
  {
    module: "extensions/workflows/runtime/workflow-result.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module both writes the persisted result envelope and decides, on readback, which stored fields still count as readable run evidence; the run-local result PATH stays reachable through the workflow facade.",
  },
  {
    module: "extensions/workflows/runtime/workflow-run-snapshot.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module decides whether the bytes a run actually executed are still provable (ready/legacy/missing/unreadable/invalid/tampered), so verifying a snapshot outside the feature reads a run around the facade.",
  },
  {
    module: "extensions/workflows/runtime/workflow-run-resume.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module reads a stopped run's persisted authority — result envelope, launch binding, retained snapshot, replay log — and decides whether it may be continued, so resuming a run from outside the feature would judge that evidence around the facade.",
  },
  {
    module: "extensions/workflows/runtime/workflow-run-admission.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the ordered admission reads the same persisted authority to decide which workspace a launch may write and then WRITES the launch binding a later resume trusts, so admitting a run from outside the feature would mint that authority around the facade.",
  },
  {
    module: "extensions/workflows/runtime/workflow-live.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module owns the process-global live-executions registry and the journal-to-live-row projection; outside consumers get only row-id reads through the workflow facade.",
  },
];

// ---------------------------------------------------------------------------
// Pure modules (rule 7)
// ---------------------------------------------------------------------------

interface PureModuleEntry {
  readonly module: string;
  readonly reason: string;
}

/** Host-bound builtins a declared pure module may not reach through value imports. */
export const PURE_MODULE_FORBIDDEN_BUILTINS: ReadonlySet<string> = new Set([
  "node:fs",
  "node:fs/promises",
  "node:child_process",
  "node:path",
  "node:os",
  "node:process",
]);

/**
 * Modules whose purity claim is load-bearing, and the reason it is.
 *
 * `workflow-journal-format.ts` is deliberately absent: its codec checks run ids and artifact
 * names against `workflow-run-layout.ts`, which reaches `node:fs`, exactly as
 * `workflow-artifact-format.ts` does. Every specifier the DSL core imports from it is
 * type-only, so the `workflow-runtime.ts` entry below still proves the core's value closure.
 *
 * `workflow-execution-state.ts` (the run's one counter, leaf gate and deadline) and
 * `workflow-groups.ts` (`parallel()`/`pipeline()`) are likewise absent and need no entry of
 * their own: the core value-imports both, and rule 7 walks the closure transitively, so the
 * `workflow-runtime.ts` entry already holds them to the same `node:fs`-free proof.
 *
 * The four owners of ONE agent call are in that same closure for the same reason:
 * `workflow-agent-contract.ts` (the shared request/result/options vocabulary and the typed
 * refusals), `workflow-agent-call.ts` (the logical call — ordinal, slot claim, canonical
 * key, replay envelope, transport retry), `workflow-agent-attempt.ts` (ONE physical
 * child — invocation charge, `callId`, leaf permit, journal pair, evidence adoption) and
 * `workflow-agent-output.ts` (the result-mode half — plain/report/`choice` dispatch, the
 * named refusal of every removed shaped-result option, acceptance from the confirmed
 * `workflow_return` receipt, the choice decision projection). The core value-imports the
 * call, the attempt and the output owner; all three value-import the contract, and the
 * output owner reaches `workflow-return.ts`, which is already fs-free. `workflow-agent-bridge.ts`
 * reads the contract directly rather than the core — so the host side of a call never
 * pulls the DSL composition root in behind it.
 *
 * `workflow-fusion.ts` is in that same closure and needs no entry of its own for the same
 * reason: the core value-imports it, and rule 7 walks the closure transitively. A Fusion
 * panel is a COMPOSITION of ordinary `agent()` calls — it value-imports the contract, the
 * result-mode owner and `workflow-execution-state.ts`, all already proven fs-free here,
 * and it reaches the artifact store, the replay controller and the group scheduler only as
 * types or as injected ports, so nothing durable enters behind it. The host `/fusion`
 * surface is the other direction: `fusion/config.ts` and `fusion/runner.ts` read the Fusion
 * vocabulary from that module and the run machinery from their own fs-bound imports, so the
 * DSL owner never pulls a host module in behind it. Nothing outside `extensions/workflows/`
 * reaches it, so no cross-feature facade rule applies.
 */
export const PURE_MODULES: readonly PureModuleEntry[] = [
  {
    module: "extensions/workflows/runtime/workflow-input.ts",
    reason: "Root, inline and saved inputs reuse one JSON/schema mechanism without filesystem or execution policy.",
  },
  {
    module: "extensions/workflows/runtime/workflow-runtime.ts",
    reason:
      "the DSL core reaches agents only through an injected runner, so it stays host-agnostic and unit-testable in isolation.",
  },
  {
    module: "extensions/workflows/runtime/workflow-handoff-contract.ts",
    reason:
      "operator handoff declarations are normalized inside that core, so the declaration half stays separable from the durable envelope and claim sidecar in workflow-handoff.ts.",
  },
  {
    module: "extensions/workflows/operator/progress-render.ts",
    reason:
      "the read-only half of the progress surface — layout, rail, stage frontier, roster clamping — is decided from plain inputs, so it stays separable from the subscriptions, timers and viewport reservation in progress-widget.ts.",
  },
  {
    module: "extensions/workflows/runtime/workflow-outcome.ts",
    reason:
      "what a result means — JSON detachment, disposition and classification — is decided inside that core, so it stays separable from result.json persistence in workflow-result.ts.",
  },
  {
    module: "extensions/agents/sessions/model.ts",
    reason:
      "session list filtering, sorting, identity retention and preview layout stay pure and host-agnostic without filesystem I/O.",
  },
];

// ---------------------------------------------------------------------------
// Process-global registries (rule 4)
// ---------------------------------------------------------------------------

interface RegistryEntry {
  readonly symbol: string;
  readonly owner: string;
}

/** Symbol string -> the one executable module allowed to name it. */
export const REGISTRIES: readonly RegistryEntry[] = [
  { symbol: "locus-pi.activity-store.v1", owner: "extensions/_shared/agent-runtime/activity-store.ts" },
  { symbol: "locus-pi.agent-live-store.v6", owner: "extensions/_shared/agent-runtime/agent-live-store.ts" },
  { symbol: "locus-pi.workflow-live-executions.v1", owner: "extensions/workflows/runtime/workflow-live.ts" },
  { symbol: "locus-pi.workflow-sdk-executions.v1", owner: "extensions/workflows/runtime/workflow-live.ts" },
  { symbol: "locus-pi.fleet-menu-state.v3", owner: "extensions/_shared/agent-runtime/fleet-menu.ts" },
  { symbol: "locus-pi.fleet-viewed-row.v1", owner: "extensions/_shared/agent-runtime/fleet-menu.ts" },
  { symbol: "locus-pi.command-ui-lifecycle.v7", owner: "extensions/_shared/operator/command-ui.ts" },
  { symbol: "locus-pi.operator-status.v1", owner: "extensions/_shared/operator/operator-status.ts" },
  { symbol: "locus-pi.workflow-background-runs.v1", owner: "extensions/workflows/run/background-run-registry.ts" },
  { symbol: "locus-pi.active-agent-session-viewers.v1", owner: "extensions/agents/fleet/session-viewer.ts" },
  { symbol: "locus-pi.viewer-external-rows.v1", owner: "extensions/_shared/operator/viewer-geometry.ts" },
];

// ---------------------------------------------------------------------------
// Non-symbol mutable module state (rule 5)
// ---------------------------------------------------------------------------

export interface MutableStateEntry {
  readonly file: string;
  readonly binding: string;
  readonly note: string;
}

/** Plain mutable module bindings whose process semantics require an explicit owner. */
export const MUTABLE_MODULE_STATE: readonly MutableStateEntry[] = [
  {
    file: "extensions/agents/catalog/catalog.ts",
    binding: "agentCatalog",
    note: "the resolved agent catalog; agents/catalog/catalog.ts#refreshAgents is the only writer and rebuilds it from disk on every discovery pass.",
  },
  {
    file: "extensions/ast-structural-edit/ast-engine.ts",
    binding: "pythonRegistered",
    note: "a module-level guard for one-shot ast-grep dynamic language registration.",
  },
];
