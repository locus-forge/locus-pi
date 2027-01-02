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
    "render/profile",
    "render/scheduler",
    "safe-output",
  ],
  operator: [
    "command-ui",
    "command-ui/admission",
    "widget-render",
    "operator-ui",
    "operator-status",
    "input/operator-input",
    "operator-interaction",
    "input/operator-keys",
    "input/operator-question",
    "operator-notify",
    "viewer-geometry",
  ],
  /** `runtime-capabilities` constructs and reports on the session store, so runtime owns it.
   *  `long-timer` is pure `setTimeout` arithmetic with no host binding at all, and both the
   *  agent host and the workflow runtime arm deadlines through it, so it sits at the lowest
   *  layer either of them can reach. */
  runtime: [
    "background-run-registry",
    "session-core",
    "artifacts",
    "event-bus",
    "runtime-capabilities",
    "long-timer",
    "execution/execution-budget",
    "execution/execution-scheduler",
    "execution/execution-state",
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
    "prompt/agent-context-extras",
    "outcomes/agent-evidence-evaluator",
    "prompt/agent-execution-prompt",
    /** The closed failure-cause list is value-imported by workflow runtime; keep this module import-free. */
    "outcomes/agent-failure-cause",
    "ui/live-panel",
    "ui/status-line-render",
    "agent-live-store",
    "activity-store",
    "ui/live-transcript",
    "agent-names",
    "agent-read-only-policy",
    "read-only/git-read-policy",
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
    "ui/fleet-menu",
    "ui/fleet-progress",
    "ui/tool-card-primitives",
  ],
};

// ---------------------------------------------------------------------------
// Feature-internal facade (rule 6)
// ---------------------------------------------------------------------------

const WORKFLOW_READ_FACADE = "extensions/workflows/run/run-read.ts";
/** Rule 8 grants access to one exact target, never its directory or its siblings. */
export const ALLOWED_CROSS_FEATURE_IMPORTS = [{ from: "extensions/agents", target: WORKFLOW_READ_FACADE }] as const;

const WORKFLOW_LOCATION_FACADE = "extensions/workflows/runtime/workflow-output.ts";
const WORKFLOW_AGENT_BRIDGE_FACADE = "extensions/workflows/runtime/agent/bridge.ts";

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
    "run/outcome",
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
    module: "extensions/workflows/runtime/scripts/input-identity.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason: "Durable launch identities belong to workflow persistence and stay outside inline input validation.",
  },
  {
    module: "extensions/workflows/runtime/dsl/input.ts",
    owner: "extensions/workflows",
    facade: "extensions/workflows/runtime/workflow-runtime.ts",
    reason: "Input admission and serialized JSON identity belong to workflows; other features consume the DSL facade.",
  },
  ...(
    [
      [
        "workflow-source-structured",
        "static schema decoding and shape facts are internal source proofs, not an evaluation API.",
      ],
      [
        "workflow-source-structured-rules",
        "bounded structured value uses belong to the source-check diagnostic boundary.",
      ],
      ["provenance/query", "binding-model queries are internal facts consumed by source diagnostics."],
      [
        "workflow-source-agent-options",
        "static agent-option policy is internal; consumers use the diagnostic-producing source-check facade.",
      ],
    ] as const
  ).map(([module, reason]) => ({
    module: `extensions/workflows/source/${module}.ts`,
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
    facade: "extensions/workflows/runtime/scripts/script-identity.ts",
    reason: "v4 closure coverage is an internal AST policy; callers use the script identity assessment.",
  },
  {
    module: "extensions/workflows/runtime/location-state/workspace-state.ts",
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
    module: "extensions/workflows/runtime/records/journal.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the journal owns run layout and append/write operations; outside consumers receive only the read operations exposed by the workflow facade.",
  },
  {
    module: "extensions/workflows/runtime/records/journal-format.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the strict line codec decides what counts as readable run evidence, so validating a persisted line outside the feature reads a run around the facade; the line TYPES stay reachable through workflow-runtime.ts, which re-exports them.",
  },
  {
    module: "extensions/workflows/runtime/records/result.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module both writes the persisted result envelope and decides, on readback, which stored fields still count as readable run evidence; the run-local result PATH stays reachable through the workflow facade.",
  },
  {
    module: "extensions/workflows/runtime/lifecycle/run-snapshot.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module decides whether the bytes a run actually executed are still provable (ready/legacy/missing/unreadable/invalid/tampered), so verifying a snapshot outside the feature reads a run around the facade.",
  },
  {
    module: "extensions/workflows/runtime/lifecycle/run-resume.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "this module reads a stopped run's persisted authority — result envelope, launch binding, retained snapshot, replay log — and decides whether it may be continued, so resuming a run from outside the feature would judge that evidence around the facade.",
  },
  {
    module: "extensions/workflows/runtime/lifecycle/run-admission.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "the ordered admission reads the same persisted authority to decide which workspace a launch may write and then WRITES the launch binding a later resume trusts, so admitting a run from outside the feature would mint that authority around the facade.",
  },
  {
    module: "extensions/workflows/runtime/lifecycle/host-crash-guard.ts",
    owner: "extensions/workflows",
    facade: WORKFLOW_READ_FACADE,
    reason:
      "out-of-band crash draining and lease retention belong to the workflow runner lifecycle; outside consumers only read workflow state through the facade.",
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
  readonly allowedBareImports: readonly string[];
  readonly reason: string;
}

// Rule 7 follows value imports transitively through DSL calls, groups and Fusion.
// Journal and artifact formats reach the filesystem and may enter the core as types only.
export const PURE_MODULES: readonly PureModuleEntry[] = [
  {
    module: "extensions/workflows/runtime/dsl/input.ts",
    allowedBareImports: ["typebox/compile"],
    reason: "Root, inline and saved inputs reuse one JSON/schema mechanism without filesystem or execution policy.",
  },
  {
    module: "extensions/workflows/runtime/workflow-runtime.ts",
    allowedBareImports: ["typebox/compile", "node:async_hooks"],
    reason:
      "the DSL core reaches agents only through an injected runner, so it stays host-agnostic and unit-testable in isolation.",
  },
  {
    module: "extensions/workflows/runtime/outcome/handoff-contract.ts",
    allowedBareImports: [],
    reason:
      "operator handoff declarations are normalized inside that core, so the declaration half stays separable from the durable envelope and claim sidecar in outcome/handoff.ts.",
  },
  {
    module: "extensions/workflows/operator/progress-render.ts",
    allowedBareImports: ["@earendil-works/pi-tui"],
    reason:
      "the read-only half of the progress surface — layout, rail, stage frontier, roster clamping — is decided from plain inputs, so it stays separable from the subscriptions, timers and viewport reservation in progress-widget.ts.",
  },
  {
    module: "extensions/workflows/runtime/outcome/disposition.ts",
    allowedBareImports: [],
    reason:
      "what a result means — JSON detachment, disposition and classification — is decided inside that core, so it stays separable from result.json persistence in records/result.ts.",
  },
  {
    module: "extensions/agents/sessions/model.ts",
    allowedBareImports: ["@earendil-works/pi-tui"],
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
  { symbol: "locus-pi.fleet-menu-state.v3", owner: "extensions/_shared/agent-runtime/ui/fleet-menu.ts" },
  { symbol: "locus-pi.fleet-viewed-row.v1", owner: "extensions/_shared/agent-runtime/ui/fleet-menu.ts" },
  { symbol: "locus-pi.command-ui-lifecycle.v7", owner: "extensions/_shared/operator/command-ui.ts" },
  { symbol: "locus-pi.operator-status.v1", owner: "extensions/_shared/operator/operator-status.ts" },
  { symbol: "locus-pi.workflow-background-runs.v1", owner: "extensions/_shared/runtime/background-run-registry.ts" },
  { symbol: "locus-pi.active-agent-session-viewers.v1", owner: "extensions/agents/fleet/session-viewer.ts" },
  { symbol: "locus-pi.viewer-external-rows.v1", owner: "extensions/_shared/operator/viewer-geometry.ts" },
];

// ---------------------------------------------------------------------------
// Non-symbol mutable module state (rule 5)
// ---------------------------------------------------------------------------

export interface MutableStateEntry {
  readonly file: string;
  readonly binding: string;
  readonly scope: "module" | "process";
  readonly note: string;
}

/** Plain mutable module bindings whose process semantics require an explicit owner. */
export const MUTABLE_MODULE_STATE: readonly MutableStateEntry[] = [
  {
    file: "extensions/_shared/agent-runtime/ui/live-panel.ts",
    binding: "AGENT_LIVE_TREE_LAYOUT",
    scope: "module",
    note: "Weakly associates rendered tree positions with live row objects.",
  },
  {
    file: "extensions/_shared/operator/operator-interaction.ts",
    binding: "queuesByOwner",
    scope: "module",
    note: "Serializes inline interactions per UI owner and channel.",
  },
  {
    file: "extensions/_shared/runtime/event-bus.ts",
    binding: "events",
    scope: "module",
    note: "Buffers recent development events until eviction or reset.",
  },
  {
    file: "extensions/agents/catalog/catalog.ts",
    binding: "agentCatalog",
    scope: "module",
    note: "refreshAgents rebuilds the resolved agent catalog from disk.",
  },
  {
    file: "extensions/agents/fleet/screens/interrupt-guard.ts",
    binding: "guardByUi",
    scope: "module",
    note: "Replaces the previous interrupt subscription for each UI.",
  },
  {
    file: "extensions/agents/run/run-launcher.ts",
    binding: "agentRunSeq",
    scope: "module",
    note: "Allocates distinct live row suffixes for task and slash launches.",
  },
  {
    file: "extensions/agents/run/run-launcher.ts",
    binding: "commandRuns",
    scope: "module",
    note: "Tracks launches through preflight so shutdown can abort and await them.",
  },
  {
    file: "extensions/ast-structural-edit/ast-engine.ts",
    binding: "previews",
    scope: "module",
    note: "Keeps structural edit previews until application or discard.",
  },
  {
    file: "extensions/ast-structural-edit/ast-engine.ts",
    binding: "pythonRegistered",
    scope: "module",
    note: "Guards one-time ast-grep Python registration in this module instance.",
  },
  {
    file: "extensions/workflows/runtime/agent/ask-tool.ts",
    binding: "liveAskQueues",
    scope: "process",
    note: "Serializes live child questions per UI owner for the single host editor slot.",
  },
  {
    file: "extensions/workflows/runtime/lifecycle/host-crash-guard.ts",
    binding: "activeRuns",
    scope: "process",
    note: "Routes process errors to active runs and removes listeners after the last run.",
  },
];
