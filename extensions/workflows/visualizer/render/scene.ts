import type { GraphNode } from "../graph.js";

export interface DisplayChoice {
  id: string;
  label: string;
  chosen?: boolean;
}

export interface DisplayChildDisposition {
  name: string;
  status: string;
  note?: string;
}

export interface DisplayCardNode {
  type: "card";
  id: string;
  kind: GraphNode["kind"];
  eyebrow: string;
  title: string;
  stage?: string;
  stageNodeId?: string;
  subworkflow?: string;
  wrapperId?: string;
  aliasIds?: string[];
  status?: string;
  statusLabel?: string;
  childDisposition?: DisplayChildDisposition;
  detail: string;
  choices?: DisplayChoice[];
  compact?: boolean;
  terminates?: boolean;
  exitKind?: "return" | "throw" | "break" | "continue" | "switch-break";
}

export interface DisplayFrameNode {
  type: "frame";
  frameKind: "workflow" | "pipeline" | "loop";
  id: string;
  title: string;
  subtitle?: string;
  stage?: string;
  stageNodeId?: string;
  status?: string;
  steps: DisplayNode[];
  stepLabels?: Array<string | undefined>;
  terminates?: boolean;
}

export interface DisplayParallelNode {
  type: "parallel";
  id: string;
  title: string;
  stage?: string;
  stageNodeId?: string;
  status?: string;
  lanes: Array<{ label?: string; steps: DisplayNode[] }>;
  terminates?: boolean;
}

export interface DisplayBranchNode {
  type: "branch";
  branchKind: "if" | "switch";
  id: string;
  title: string;
  stage?: string;
  stageNodeId?: string;
  status?: string;
  lanes: Array<{ label: string; routeId?: string; routeStatus?: string; steps: DisplayNode[] }>;
  terminates?: boolean;
  hasSwitchBreak?: boolean;
}

export type DisplayNode = DisplayCardNode | DisplayFrameNode | DisplayParallelNode | DisplayBranchNode;

interface SequenceContext {
  allowFoldTrailingReturn: boolean;
  breakTarget?: "switch" | "loop";
  atSwitchCaseEnd?: boolean;
}

const EXIT_KINDS = new Set<GraphNode["kind"]>(["return", "throw", "break", "continue"]);
const OVERRIDING_WRAPPER_STATUSES = new Set(["skipped", "failed", "unavailable", "cancelled", "awaiting_operator"]);
const STATUS_BADGES: Record<string, string> = {
  running: "● running",
  completed: "✓ completed",
  failed: "✕ failed",
  unavailable: "✕ unavailable",
  replayed: "↺ replayed",
  queued: "◌ queued",
  skipped: "↷ skipped",
  cancelled: "⊘ cancelled",
  awaiting_operator: "◐ awaiting operator",
};
const EYEBROWS: Partial<Record<GraphNode["kind"], string>> = {
  agent: "AGENT",
  phase: "STAGE",
  invokeWorkflow: "SUBWORKFLOW",
  awaitOperator: "OPERATOR",
  publishArtifact: "ARTIFACT",
  publishPrimaryArtifact: "ARTIFACT",
  return: "EXIT",
  throw: "EXIT",
  break: "BREAK",
  continue: "CONTINUE",
};

export function resolveCardDisplayStatus(nodeStatus: string | undefined, wrapperStatus?: string): string {
  if (wrapperStatus && OVERRIDING_WRAPPER_STATUSES.has(wrapperStatus)) return wrapperStatus;
  if (wrapperStatus === "running") return nodeStatus === "queued" || nodeStatus === "running" ? nodeStatus : "running";
  if (wrapperStatus === "completed") return nodeStatus || "completed";
  return nodeStatus || wrapperStatus || "";
}

export function displayStatusBadge(status: string): string {
  return STATUS_BADGES[status] ?? status;
}

export function edgeMarkerForStatus(kind: string, status: string): string {
  if (kind === "feedback") return "url(#arrow-feedback)";
  if (status === "running") return "url(#arrow-running)";
  if (status === "completed" || status === "replayed") return "url(#arrow-completed)";
  if (status === "failed" || status === "unavailable") return "url(#arrow-failed)";
  return "url(#arrow)";
}

function containsSwitchBreak(nodes: DisplayNode[]): boolean {
  return nodes.some((node) =>
    node.type === "card"
      ? node.exitKind === "switch-break"
      : node.type === "branch"
        ? node.branchKind !== "switch" && node.lanes.some((lane) => containsSwitchBreak(lane.steps))
        : node.type === "parallel"
          ? node.lanes.some((lane) => containsSwitchBreak(lane.steps))
          : containsSwitchBreak(node.steps),
  );
}

function shortChildName(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/gu, "");
  const parts = trimmed
    .replace(/\.workflow\.mjs$/u, "")
    .split("/")
    .filter((p) => p && p !== "." && p !== "..");
  return parts.at(-1) ?? trimmed;
}
function humanizeChildName(raw: string): string {
  const base = shortChildName(raw).replace(/[-_]+/gu, " ").trim();
  return base ? base[0]!.toUpperCase() + base.slice(1) : raw;
}
function cleanRouteLabel(raw: string): string {
  const trimmed = raw.trim();
  return /^["']([^"']+)["']$/u.exec(trimmed)?.[1] ?? trimmed;
}
function summarizeExitTitle(node: GraphNode): string {
  if (node.kind !== "return") return node.title;
  const raw = node.title.trim();
  const statusMatch = /\bstatus\s*:\s*["']([^"']+)["']/u.exec(raw);
  const reasonMatch = /\b(?:reason|summary)\s*:\s*["']([^"']+)["']/u.exec(raw);
  if (statusMatch && reasonMatch) return `${statusMatch[1]} · ${reasonMatch[1]}`;
  return (
    reasonMatch?.[1] ??
    (statusMatch ? `return ${statusMatch[1]}` : raw.replace(/^return\s+/u, "").replace(/;\s*$/u, "") || "return")
  );
}
function isFailureReturn(node: GraphNode): boolean {
  return (
    node.kind === "return" &&
    (/\bok\s*:\s*false\b/u.test(node.title) || /\bstatus\s*:\s*["'](?:failed|blocked|incomplete)["']/u.test(node.title))
  );
}
function cleanDisplayTitle(raw: string): string {
  const trimmed = raw.trim();
  return /^`([\s\S]+)`$/u.exec(trimmed)?.[1]!.trim() ?? trimmed;
}
function cleanBranchCondition(raw: string): string {
  const trimmed = raw.replace(/\s+/gu, " ").trim();
  return trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
}
function compactLoopCondition(raw: string): string {
  return raw
    .replace(/\(\s+/gu, "(")
    .replace(/\s+\)/gu, ")")
    .replace(/\s*;\s*/gu, "; ")
    .replace(/\s+/gu, " ")
    .trim();
}
function buildAgentDetail(node: GraphNode, extra?: string): string {
  const role = node.options?.modelRole ?? node.options?.model;
  const thinking = node.options?.thinking;
  const model =
    typeof role === "string" && typeof thinking === "string" && !role.includes(":")
      ? `${role}:${thinking}`
      : typeof role === "string"
        ? role
        : undefined;
  return [extra, model, node.badge].filter(Boolean).join(" · ");
}
function peelRoute(rawLane: GraphNode[], requireTail: boolean): { route?: GraphNode; rest: GraphNode[] } {
  if (rawLane[0]?.kind === "route" && (!requireTail || rawLane.length > 1)) {
    return { route: rawLane[0], rest: rawLane.slice(1) };
  }
  return { rest: rawLane };
}

function makeCard(
  node: GraphNode,
  overrides: { title?: string; detail?: string; compact?: boolean } = {},
): DisplayCardNode {
  const isExit = EXIT_KINDS.has(node.kind);
  const choices: DisplayChoice[] | undefined =
    node.kind === "agent" && Array.isArray(node.options?.choice)
      ? node.lanes
          .flat()
          .filter((child) => child.kind === "route")
          .map((route) => ({
            id: route.id,
            label: route.title,
            ...(route.status === "completed" ? { chosen: true } : {}),
          }))
      : undefined;
  const detail =
    overrides.detail ??
    (node.kind === "agent"
      ? buildAgentDetail(node)
      : [
          node.badge,
          node.label && node.label !== node.title ? node.label : undefined,
          node.options?.concurrency ? `×${node.options.concurrency}` : undefined,
        ]
          .filter(Boolean)
          .join(" · "));
  const compact =
    overrides.compact ??
    (node.kind === "phase" ||
      node.kind === "invokeWorkflow" ||
      node.kind === "publishArtifact" ||
      node.kind === "publishPrimaryArtifact" ||
      isExit);
  const exitKind = isExit ? (node.kind as NonNullable<DisplayCardNode["exitKind"]>) : undefined;
  const status = resolveCardDisplayStatus(node.status);
  return {
    type: "card",
    id: node.id,
    kind: node.kind,
    eyebrow: EYEBROWS[node.kind] ?? node.kind.toUpperCase(),
    title: overrides.title ?? (isExit ? summarizeExitTitle(node) : cleanDisplayTitle(node.title)),
    ...(status ? { status, statusLabel: displayStatusBadge(status) } : {}),
    detail,
    ...(choices && choices.length ? { choices } : {}),
    ...(compact ? { compact: true } : {}),
    ...(exitKind ? { terminates: true, exitKind } : {}),
  };
}

function attachStage(target: DisplayNode, phase: GraphNode): void {
  target.stage = phase.title;
  target.stageNodeId = phase.id;
  if (target.type === "parallel") {
    const suffix = `${target.lanes.length} parallel ${target.lanes.length === 1 ? "branch" : "branches"}`;
    const concurrency = /\s·\s×\d+$/u.exec(target.title)?.[0] ?? "";
    target.title = `${phase.title} · ${suffix}${concurrency}`;
  } else if (target.type === "frame") {
    if (!target.title.startsWith(phase.title + " · ")) target.title = `${phase.title} · ${target.title}`;
  }
}

function projectNode(node: GraphNode, ctx: SequenceContext, isLast = false): DisplayNode {
  if (node.kind === "invokeWorkflow") {
    const childName = shortChildName(node.child ?? node.key ?? node.title);
    const nonEmptyLanes = node.lanes.filter((lane) => lane.length > 0);
    if (nonEmptyLanes.length === 0) {
      const detail = [node.key && node.key !== node.child ? node.key : undefined, node.badge]
        .filter(Boolean)
        .join(" · ");
      return makeCard(node, {
        title: childName || node.title,
        detail,
        compact: true,
      });
    }
    const inner = nonEmptyLanes.flatMap((lane) => projectSequence(lane, { allowFoldTrailingReturn: true }));
    if (nonEmptyLanes.length === 1 && inner.length === 1 && inner[0]!.type === "card" && inner[0]!.kind === "agent") {
      const innerCard = inner[0]!;
      const subworkflow = `workflow · ${childName}`;
      const title =
        innerCard.title === "agent" || !innerCard.title.trim() ? humanizeChildName(childName) : innerCard.title;
      const resolvedStatus = resolveCardDisplayStatus(innerCard.status, node.status);
      const childDisposition: DisplayChildDisposition | undefined = node.status
        ? {
            name: childName || node.key || node.title,
            status: node.status,
            ...(node.status === "skipped" ? { note: "reused prior run" } : {}),
          }
        : undefined;
      const badgeNote =
        node.badge &&
        node.badge !== childName &&
        node.badge !== node.status &&
        (!node.status || !node.badge.endsWith(`· ${node.status}`))
          ? node.badge
          : undefined;
      const detail = [subworkflow, innerCard.detail, badgeNote].filter(Boolean).join(" · ");
      return {
        ...innerCard,
        title,
        subworkflow,
        wrapperId: node.id,
        aliasIds: [node.id],
        ...(resolvedStatus ? { status: resolvedStatus, statusLabel: displayStatusBadge(resolvedStatus) } : {}),
        ...(childDisposition ? { childDisposition } : {}),
        detail,
      };
    }
    return {
      type: "frame",
      frameKind: "workflow",
      id: node.id,
      title: `workflow · ${childName}`,
      ...(node.badge ? { subtitle: node.badge } : {}),
      ...(node.status ? { status: node.status } : {}),
      steps: inner,
      terminates: inner.length > 0 && inner.at(-1)?.terminates === true,
    };
  }

  if (node.kind === "parallel") {
    const concurrency = node.options?.concurrency ? ` · ×${node.options.concurrency}` : "";
    const lanes = node.lanes.map((rawLane) => {
      const { route, rest } = peelRoute(rawLane, true);
      const steps = projectSequence(rest, { allowFoldTrailingReturn: true });
      return { ...(route ? { label: cleanRouteLabel(route.title) } : {}), steps };
    });
    const suffix = `${lanes.length} parallel ${lanes.length === 1 ? "branch" : "branches"}`;
    const base = node.title && node.title !== "parallel" ? `${node.title} · ${suffix}` : suffix;
    return {
      type: "parallel",
      id: node.id,
      title: base + concurrency,
      ...(node.status ? { status: node.status } : {}),
      lanes,
      terminates: lanes.length > 0 && lanes.every((lane) => lane.steps.length > 0 && lane.steps.at(-1)?.terminates),
    };
  }

  if (node.kind === "pipeline") {
    const concurrency = node.options?.concurrency ? ` · ×${node.options.concurrency}` : "";
    const steps: DisplayNode[] = [];
    const stepLabels: Array<string | undefined> = [];
    node.lanes.forEach((rawStage, index) => {
      const { route, rest } = peelRoute(rawStage, true);
      const label = route ? cleanRouteLabel(route.title) : node.lanes.length > 1 ? `stage ${index + 1}` : undefined;
      projectSequence(rest, { allowFoldTrailingReturn: true }).forEach((step, stepIndex) => {
        steps.push(step);
        stepLabels.push(stepIndex === 0 ? label : undefined);
      });
    });
    return {
      type: "frame",
      frameKind: "pipeline",
      id: node.id,
      title: `Pipeline${concurrency}`,
      ...(node.status ? { status: node.status } : {}),
      steps,
      stepLabels,
      terminates: steps.length > 0 && steps.at(-1)?.terminates === true,
    };
  }

  if (node.kind === "loop") {
    const bound = node.options?.bound;
    const cond = compactLoopCondition(node.title);
    const title = bound != null ? `Loop (max ${bound}) · ${cond}` : `Loop · ${cond}`;
    return {
      type: "frame",
      frameKind: "loop",
      id: node.id,
      title,
      ...(node.status ? { status: node.status } : {}),
      steps: projectSequence(node.lanes[0] ?? [], { allowFoldTrailingReturn: false, breakTarget: "loop" }),
      terminates: false,
    };
  }

  if (node.kind === "if" || node.kind === "switch") {
    const laneCtx: SequenceContext =
      node.kind === "switch"
        ? { allowFoldTrailingReturn: false, breakTarget: "switch", atSwitchCaseEnd: true }
        : {
            allowFoldTrailingReturn: false,
            ...(ctx.breakTarget ? { breakTarget: ctx.breakTarget } : {}),
            ...(ctx.atSwitchCaseEnd && isLast ? { atSwitchCaseEnd: true } : {}),
          };
    const lanes = node.lanes.map((rawLane, index) => {
      const { route, rest } = peelRoute(rawLane, false);
      const label = route
        ? cleanRouteLabel(route.title)
        : node.kind === "if"
          ? index === 0
            ? "Yes"
            : "No"
          : "default";
      const steps = projectSequence(rest, laneCtx);
      return {
        label,
        ...(route ? { routeId: route.id } : {}),
        ...(route?.status ? { routeStatus: route.status } : {}),
        steps,
      };
    });
    const hasSwitchBreak = node.kind === "switch" && lanes.some((lane) => containsSwitchBreak(lane.steps));
    return {
      type: "branch",
      branchKind: node.kind,
      id: node.id,
      title: cleanBranchCondition(node.title),
      ...(node.status ? { status: node.status } : {}),
      lanes,
      ...(hasSwitchBreak ? { hasSwitchBreak: true } : {}),
      terminates:
        !hasSwitchBreak &&
        lanes.length > 0 &&
        lanes.every((lane) => lane.steps.length > 0 && lane.steps.at(-1)?.terminates),
    };
  }

  return makeCard(node);
}

export function projectSequence(nodes: GraphNode[], ctx: SequenceContext): DisplayNode[] {
  const trimmed = nodes.filter((node) => node.kind !== "helpers");
  if (
    ctx.allowFoldTrailingReturn &&
    trimmed.length > 1 &&
    trimmed.at(-1)?.kind === "return" &&
    !isFailureReturn(trimmed.at(-1)!)
  ) {
    trimmed.pop();
  }
  const out: DisplayNode[] = [];
  let pendingPhase: GraphNode | undefined;
  const emit = (item: DisplayNode) => {
    if (pendingPhase) {
      attachStage(item, pendingPhase);
      pendingPhase = undefined;
    }
    out.push(item);
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const current = trimmed[i]!;
    if (current.kind === "phase") {
      if (pendingPhase) out.push(makeCard(pendingPhase));
      pendingPhase = current;
      continue;
    }
    if (current.kind === "break") {
      const target = (current.options?.target as "switch" | "loop" | undefined) ?? ctx.breakTarget;
      if (target === "switch") {
        if (ctx.atSwitchCaseEnd && i === trimmed.length - 1) continue;
        const card = makeCard(current, { title: "exit switch", compact: true });
        card.exitKind = "switch-break";
        card.terminates = true;
        emit(card);
        continue;
      }
    }
    const previous = out.at(-1);
    if (
      current.kind === "return" &&
      current.title === "return" &&
      previous?.type === "card" &&
      (previous.kind === "awaitOperator" ||
        previous.kind === "publishPrimaryArtifact" ||
        previous.kind === "publishArtifact")
    ) {
      previous.terminates = true;
      previous.exitKind = "return";
      continue;
    }
    emit(projectNode(current, ctx, i === trimmed.length - 1));
  }
  if (pendingPhase) out.push(makeCard(pendingPhase));
  return out;
}

export function projectDisplayGraph(nodes: GraphNode[]): DisplayNode[] {
  return projectSequence(nodes, { allowFoldTrailingReturn: true });
}
