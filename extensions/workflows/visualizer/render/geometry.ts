import type { DisplayCardNode, DisplayChoice } from "./scene.js";
import type { Scene, SceneEdge } from "../layout.js";

export type DrawContext = {
  scene: Scene;
  statusById: Map<string, string>;
  pushEdge: (
    id: string,
    target: string,
    path: string,
    kind: SceneEdge["kind"],
    label?: SceneEdge["label"],
    fromId?: string,
    toId?: string,
    transition?: string,
  ) => void;
};
export const CARD_WIDTH = 268;
const COMPACT_WIDTH = 252;
export const FLOW_GAP = 34;
export const COL_GAP = 34;
export const PASS_THROUGH_WIDTH = 86;
export interface PlacedChoice extends DisplayChoice {
  x: number;
  offset: number;
  fit: boolean;
  width: number;
}

/** Compute once before measuring the surrounding branch. Both SVG consumers
 * reserve the same space for the live check mark, even in the initial scene. */
function placeChoices(choices: DisplayChoice[], width: number) {
  let x = 14,
    offset = 0;
  return choices.map((choice) => {
    const pill = Math.min(width - 28, Math.max(40, Array.from(choice.label).length * 7 + 26));
    if (x > 14 && x + pill > width - 14) {
      x = 14;
      offset += 24;
    }
    const placed = { ...choice, x, offset, width: pill, fit: pill === width - 28 };
    x += pill + 6;
    return placed;
  });
}
export interface FlowHooks {
  resultPoints?: Array<{ id: string; x: number; y: number }>;
  continuePoints?: Array<{ id: string; rightX: number; midY: number }>;
  breakPoints?: Array<{ id: string; leftX: number; midY: number }>;
  switchBreakPoints?: Array<{ id: string; leftX: number; rightX: number; midY: number }>;
}

export interface Box {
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
export function truncateText(value: string, max = 36): string {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : value;
}

export function measureCard({ scene, statusById }: DrawContext, node: DisplayCardNode): Box {
  const cardW = node.compact ? COMPACT_WIDTH : CARD_WIDTH;
  const lines = wrap(node.title, node.compact ? 28 : 29, node.compact ? 2 : 3);
  const detail = node.detail ? truncateText(node.detail, node.compact ? 32 : 37) : "";
  const choices = placeChoices(node.choices ?? [], cardW);
  const choicesHeight = choices.length ? choices.at(-1)!.offset + 26 : 0;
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
        kind: node.exitKind === "result" && node.kind === "return" ? "result" : node.kind,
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
        ...(choices.length ? { choices } : {}),
      });
      const midY = Math.round(y + height / 2);
      if (node.exitKind === "result") hooks?.resultPoints?.push({ id: node.id, x, y: y + height });
      else if (node.exitKind === "continue") hooks?.continuePoints?.push({ id: node.id, rightX: left + cardW, midY });
      else if (node.exitKind === "break") hooks?.breakPoints?.push({ id: node.id, leftX: left, midY });
      else if (node.exitKind === "switch-break")
        hooks?.switchBreakPoints?.push({ id: node.id, leftX: left, rightX: left + cardW, midY });
    },
  };
}
