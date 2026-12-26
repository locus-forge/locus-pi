import { truncateText } from "./text.js";
import type { DisplayBranchNode, DisplayFrameNode, DisplayNode } from "./scene.js";
import {
  CARD_WIDTH,
  COL_GAP,
  PASS_THROUGH_WIDTH,
  measureCard,
  type Box,
  type DrawContext,
  type FlowHooks,
} from "./geometry.js";

type Landing = { x: number; y: number; id: string };
function measureChecks(
  ctx: DrawContext,
  node: DisplayBranchNode,
  measureSequence: (steps: DisplayNode[]) => Box,
  targets: Map<string, Landing>,
): Box {
  let height = 0;
  const checks = node.checks!.map(({ test, steps, exits }) => {
    const box = measureSequence(steps);
    const row = { box, id: test.id, exits: exits!, offset: height };
    height += box.height + 34 + 24 * Math.max(1, ...exits!.map((e) => e.labels.length));
    return row;
  });
  const side = Math.max(86, ...checks.flatMap((c) => c.exits.flatMap((e) => e.labels.map((l) => l.length * 8 + 28))));
  const width = Math.max(...checks.map((c) => c.box.width)) + 2 * side;
  return {
    height,
    width,
    entryId: checks[0]!.box.entryId,
    exitId: node.id,
    terminates: false,
    draw(x, y, hooks) {
      for (const c of checks) targets.set(c.id, { x, y: y + c.offset, id: c.box.entryId });
      for (const [index, c] of checks.entries()) {
        c.box.draw(x, y + c.offset, hooks);
        const bottom = y + c.offset + c.box.height;
        for (const [j, exit] of c.exits.entries()) {
          const dest = targets.get(exit.target);
          if (!dest || !exit.labels.length) continue;
          const direct = checks[index + 1]?.id === exit.target;
          const track = direct ? x : x + ((j === 0 ? -1 : 1) * (width - side)) / 2;
          const line = direct
            ? `M${x} ${bottom}V${dest.y - 2}`
            : `M${x} ${bottom}v12H${track}V${dest.y - 14}H${dest.x}V${dest.y - 2}`;
          const [first, ...more] = exit.labels.map((text, k) => ({ x: track, y: bottom + 30 + k * 24, text }));
          ctx.pushEdge(
            c.id + "-test-" + j,
            dest.id,
            line,
            "branch",
            { ...first!, ...(more.length ? { more } : {}) },
            c.box.exitId,
            dest.id,
            c.box.exitId === c.id ? "condition" : "choice",
          );
        }
      }
    },
  };
}

export function measureBranch(
  ctx: DrawContext,
  node: DisplayBranchNode,
  measureSequence: (steps: DisplayNode[]) => Box,
): Box {
  const { pushEdge, statusById } = ctx;
  const targets = new Map<string, Landing>();
  const decision =
    node.decision && !ctx.diagram && node.comment
      ? { ...node.decision, detail: [node.decision.detail, node.comment].filter(Boolean).join(" · ") }
      : node.decision;
  const limit = node.branchKind === "round-limit";
  const header: Box = limit
    ? { width: 0, height: 0, entryId: node.id, exitId: node.id, terminates: false, draw() {} }
    : node.checks
      ? measureChecks(ctx, node, measureSequence, targets)
      : measureCard(
          ctx,
          decision ?? {
            type: "card",
            kind: node.branchKind === "switch" ? "switch" : "if",
            id: node.id,
            title: node.title,
            compact: true,
            detail: "",
            eyebrow: node.branchKind === "if" ? "Condition" : "Switch",
            ...(node.stage ? { stage: node.stage } : {}),
            ...(node.stageNodeId ? { stageNodeId: node.stageNodeId } : {}),
            ...(node.status ? { status: node.status } : {}),
          },
        );
  const lanes = node.lanes.map((lane) => {
    const body = measureSequence(lane.steps);
    const labels = node.checks ? [] : (lane.labels ?? [lane.label]);
    const width = Math.max(body.width, PASS_THROUGH_WIDTH, ...labels.map((label) => label.length * 8 + 30));
    return { body, width, labels, lane, offset: 0 };
  });
  const totalCols = lanes.reduce((acc, l) => acc + l.width + COL_GAP, 0) - COL_GAP;
  const branchGap = (ctx.diagram ? 36 : 28) + Math.max(1, ...lanes.map((l) => l.labels.length)) * 24;
  for (const [i, item] of lanes.entries()) {
    const prev = lanes[i - 1];
    if (prev?.lane.fallthrough) item.offset = prev.offset + prev.body.height + 40;
  }
  const bodyH = Math.max(16, ...lanes.map((l) => l.body.height + l.offset));
  const height = header.height + branchGap + bodyH + (node.terminates ? 0 : 30);
  return {
    width: Math.max(header.width, totalCols + (node.hasSwitchBreak ? 36 : 0)),
    height,
    entryId: header.entryId,
    exitId: node.id,
    terminates: !!node.terminates,
    draw(x, y, hooks) {
      const startY = y + header.height;
      const branchTop = startY + branchGap;
      const endY = y + height;
      let cursorX = x - totalCols / 2;
      if (node.checks) {
        let left = cursorX;
        for (const { body, lane, width, offset } of lanes) {
          targets.set(lane.routeId!, {
            x: Math.round(left + width / 2),
            y: branchTop + offset,
            id: body.entryId || node.id,
          });
          left += width + COL_GAP;
        }
      }
      header.draw(x, y, hooks);
      for (const [index, { body, width, labels, lane, offset }] of lanes.entries()) {
        if (lane.routeId && lane.routeStatus) statusById.set(lane.routeId, lane.routeStatus);
        const left = Math.round(cursorX),
          right = Math.round(cursorX + width);
        const mid = Math.round(cursorX + width / 2);
        const top = branchTop + offset;
        const target = body.entryId || lane.routeId || node.id;
        const next = lanes[index + 1];
        const join = (from: number) => `M${mid} ${from}V${endY - 12}H${x}V${endY}`;
        const empty = !lane.steps.length;
        const tail = empty ? `V${endY - 12}H${x}V${endY - 2}` : `V${top - 2}`;
        const prefix = node.id + "-" + index;
        const [first, ...more] = labels.map((text, j) => ({
          x: mid,
          y: startY + (ctx.diagram ? 34 : 28) + 24 * j,
          text,
        }));
        if (node.checks && empty)
          pushEdge(prefix + "-pass", node.id, join(top), "join", undefined, target, node.id, "join");
        if (first)
          pushEdge(
            prefix + "-branch",
            target,
            `M${x} ${startY}${limit ? "" : "v12"}H${mid}${tail}`,
            "branch",
            { ...first, ...(more.length ? { more } : {}) },
            header.entryId,
            target,
            node.decision
              ? "choice"
              : limit
                ? "round-limit"
                : lane.caseKind === "unmatched"
                  ? "switch-fallthrough"
                  : empty
                    ? "branch-skip"
                    : node.branchKind === "switch"
                      ? "switch-case"
                      : "if-branch",
            lane.routeId,
          );
        const switchBreakPoints: FlowHooks["switchBreakPoints"] = node.branchKind === "switch" ? [] : undefined;
        body.draw(mid, top, switchBreakPoints ? { ...hooks, switchBreakPoints } : hooks);
        if (!empty && !body.terminates) {
          if (lane.fallthrough && next?.body.entryId) {
            const dest = Math.round(cursorX + width + COL_GAP + next.width / 2);
            const nextId = next.body.entryId || next.lane.routeId || node.id;
            pushEdge(
              prefix + "-fallthrough",
              nextId,
              `M${mid} ${top + body.height}v20H${dest}V${branchTop + next.offset - 2}`,
              "flow",
              { x: Math.round((mid + dest) / 2), y: top + body.height + 20, text: "fall through" },
              body.exitId,
              nextId,
              "fallthrough",
            );
          } else if (!node.terminates && !node.final) {
            pushEdge(
              prefix + "-join",
              body.exitId,
              join(top + body.height),
              "join",
              undefined,
              body.exitId,
              node.id,
              "branch-join",
            );
          }
        }
        switchBreakPoints?.forEach((pt, bi) => {
          const goRight = pt.rightX - left > right - pt.leftX;
          const start = goRight ? pt.rightX : pt.leftX;
          const gutter = goRight ? right + 14 : left - 14;
          pushEdge(
            prefix + "-switch-break-" + bi,
            pt.id,
            `M${start} ${pt.midY}H${gutter}V${endY - 12}H${x}V${endY}`,
            "join",
            undefined,
            pt.id,
            node.id,
            "switch-break",
          );
        });
        cursorX += width + COL_GAP;
      }
    },
  };
}

export function measureFrame(ctx: DrawContext, node: DisplayFrameNode, inner: Box, update?: Box): Box {
  const { scene, statusById, pushEdge } = ctx;
  const loop = node.frameKind === "loop";
  const forkEntry = loop && ctx.diagram && node.steps[0]?.type === "parallel" && !node.steps[0].mapped;
  const padX = loop ? 24 : 18;
  const frameW = Math.max(
    CARD_WIDTH + 2 * padX,
    Math.min(380, node.title.length * 7.2 + 44),
    inner.width + 2 * padX,
    (update?.width ?? 0) + 2 * padX,
  );
  const height = 42 + Math.max(24, inner.height) + (update ? 34 + update.height : 0) + (loop ? 24 : 16);
  return {
    width: frameW + (loop ? 146 : 0),
    height,
    entryId: node.id,
    exitId: loop ? node.id : inner.exitId || node.id,
    terminates: !!node.terminates,
    draw(x, y, hooks) {
      const frameX = Math.round(x - frameW / 2),
        right = frameX + frameW;
      const top = y + 42,
        bottom = top + inner.height,
        frameBottom = y + height;
      if (node.status) statusById.set(node.id, node.status);
      if (forkEntry)
        pushEdge(
          node.id + "-entry",
          inner.entryId,
          `M${x} ${y}V${top}`,
          "flow",
          undefined,
          node.id,
          inner.entryId,
          "loop-entry",
        );
      scene.frames.push({
        id: node.id + "-frame",
        nodeId: node.id,
        kind: node.frameKind,
        ...(node.stage ? { stage: node.stage, stageNodeId: node.stageNodeId! } : {}),
        ...(node.status ? { status: node.status } : {}),
        x: frameX,
        y,
        width: frameW,
        height,
        title:
          forkEntry && node.bound !== undefined
            ? `Loop · up to ${node.bound} ${node.bound === 1 ? "round" : "rounds"}`
            : truncateText(node.title, Math.min(64, Math.floor((frameW - 30) / 7))),
        ...(node.subtitle ? { subtitle: truncateText(node.subtitle, 32) } : {}),
      });
      const scope: FlowHooks = { ...hooks, breakPoints: [], continuePoints: [] };
      inner.draw(x, top, loop ? scope : undefined);
      if (!loop || node.bound === 0) return;
      const repeat = node.bound !== 1;
      const gutter = right + 32,
        target = y + 18;
      const continues = scope.continuePoints!;
      const reachesUpdate = !inner.terminates || continues.length > 0;

      const feedback = (id: string, from: string, path: string, transition: string) => {
        pushEdge(
          id,
          node.id,
          path + `H${gutter}V${target}H${forkEntry ? x + 2 : right + 2}`,
          "feedback",
          undefined,
          from,
          node.id,
          transition,
        );
      };
      if (update && reachesUpdate) {
        if (!inner.terminates)
          pushEdge(
            node.id + "-update",
            update.entryId,
            `M${x} ${bottom}v32`,
            "flow",
            undefined,
            inner.exitId,
            update.entryId,
            "update",
          );
        update.draw(x, bottom + 34, scope);
      }
      if (repeat && (update ? reachesUpdate : !inner.terminates)) {
        const last = update ? bottom + 34 + update.height : bottom;
        feedback(node.id + "-feedback", update?.exitId || inner.exitId || node.id, `M${x} ${last}v12`, "loop-next");
      }
      continues.forEach((pt, i) => {
        const id = node.id + "-continue-" + i;
        if (update || !repeat) {
          const dest = update ? bottom + 32 : frameBottom;
          pushEdge(
            id,
            update?.entryId || node.id,
            `M${pt.rightX} ${pt.midY}H${gutter}V${dest - 12}H${x}V${dest}`,
            "flow",
            undefined,
            pt.id,
            update?.entryId || node.id,
            "continue",
          );
        } else feedback(id, pt.id, `M${pt.rightX} ${pt.midY}`, "loop-continue");
      });
      const left = frameX - 32;
      scope.breakPoints!.forEach((pt, i) => {
        pushEdge(
          node.id + "-break-" + i,
          pt.id,
          `M${pt.leftX} ${pt.midY}H${left}V${frameBottom}H${x - 2}`,
          "flow",
          undefined,
          pt.id,
          node.id,
          "loop-exit",
        );
      });
    },
  };
}
