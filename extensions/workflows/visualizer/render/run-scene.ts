import type { Scene, SceneCard, SceneEdge } from "../layout.js";
import type { ViewerState } from "../projection.js";
import { displayStatusBadge, edgeMarkerForStatus } from "./scene.js";
import { truncateText } from "./text.js";

type RunCall = ViewerState["calls"][number];
type RunAttempt = RunCall["attempts"][number];
interface Row {
  groupId?: string;
  calls: RunCall[];
  branches: Set<string>;
  endOrder: number;
}

// Calls arrive in journal order. A retry belongs to the same visit. Two calls in
// parallel have no implied order, even when one finishes before the other starts.
function recordedRows(calls: RunCall[]): Row[] | undefined {
  const rows: Row[] = [];
  const seenGroups = new Set<string>();
  const runId = calls[0]?.evidenceRunId;
  if (!runId) return;
  for (const call of calls) {
    const first = call.attempts[0];
    if (!first || call.evidenceRunId !== runId || first.startOrder === undefined) return;
    const { groupId, groupKind, itemPath } = first;
    let endOrder = -1;
    for (const attempt of call.attempts) {
      if (
        attempt.evidenceRunId !== runId ||
        !attempt.status ||
        attempt.startOrder === undefined ||
        attempt.startOrder <= endOrder ||
        attempt.groupId !== groupId ||
        attempt.groupKind !== groupKind ||
        attempt.itemPath?.length !== itemPath?.length ||
        attempt.itemPath?.[0] !== itemPath?.[0]
      )
        return;
      endOrder = attempt.endOrder ?? Infinity;
      if (endOrder < attempt.startOrder) return;
    }
    let row = rows.at(-1);
    if (groupId === undefined || row?.groupId !== groupId) {
      if (row && first.startOrder <= row.endOrder) return;
      if (groupId !== undefined) {
        if (!groupId.trim() || seenGroups.has(groupId)) return;
        seenGroups.add(groupId);
      }
      row = { calls: [], branches: new Set(), endOrder, ...(groupId ? { groupId } : {}) };
      rows.push(row);
    }
    if (groupId !== undefined) {
      const branch = itemPath?.[0];
      if (groupKind !== "parallel" || itemPath?.length !== 1 || !branch?.trim() || row.branches.has(branch)) return;
      row.branches.add(branch);
    } else if (groupKind !== undefined || itemPath?.length) return;
    row.calls.push(call);
    row.endOrder = Math.max(row.endOrder, endOrder);
  }
  return rows;
}

function visitCard(template: SceneCard, call: RunCall, index: number, visit: number, count: number): SceneCard {
  const latest = call.attempts.at(-1)!;
  const statusLabel = displayStatusBadge(latest.status);
  const visitTag = call.loop
    ? " · Round " + call.loop.round + "/" + call.loop.limit
    : count > 1
      ? " · Visit " + visit + "/" + count
      : "";
  const room = Math.floor((template.width - 44 - statusLabel.length * 7) / 8) - visitTag.length;
  const eyebrow = truncateText(template.stage || "Agent", Math.max(4, room)) + visitTag;
  const { exitNote, ...agent } = template;
  const card: SceneCard = {
    ...agent,
    id: "run-step-" + index,
    nodeId: call.nodeId,
    logicalId: call.id,
    height: template.height + (exitNote ? 0 : 18),
    eyebrow,
    status: latest.status,
    statusLabel,
  };
  if (template.choices) {
    card.choices = template.choices.map(({ label, ...geometry }) => ({
      ...geometry,
      label,
      chosen: label === latest.choiceDecision?.value,
      ...(label === latest.choiceDecision?.value && latest.choiceDecision?.source === "fallback"
        ? { fallback: true }
        : {}),
    }));
  }
  return card;
}

// Distribute the incoming arrowheads across the receiver. Bend in the gap
// between rows so no connector cuts through a taller neighboring card.
function connect(
  from: SceneCard,
  to: SceneCard,
  exitY: number,
  index: number,
  sources: number,
  targets: number,
  choice: RunAttempt["choiceDecision"],
): SceneEdge {
  const x1 = Math.round(from.x + from.width / 2);
  const y1 = from.y + from.height;
  const x2 = Math.round(to.x + (to.width * (index + 1)) / (sources + 1));
  const y2 = to.y - 2;
  const midY = Math.round((exitY + to.y) / 2);
  const kind = targets > 1 ? "fork" : sources > 1 ? "join" : "flow";
  const path =
    x1 === x2
      ? `M${x1} ${y1}V${y2}`
      : `M${x1} ${y1}V${midY - 10}Q${x1} ${midY} ${x1 + Math.sign(x2 - x1) * 10} ${midY}` +
        `H${x2 - Math.sign(x2 - x1) * 10}Q${x2} ${midY} ${x2} ${midY + 10}V${y2}`;
  const decision = choice?.value.trim();
  const label = decision
    ? truncateText((choice?.source === "fallback" ? "Fallback · " : "") + decision.replace(/\s+/gu, " "), 28)
    : undefined;
  const transition = label
    ? "decision"
    : kind !== "flow"
      ? "parallel-" + kind
      : from.kind === "start"
        ? "entry"
        : "sequence";
  return {
    id: from.id + "-to-" + to.id,
    fromId: from.id,
    toId: to.id,
    target: to.id,
    path,
    kind,
    transition,
    ...(to.status ? { status: to.status } : {}),
    markerEnd: edgeMarkerForStatus(kind, to.status ?? ""),
    // Put the choice below the fork on each recipient's incoming segment.
    ...(label ? { label: { x: x2, y: kind === "fork" ? y2 - 20 : midY, text: label } } : {}),
  };
}

/** A run is a series of observed calls. Fall back to the workflow view if a
 * row or a transition cannot be drawn without guessing at the order. */
export function layoutRunScene(scene: Scene, calls: ViewerState["calls"]): Scene | undefined {
  const start = scene.cards.find((card) => card.kind === "start");
  const rows = recordedRows(calls);
  if (!start || !rows?.length) return;
  // A parallel lane without a journal group cannot be sequenced against its siblings.
  const lanes = new Set(scene.edges.filter((e) => e.transition === "parallel-fork").map((e) => e.toId));
  if (calls.some((call) => lanes.has(call.nodeId) && !call.attempts[0]?.groupId)) return;
  const templates = new Map(scene.cards.filter((card) => card.kind === "agent").map((card) => [card.id, card]));
  const counts = new Map<string, number>();
  const visits = new Map<string, number>();
  for (const { nodeId } of calls) counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
  const gapX = 34;
  const rowWidth = (size: number) => size * scene.cardWidth + (size - 1) * gapX;
  const width = Math.max(360, rowWidth(Math.max(...rows.map((row) => row.calls.length))) + 64);
  const cards: SceneCard[] = [{ ...start, x: Math.round((width - start.width) / 2), y: 32 }];
  const edges: SceneEdge[] = [];
  let previous = cards.slice();
  let bottom = 32 + start.height;
  let decision: RunAttempt["choiceDecision"];
  for (const row of rows) {
    const size = row.calls.length;
    // Two consecutive groups have a barrier, not an all-to-all handoff.
    if (previous.length > 1 && size > 1) return;
    const top = bottom + (decision && size > 1 ? 88 : previous.length > 1 || size > 1 ? 56 : decision ? 48 : 36);
    const current: SceneCard[] = [];
    let x = Math.round((width - rowWidth(size)) / 2);
    for (const call of row.calls) {
      const template = templates.get(call.nodeId);
      if (!template || template.wrapperId) return;
      const visit = (visits.get(call.nodeId) ?? 0) + 1;
      visits.set(call.nodeId, visit);
      const card = visitCard(template, call, cards.length, visit, counts.get(call.nodeId)!);
      card.x = x;
      card.y = top;
      x += card.width + gapX;
      for (const [index, from] of previous.entries()) {
        edges.push(connect(from, card, bottom, index, previous.length, size, decision));
      }
      cards.push(card);
      current.push(card);
    }
    bottom = top + Math.max(...current.map((c) => c.height));
    previous = current;
    decision = size === 1 ? row.calls[0]!.attempts.at(-1)!.choiceDecision : undefined;
  }
  return { width, height: bottom + 32, cardWidth: scene.cardWidth, cards, edges, bars: [], frames: [] };
}
