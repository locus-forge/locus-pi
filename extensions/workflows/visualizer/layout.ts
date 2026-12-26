import { projectDiagram } from "./render/diagram.js";
import { flattenGraph, type GraphNode } from "./graph.js";
import {
  edgeMarkerForStatus,
  projectDisplayGraph,
  projectSequence,
  type DisplayChildDisposition,
  type DisplayNode,
  type DisplayParallelNode,
} from "./render/scene.js";

import {
  CARD_WIDTH,
  COL_GAP,
  FLOW_GAP,
  PASS_THROUGH_WIDTH,
  measureCard,
  type PlacedChoice,
  type Box,
  type DrawContext,
} from "./render/geometry.js";
import { measureBranch, measureFrame } from "./render/control.js";
import type { callback } from "./render/routes.js";

export interface SceneCard {
  nodeId?: string;
  logicalId?: string;
  id: string;
  kind: string;
  eyebrow: string;
  stage?: string;
  stageNodeId?: string;
  subworkflow?: string;
  wrapperId?: string;
  aliasIds?: string[];
  status?: string;
  statusLabel?: string;
  childDisposition?: DisplayChildDisposition;
  compact?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  lines: string[];
  detail: string;
  exitNote?: string;
  choices?: PlacedChoice[];
}

export interface SceneBar {
  stage?: string;
  stageNodeId?: string;
  id: string;
  nodeId: string;
  role: "fork" | "join";
  kind: string;
  status?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  label?: string;
}

export interface SceneFrame {
  stage?: string;
  stageNodeId?: string;
  id: string;
  nodeId: string;
  kind: "workflow" | "pipeline" | "loop";
  status?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  subtitle?: string;
}

export interface SceneEdge {
  id: string;
  target: string;
  fromId?: string;
  toId?: string;
  transition?: string;
  routeId?: string;
  path: string;
  kind: "flow" | "fork" | "join" | "feedback" | "branch";
  status?: string;
  markerEnd?: string;
  label?: { x: number; y: number; text: string; more?: Array<{ x: number; y: number; text: string }> };
}

export interface Scene {
  width: number;
  height: number;
  cardWidth: number;
  cards: SceneCard[];
  bars: SceneBar[];
  frames: SceneFrame[];
  edges: SceneEdge[];
}

/** Measure bottom-up from the agent-first display projection. */
export function layoutWorkflowGraph(nodes: GraphNode[], mode: "workflow" | "run" = "workflow"): Scene {
  const diagram = mode === "workflow";
  const displayNodes = diagram ? projectDiagram(nodes) : projectDisplayGraph(nodes.filter((n) => n.line !== 0));
  const scene: Scene = { width: 0, height: 0, cardWidth: CARD_WIDTH, cards: [], bars: [], frames: [], edges: [] };
  const statusById = new Map<string, string>();
  const pushEdge: DrawContext["pushEdge"] = (
    id: string,
    target: string,
    path: string,
    kind: SceneEdge["kind"] = "flow",
    label?: SceneEdge["label"],
    fromId?,
    toId?,
    transition?,
    routeId?,
  ) =>
    scene.edges.push({
      id,
      target,
      path,
      kind,
      ...(label ? { label } : {}),
      ...(fromId ? { fromId } : {}),
      ...(toId ? { toId } : {}),
      ...(transition ? { transition } : {}),
      ...(routeId ? { routeId } : {}),
    });
  const ctx = { scene, statusById, pushEdge, diagram };

  const emptyBox = (id: string): Box => ({
    width: PASS_THROUGH_WIDTH,
    height: 0,
    entryId: id,
    exitId: id,
    terminates: false,
    draw() {},
  });

  function measureSequence(steps: DisplayNode[]): Box {
    return stack(steps.map(measureNode));
  }
  function stack(boxes: Box[], stepLabels?: Array<string | undefined>): Box {
    if (!boxes.length) return emptyBox("");
    const height = boxes.reduce((acc, box) => acc + box.height + FLOW_GAP, 0) - FLOW_GAP;
    return {
      width: Math.max(...boxes.map((box) => box.width)),
      height: Math.max(0, height),
      entryId: boxes[0]!.entryId,
      exitId: boxes.at(-1)!.exitId,
      terminates: boxes.at(-1)!.terminates,
      draw(x, y, hooks) {
        let cursorY = y;
        boxes.forEach((box, index) => {
          box.draw(x, cursorY, hooks);
          cursorY += box.height;
          const next = boxes[index + 1];
          if (next && !box.terminates) {
            const labelText = diagram ? undefined : stepLabels?.[index + 1];
            pushEdge(
              `${box.exitId}-next-${index}`,
              next.entryId,
              `M${x} ${cursorY}V${cursorY + FLOW_GAP - 2}`,
              "flow",
              labelText ? { x, y: cursorY + Math.round(FLOW_GAP / 2), text: labelText } : undefined,
              box.exitId,
              next.entryId,
              box.exitId === "__workflow_start__" ? "entry" : stepLabels ? "pipeline-stage" : "sequence",
            );
          }
          cursorY += FLOW_GAP;
        });
      },
    };
  }

  function measureCallback(body: ReturnType<typeof callback>): Box {
    const box = measureSequence(body.steps);
    if (!body.hasResult) return box;
    return {
      ...box,
      width: box.width + 40,
      height: box.height + 26,
      terminates: false,
      draw(x, y) {
        const points: Array<{ id: string; x: number; y: number }> = [];
        box.draw(x, y, { resultPoints: points });
        const bottom = y + box.height + 26;
        const gutter = x + box.width / 2 + 14;
        if (!box.terminates) pushEdge(box.exitId + "-complete", box.exitId, `M${x} ${bottom - 26}V${bottom}`, "join");
        for (const point of points) {
          const path =
            point.y === bottom - 26
              ? `M${point.x} ${point.y}V${bottom - 10}H${x}V${bottom}`
              : `M${point.x} ${point.y}v10H${gutter}V${bottom - 10}H${x}V${bottom}`;
          pushEdge(point.id + "-result", point.id, path, "join", undefined, point.id, box.exitId, "result");
        }
      },
    };
  }

  function measureParallel(node: DisplayParallelNode): Box {
    const compact = diagram && !node.mapped;
    const forkH = compact ? 0 : 34;
    const joinH = compact ? 0 : 10;
    const laneBoxes = node.lanes.map(measureCallback);
    const totalCols = laneBoxes.reduce((acc, box) => acc + box.width + COL_GAP, 0) - COL_GAP;
    const maxLaneH = laneBoxes.length ? Math.max(...laneBoxes.map((box) => box.height)) : 0;
    const hasJoin = !node.terminates;
    const barMinWidth = compact ? CARD_WIDTH : Math.max(CARD_WIDTH, Math.min(540, node.title.length * 7.5 + 48));
    const width = Math.max(barMinWidth, totalCols);
    const height = forkH + FLOW_GAP + maxLaneH + (hasJoin ? FLOW_GAP + joinH : 0);
    return {
      width,
      height,
      entryId: node.id,
      exitId: node.id,
      terminates: !hasJoin,
      draw(x, y, hooks) {
        const laneTop = y + forkH + FLOW_GAP;
        const joinY = laneTop + maxLaneH + FLOW_GAP;
        const mids: number[] = [];
        let cursorX = x - totalCols / 2;
        for (const box of laneBoxes) {
          mids.push(Math.round(cursorX + box.width / 2));
          cursorX += box.width + COL_GAP;
        }
        const barLeft = mids.length
          ? Math.min(Math.round(x - barMinWidth / 2), mids[0]! - 26)
          : Math.round(x - width / 2);
        const barRight = mids.length
          ? Math.max(Math.round(x + barMinWidth / 2), mids.at(-1)! + 26)
          : Math.round(x + width / 2);
        const barWidth = Math.max(barMinWidth, barRight - barLeft);
        const statusPart = node.status ? { status: node.status } : {};
        if (node.status) statusById.set(node.id, node.status);
        const pushBar = (role: "fork" | "join", barY: number, barH: number, label?: string) =>
          scene.bars.push({
            id: `${node.id}-${role}-bar`,
            nodeId: node.id,
            role,
            kind: "parallel",
            ...statusPart,
            ...(node.stage ? { stage: node.stage, stageNodeId: node.stageNodeId! } : {}),
            x: barLeft,
            y: barY,
            width: barWidth,
            height: barH,
            ...(label ? { label } : {}),
          });
        if (!compact) pushBar("fork", y, forkH, node.title);
        laneBoxes.forEach((box, index) => {
          const mid = mids[index]!;
          const lane = node.lanes[index]!;
          pushEdge(
            `${node.id}-fork-${index}`,
            box.entryId || node.id,
            compact ? `M${x} ${y}H${mid}V${laneTop - 2}` : `M${mid} ${y + forkH}V${laneTop - 2}`,
            "fork",
            !diagram && lane.label ? { x: mid, y: y + forkH + Math.round(FLOW_GAP / 2), text: lane.label } : undefined,
            node.id,
            box.entryId || node.id,
            "parallel-fork",
          );
          box.draw(mid, laneTop, hooks);
          if (!box.terminates && hasJoin) {
            pushEdge(
              `${node.id}-join-${index}`,
              box.exitId || node.id,
              compact
                ? `M${mid} ${laneTop + box.height}V${joinY}H${x}`
                : `M${mid} ${laneTop + box.height}V${joinY - 2}`,
              "join",
              undefined,
              box.exitId,
              node.id,
              "parallel-join",
            );
          }
        });
        if (hasJoin && !compact) pushBar("join", joinY, joinH);
      },
    };
  }

  function measureNode(node: DisplayNode): Box {
    if (node.type === "card") return measureCard(ctx, node);
    if (node.type === "parallel") return measureParallel(node);
    if (node.type === "branch") return measureBranch(ctx, node, measureSequence);
    const body = node.callbacks
      ? stack(
          node.callbacks.map(measureCallback),
          node.callbacks.map((c) => c.label),
        )
      : measureSequence(node.steps);
    return measureFrame(ctx, node, body, node.update ? measureSequence(node.update) : undefined);
  }

  const tree = measureSequence(displayNodes);
  scene.width = Math.max(360, Math.ceil(tree.width + 64));
  const center = Math.round(scene.width / 2);
  tree.draw(center, 32);
  // Journal evidence wins over a static reachability estimate. Keep omitted
  // calls inspectable without inventing edges to the predicted paths.
  const visible = new Set(scene.cards.map((c) => c.id));
  let bottom = 32 + tree.height;
  for (const n of diagram ? [] : flattenGraph(nodes)) {
    if (n.kind !== "agent" || visible.has(n.id) || (!n.status && n.line !== 0)) continue;
    const recorded = n.line === 0 ? n : { ...n, badge: "Recorded · outside predicted path" };
    const box = measureSequence(projectSequence([recorded], { allowFoldTrailingReturn: false }));
    bottom += FLOW_GAP;
    box.draw(center, bottom);
    bottom += box.height;
  }
  scene.height = Math.max(160, Math.ceil(bottom + 32));
  for (const edge of scene.edges) {
    const st = statusById.get(edge.target) ?? "";
    if (st) edge.status = st;
    edge.markerEnd =
      edge.kind === "join" || edge.transition === "loop-entry" ? "none" : edgeMarkerForStatus(edge.kind, st);
  }
  return scene;
}
