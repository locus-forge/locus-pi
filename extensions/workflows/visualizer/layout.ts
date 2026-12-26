import type { GraphNode } from "./graph.js";
import {
  edgeMarkerForStatus,
  projectDisplayGraph,
  type DisplayBranchNode,
  type DisplayCardNode,
  type DisplayChildDisposition,
  type DisplayChoice,
  type DisplayFrameNode,
  type DisplayNode,
  type DisplayParallelNode,
} from "./render/scene.js";

const CARD_WIDTH = 268;
const COMPACT_WIDTH = 252;
const FLOW_GAP = 34;
const COL_GAP = 34;
const PASS_THROUGH_WIDTH = 86;

export interface SceneCard {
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
  choices?: DisplayChoice[];
}

export interface SceneBar {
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
  path: string;
  kind: "flow" | "fork" | "join" | "feedback" | "branch";
  status?: string;
  markerEnd?: string;
  label?: { x: number; y: number; text: string };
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

interface FlowHooks {
  continuePoints?: Array<{ id: string; rightX: number; midY: number }>;
  breakPoints?: Array<{ id: string; leftX: number; midY: number }>;
  switchBreakPoints?: Array<{ id: string; leftX: number; rightX: number; midY: number }>;
}

interface Box {
  width: number;
  height: number;
  entryId: string;
  exitId: string;
  terminates: boolean;
  draw: (x: number, y: number, hooks?: FlowHooks) => void;
}

function wrap(value: string, maxChars = 27, maxLines = 3): string[] {
  const chars = Array.from(value.replace(/\s+/gu, " ").trim());
  if (!chars.length) return [""];
  const lines: string[] = [];
  while (chars.length && lines.length < maxLines) {
    if (chars.length <= maxChars) {
      lines.push(chars.splice(0, chars.length).join("").trim());
      break;
    }
    const space = chars.slice(0, maxChars + 1).lastIndexOf(" ");
    lines.push(
      chars
        .splice(0, space >= 6 ? space : maxChars)
        .join("")
        .trim(),
    );
    while (chars[0] === " ") chars.shift();
  }
  if (chars.length) lines[lines.length - 1] += "…";
  return lines;
}
function truncateText(value: string, max = 36): string {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : value;
}

/** Measure bottom-up from the agent-first display projection. */
export function layoutWorkflowGraph(nodes: GraphNode[]): Scene {
  const displayNodes = projectDisplayGraph(nodes);
  const scene: Scene = { width: 0, height: 0, cardWidth: CARD_WIDTH, cards: [], bars: [], frames: [], edges: [] };
  const statusById = new Map<string, string>();
  const pushEdge = (
    id: string,
    target: string,
    path: string,
    kind: SceneEdge["kind"] = "flow",
    label?: SceneEdge["label"],
  ) => scene.edges.push({ id, target, path, kind, ...(label ? { label } : {}) });

  const emptyBox = (id: string): Box => ({
    width: PASS_THROUGH_WIDTH,
    height: 0,
    entryId: id,
    exitId: id,
    terminates: false,
    draw() {},
  });

  function measureSequence(steps: DisplayNode[], stepLabels?: Array<string | undefined>): Box {
    if (!steps.length) return emptyBox("");
    const boxes = steps.map(measureNode);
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
            const labelText = stepLabels?.[index + 1];
            pushEdge(
              `${box.exitId || steps[index]!.id}-next-${index}`,
              next.entryId || steps[index + 1]!.id,
              `M${x} ${cursorY}V${cursorY + FLOW_GAP - 2}`,
              "flow",
              labelText ? { x, y: cursorY + Math.round(FLOW_GAP / 2), text: labelText } : undefined,
            );
          }
          cursorY += FLOW_GAP;
        });
      },
    };
  }

  function measureCard(node: DisplayCardNode): Box {
    const cardW = node.compact ? COMPACT_WIDTH : CARD_WIDTH;
    const lines = wrap(node.title, node.compact ? 28 : 29, node.compact ? 2 : 3);
    const detail = node.detail ? truncateText(node.detail, node.compact ? 32 : 37) : "";
    const choicesHeight = node.choices?.length ? 26 : 0;
    const telemetryHeight = node.kind === "agent" ? 18 : 0;
    const basePad = node.compact ? 34 : 42;
    const height = basePad + lines.length * 19 + (detail ? 18 : 0) + choicesHeight + telemetryHeight;
    return {
      width: cardW,
      height,
      entryId: node.id,
      exitId: node.id,
      terminates: Boolean(node.terminates),
      draw(x, y, hooks) {
        const left = Math.round(x - cardW / 2);
        if (node.status) statusById.set(node.id, node.status);
        scene.cards.push({
          id: node.id,
          kind: node.kind,
          eyebrow: node.stage ? `${node.stage} · ${node.eyebrow}` : node.eyebrow,
          ...(node.stage ? { stage: node.stage } : {}),
          ...(node.stageNodeId ? { stageNodeId: node.stageNodeId } : {}),
          ...(node.subworkflow ? { subworkflow: node.subworkflow } : {}),
          ...(node.wrapperId ? { wrapperId: node.wrapperId } : {}),
          ...(node.aliasIds ? { aliasIds: node.aliasIds } : {}),
          ...(node.status ? { status: node.status } : {}),
          ...(node.statusLabel ? { statusLabel: node.statusLabel } : {}),
          ...(node.childDisposition ? { childDisposition: node.childDisposition } : {}),
          ...(node.compact ? { compact: true } : {}),
          x: left,
          y,
          width: cardW,
          height,
          lines,
          detail,
          ...(node.choices ? { choices: node.choices } : {}),
        });
        const midY = Math.round(y + height / 2);
        if (node.exitKind === "continue") hooks?.continuePoints?.push({ id: node.id, rightX: left + cardW, midY });
        else if (node.exitKind === "break") hooks?.breakPoints?.push({ id: node.id, leftX: left, midY });
        else if (node.exitKind === "switch-break")
          hooks?.switchBreakPoints?.push({ id: node.id, leftX: left, rightX: left + cardW, midY });
      },
    };
  }

  function measureParallel(node: DisplayParallelNode): Box {
    const forkH = 34;
    const joinH = 10;
    const laneBoxes = node.lanes.map((lane) => measureSequence(lane.steps));
    const totalCols = laneBoxes.reduce((acc, box) => acc + box.width + COL_GAP, 0) - COL_GAP;
    const maxLaneH = laneBoxes.length ? Math.max(...laneBoxes.map((box) => box.height)) : 0;
    const hasJoin = laneBoxes.some((box) => !box.terminates);
    const barMinWidth = Math.max(CARD_WIDTH, Math.min(540, node.title.length * 7.5 + 48));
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
            x: barLeft,
            y: barY,
            width: barWidth,
            height: barH,
            ...(label ? { label } : {}),
          });
        pushBar("fork", y, forkH, node.title);
        laneBoxes.forEach((box, index) => {
          const mid = mids[index]!;
          const lane = node.lanes[index]!;
          pushEdge(
            `${node.id}-fork-${index}`,
            box.entryId || node.id,
            `M${mid} ${y + forkH}V${laneTop - 2}`,
            "fork",
            lane.label ? { x: mid, y: y + forkH + Math.round(FLOW_GAP / 2), text: lane.label } : undefined,
          );
          box.draw(mid, laneTop, hooks);
          if (!box.terminates && hasJoin) {
            pushEdge(
              `${node.id}-join-${index}`,
              box.exitId || node.id,
              `M${mid} ${laneTop + box.height}V${joinY - 2}`,
              "join",
            );
          }
        });
        if (hasJoin) pushBar("join", joinY, joinH);
      },
    };
  }

  function measureBranch(node: DisplayBranchNode): Box {
    const cardW = COMPACT_WIDTH;
    const lines = wrap(node.title, 25, 2);
    const headerH = 34 + lines.length * 18;
    const branchGap = 44;
    const joinGap = 30;
    const laneBoxes = node.lanes.map((lane) =>
      lane.steps.length ? measureSequence(lane.steps) : emptyBox(lane.routeId ?? node.id),
    );
    const totalCols = laneBoxes.reduce((acc, box) => acc + box.width + COL_GAP, 0) - COL_GAP;
    const bodyH = Math.max(24, ...laneBoxes.map((box) => box.height));
    const allTerminate =
      !node.hasSwitchBreak &&
      laneBoxes.length > 0 &&
      laneBoxes.every((box, i) => node.lanes[i]!.steps.length > 0 && box.terminates);
    const height = headerH + branchGap + bodyH + (allTerminate ? 0 : joinGap);
    const kindLabel = node.branchKind === "if" ? "BRANCH" : "SWITCH";
    const switchGutter = node.hasSwitchBreak ? 18 : 0;
    return {
      width: Math.max(cardW, totalCols + switchGutter * 2),
      height,
      entryId: node.id,
      exitId: node.id,
      terminates: allTerminate,
      draw(x, y, hooks) {
        if (node.status) statusById.set(node.id, node.status);
        scene.cards.push({
          id: node.id,
          kind: node.branchKind,
          eyebrow: node.stage ? `${node.stage} · ${kindLabel}` : kindLabel,
          ...(node.stage ? { stage: node.stage } : {}),
          ...(node.stageNodeId ? { stageNodeId: node.stageNodeId } : {}),
          ...(node.status ? { status: node.status } : {}),
          compact: true,
          x: Math.round(x - cardW / 2),
          y,
          width: cardW,
          height: headerH,
          lines,
          detail: "",
        });
        const startY = y + headerH;
        const branchTop = startY + branchGap;
        const endY = y + height;
        const edge = (suffix: string, target: string, d: string, kind: SceneEdge["kind"], label?: SceneEdge["label"]) =>
          pushEdge(`${node.id}-${suffix}`, target, d, kind, label);
        let cursorX = x - totalCols / 2;
        laneBoxes.forEach((box, index) => {
          const lane = node.lanes[index]!;
          if (lane.routeId && lane.routeStatus) statusById.set(lane.routeId, lane.routeStatus);
          const laneLeft = Math.round(cursorX);
          const laneRight = Math.round(cursorX + box.width);
          const mid = Math.round(cursorX + box.width / 2);
          const labelPos = { x: mid, y: startY + 26, text: lane.label };
          if (lane.steps.length === 0) {
            const d = `M${x} ${startY}v12H${mid}V${endY - 12}H${x}V${endY - 2}`;
            edge(`branch-${index}`, lane.routeId ?? node.id, d, "branch", labelPos);
          } else {
            edge(
              `fork-${index}`,
              box.entryId || node.id,
              `M${x} ${startY}v12H${mid}V${branchTop - 2}`,
              "branch",
              labelPos,
            );
            const switchBreakPoints: FlowHooks["switchBreakPoints"] = node.branchKind === "switch" ? [] : undefined;
            box.draw(mid, branchTop, switchBreakPoints !== undefined ? { ...hooks, switchBreakPoints } : hooks);
            if (!box.terminates && !allTerminate) {
              edge(
                `join-${index}`,
                box.exitId || node.id,
                `M${mid} ${branchTop + box.height}V${endY - 12}H${x}V${endY}`,
                "join",
              );
            }
            switchBreakPoints?.forEach((pt, bi) => {
              const goRight = pt.rightX - laneLeft > laneRight - pt.leftX;
              const startX = goRight ? pt.rightX : pt.leftX;
              const gutterX = goRight ? laneRight + 14 : laneLeft - 14;
              edge(
                `switch-break-${index}-${bi}`,
                pt.id,
                `M${startX} ${pt.midY}H${gutterX}V${endY - 12}H${x}V${endY}`,
                "join",
              );
            });
          }
          cursorX += box.width + COL_GAP;
        });
      },
    };
  }

  function measureFrame(node: DisplayFrameNode): Box {
    const padX = node.frameKind === "loop" ? 24 : 18;
    const headerH = 32;
    const padTop = 10;
    const padBottom = node.frameKind === "loop" ? 22 : 16;
    const gutter = node.frameKind === "loop" ? 56 : 0;
    const inner = measureSequence(node.steps, node.stepLabels);
    const titleMinWidth = Math.min(340, node.title.length * 7.2 + 44);
    const frameW = Math.max(CARD_WIDTH + padX * 2, titleMinWidth, inner.width + padX * 2);
    const frameH = headerH + padTop + Math.max(24, inner.height) + padBottom;
    const totalW = frameW + gutter * 2;

    return {
      width: totalW,
      height: frameH,
      entryId: node.id,
      exitId: node.frameKind === "loop" ? node.id : inner.exitId || node.id,
      terminates: node.frameKind === "loop" ? false : Boolean(node.terminates),
      draw(x, y) {
        const frameX = Math.round(x - frameW / 2);
        const innerTop = y + headerH + padTop;
        const innerBottom = innerTop + inner.height;
        const frameBottom = y + frameH;

        if (node.status) statusById.set(node.id, node.status);
        scene.frames.push({
          id: `${node.id}-frame`,
          nodeId: node.id,
          kind: node.frameKind,
          ...(node.status ? { status: node.status } : {}),
          x: frameX,
          y,
          width: frameW,
          height: frameH,
          title: truncateText(node.title, 44),
          ...(node.subtitle ? { subtitle: truncateText(node.subtitle, 32) } : {}),
        });

        const innerHooks: FlowHooks | undefined =
          node.frameKind === "loop" ? { continuePoints: [], breakPoints: [] } : undefined;
        inner.draw(x, innerTop, innerHooks);

        if (node.frameKind === "loop" && innerHooks) {
          const gutterX = frameX + frameW + 28;
          const targetY = y + 18;
          let labeled = false;
          if (!inner.terminates) {
            pushEdge(
              `${node.id}-feedback`,
              node.id,
              `M${x} ${innerBottom}v12H${gutterX}V${targetY}H${frameX + frameW + 2}`,
              "feedback",
              { x: gutterX, y: Math.round((targetY + innerBottom) / 2), text: "next iter" },
            );
            labeled = true;
          }
          innerHooks.continuePoints!.forEach((pt, index) => {
            pushEdge(
              `${node.id}-continue-${index}`,
              pt.id,
              `M${pt.rightX} ${pt.midY}H${gutterX}V${targetY}H${frameX + frameW + 2}`,
              "feedback",
              !labeled && index === 0
                ? { x: gutterX, y: Math.round((targetY + pt.midY) / 2), text: "next iter" }
                : undefined,
            );
            labeled = true;
          });
          const leftGutterX = frameX - 24;
          innerHooks.breakPoints!.forEach((pt, index) => {
            pushEdge(
              `${node.id}-break-${index}`,
              pt.id,
              `M${pt.leftX} ${pt.midY}H${leftGutterX}V${frameBottom}H${x - 2}`,
              "flow",
              index === 0
                ? { x: leftGutterX, y: Math.round((pt.midY + frameBottom) / 2), text: "exit loop" }
                : undefined,
            );
          });
        }
      },
    };
  }

  function measureNode(node: DisplayNode): Box {
    if (node.type === "card") return measureCard(node);
    if (node.type === "parallel") return measureParallel(node);
    return node.type === "branch" ? measureBranch(node) : measureFrame(node);
  }

  const tree = measureSequence(displayNodes);
  scene.width = Math.max(360, Math.ceil(tree.width + 64));
  scene.height = Math.max(160, Math.ceil(tree.height + 64));
  tree.draw(Math.round(scene.width / 2), 32);
  for (const edge of scene.edges) {
    const st = statusById.get(edge.target) ?? "";
    if (st) edge.status = st;
    edge.markerEnd = edgeMarkerForStatus(edge.kind, st);
  }
  return scene;
}
