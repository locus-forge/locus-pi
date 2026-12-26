import type { GraphNode } from "../graph.js";

export interface DisplayChoice {
  id: string;
  label: string;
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
  detail: string;
  choices?: DisplayChoice[];
  compact?: boolean;
  terminates?: boolean;
  exitKind?: "return" | "throw" | "break" | "continue";
}

export interface DisplayFrameNode {
  type: "frame";
  frameKind: "workflow" | "pipeline" | "loop";
  id: string;
  title: string;
  subtitle?: string;
  stage?: string;
  stageNodeId?: string;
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
  lanes: Array<{ label: string; routeId?: string; steps: DisplayNode[] }>;
  terminates?: boolean;
}

export type DisplayNode = DisplayCardNode | DisplayFrameNode | DisplayParallelNode | DisplayBranchNode;

interface SequenceContext {
  allowFoldTrailingReturn: boolean;
  insideLoop: boolean;
}

const EXIT_KINDS = new Set<GraphNode["kind"]>(["return", "throw", "break", "continue"]);

function shortChildName(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/gu, "");
  const withoutSuffix = trimmed.replace(/\.workflow\.mjs$/u, "");
  const parts = withoutSuffix.split("/").filter((part) => part && part !== "." && part !== "..");
  return parts.at(-1) ?? trimmed;
}

function humanizeChildName(raw: string): string {
  const base = shortChildName(raw).replace(/[-_]+/gu, " ").trim();
  return base ? base[0]!.toUpperCase() + base.slice(1) : raw;
}

function cleanRouteLabel(raw: string): string {
  const trimmed = raw.trim();
  const quoted = /^["']([^"']+)["']$/u.exec(trimmed);
  return quoted ? quoted[1]! : trimmed;
}

function summarizeExitTitle(node: GraphNode): string {
  if (node.kind !== "return") return node.title;
  const raw = node.title.trim();
  const statusMatch = /\bstatus\s*:\s*["']([^"']+)["']/u.exec(raw);
  const reasonMatch = /\b(?:reason|summary)\s*:\s*["']([^"']+)["']/u.exec(raw);
  if (statusMatch && reasonMatch) return `${statusMatch[1]} · ${reasonMatch[1]}`;
  if (reasonMatch) return reasonMatch[1]!;
  if (statusMatch) return `return ${statusMatch[1]}`;
  return raw.replace(/^return\s+/u, "").replace(/;\s*$/u, "") || "return";
}

function isFailureReturn(node: GraphNode): boolean {
  if (node.kind !== "return") return false;
  return (
    /\bok\s*:\s*false\b/u.test(node.title) || /\bstatus\s*:\s*["'](?:failed|blocked|incomplete)["']/u.test(node.title)
  );
}

function cleanDisplayTitle(raw: string): string {
  const trimmed = raw.trim();
  const backtick = /^`([\s\S]+)`$/u.exec(trimmed);
  if (backtick) return backtick[1]!.trim();
  return trimmed;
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
  const modelText =
    typeof role === "string" && typeof thinking === "string" && !role.includes(":")
      ? `${role}:${thinking}`
      : typeof role === "string"
        ? role
        : undefined;
  return [extra, modelText, node.badge].filter(Boolean).join(" · ");
}

function eyebrowFor(kind: GraphNode["kind"]): string {
  switch (kind) {
    case "agent":
      return "AGENT";
    case "phase":
      return "STAGE";
    case "invokeWorkflow":
      return "SUBWORKFLOW";
    case "awaitOperator":
      return "OPERATOR";
    case "publishArtifact":
    case "publishPrimaryArtifact":
      return "ARTIFACT";
    case "return":
    case "throw":
      return "EXIT";
    case "break":
      return "BREAK";
    case "continue":
      return "CONTINUE";
    default:
      return kind.toUpperCase();
  }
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
          .map((route) => ({ id: route.id, label: route.title }))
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
  return {
    type: "card",
    id: node.id,
    kind: node.kind,
    eyebrow: eyebrowFor(node.kind),
    title: overrides.title ?? (isExit ? summarizeExitTitle(node) : cleanDisplayTitle(node.title)),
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

function projectNode(node: GraphNode, ctx: SequenceContext): DisplayNode {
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
    const inner = nonEmptyLanes.flatMap((lane) =>
      projectSequence(lane, { allowFoldTrailingReturn: true, insideLoop: false }),
    );
    if (nonEmptyLanes.length === 1 && inner.length === 1 && inner[0]!.type === "card" && inner[0]!.kind === "agent") {
      const innerCard = inner[0]!;
      const subworkflow = `workflow · ${childName}`;
      const title =
        innerCard.title === "agent" || !innerCard.title.trim() ? humanizeChildName(childName) : innerCard.title;
      const badgeNote = node.badge && node.badge !== childName ? node.badge : undefined;
      const detail = [subworkflow, innerCard.detail, badgeNote].filter(Boolean).join(" · ");
      return {
        ...innerCard,
        title,
        subworkflow,
        wrapperId: node.id,
        detail,
      };
    }
    return {
      type: "frame",
      frameKind: "workflow",
      id: node.id,
      title: `workflow · ${childName}`,
      ...(node.badge ? { subtitle: node.badge } : {}),
      steps: inner,
      terminates: inner.length > 0 && inner.at(-1)?.terminates === true,
    };
  }

  if (node.kind === "parallel") {
    const concurrency = node.options?.concurrency ? ` · ×${node.options.concurrency}` : "";
    const lanes = node.lanes.map((rawLane) => {
      let label: string | undefined;
      let rest = rawLane;
      if (rawLane.length > 1 && rawLane[0]!.kind === "route") {
        label = cleanRouteLabel(rawLane[0]!.title);
        rest = rawLane.slice(1);
      }
      const steps = projectSequence(rest, { allowFoldTrailingReturn: true, insideLoop: false });
      return { ...(label ? { label } : {}), steps };
    });
    const base =
      node.title && node.title !== "parallel"
        ? `${node.title} · ${lanes.length} parallel ${lanes.length === 1 ? "branch" : "branches"}`
        : `${lanes.length} parallel ${lanes.length === 1 ? "branch" : "branches"}`;
    return {
      type: "parallel",
      id: node.id,
      title: base + concurrency,
      lanes,
      terminates: lanes.length > 0 && lanes.every((lane) => lane.steps.length > 0 && lane.steps.at(-1)?.terminates),
    };
  }

  if (node.kind === "pipeline") {
    const concurrency = node.options?.concurrency ? ` · ×${node.options.concurrency}` : "";
    const steps: DisplayNode[] = [];
    const stepLabels: Array<string | undefined> = [];
    node.lanes.forEach((rawStage, index) => {
      let label: string | undefined;
      let rest = rawStage;
      if (rawStage.length > 1 && rawStage[0]!.kind === "route") {
        label = cleanRouteLabel(rawStage[0]!.title);
        rest = rawStage.slice(1);
      } else if (node.lanes.length > 1) {
        label = `stage ${index + 1}`;
      }
      const projected = projectSequence(rest, { allowFoldTrailingReturn: true, insideLoop: false });
      projected.forEach((step, stepIndex) => {
        steps.push(step);
        stepLabels.push(stepIndex === 0 ? label : undefined);
      });
    });
    return {
      type: "frame",
      frameKind: "pipeline",
      id: node.id,
      title: `Pipeline${concurrency}`,
      steps,
      stepLabels,
      terminates: steps.length > 0 && steps.at(-1)?.terminates === true,
    };
  }

  if (node.kind === "loop") {
    const bound = node.options?.bound;
    const cond = compactLoopCondition(node.title);
    const title = bound != null ? `Loop (max ${bound}) · ${cond}` : `Loop · ${cond}`;
    const steps = projectSequence(node.lanes[0] ?? [], { allowFoldTrailingReturn: false, insideLoop: true });
    return {
      type: "frame",
      frameKind: "loop",
      id: node.id,
      title,
      steps,
      terminates: false,
    };
  }

  if (node.kind === "if" || node.kind === "switch") {
    const lanes = node.lanes.map((rawLane, index) => {
      let label = node.kind === "if" ? (index === 0 ? "Yes" : "No") : "default";
      let routeId: string | undefined;
      let rest = rawLane;
      if (rawLane[0]?.kind === "route") {
        label = cleanRouteLabel(rawLane[0].title);
        routeId = rawLane[0].id;
        rest = rawLane.slice(1);
      }
      const steps = projectSequence(rest, { allowFoldTrailingReturn: false, insideLoop: ctx.insideLoop });
      return { label, ...(routeId ? { routeId } : {}), steps };
    });
    return {
      type: "branch",
      branchKind: node.kind,
      id: node.id,
      title: cleanBranchCondition(node.title),
      lanes,
      terminates: lanes.length > 0 && lanes.every((lane) => lane.steps.length > 0 && lane.steps.at(-1)?.terminates),
    };
  }

  return makeCard(node);
}

export function projectSequence(nodes: GraphNode[], ctx: SequenceContext): DisplayNode[] {
  const filtered = nodes.filter((node) => node.kind !== "helpers");
  const trimmed = [...filtered];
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

  for (let i = 0; i < trimmed.length; i += 1) {
    const current = trimmed[i]!;
    if (current.kind === "phase") {
      if (pendingPhase) out.push(makeCard(pendingPhase));
      pendingPhase = current;
      continue;
    }

    // Fold synthetic bare `return` emitted right after `return awaitOperator(...)` or `return publishPrimaryArtifact(...)`.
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

    const projected = projectNode(current, ctx);
    if (pendingPhase) {
      attachStage(projected, pendingPhase);
      pendingPhase = undefined;
    }
    out.push(projected);
  }

  if (pendingPhase) {
    out.push(makeCard(pendingPhase));
  }

  return out;
}

export function projectDisplayGraph(nodes: GraphNode[]): DisplayNode[] {
  return projectSequence(nodes, { allowFoldTrailingReturn: true, insideLoop: false });
}
