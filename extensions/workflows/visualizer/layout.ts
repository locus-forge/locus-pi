import type { GraphNode } from "./graph.js";

const width = 266,
  gap = 38;
interface Card {
  id: string;
  kind: string;
  x: number;
  y: number;
  height: number;
  lines: string[];
  detail: string;
}
interface Edge {
  id: string;
  target: string;
  path: string;
  kind: string;
}
interface Box {
  width: number;
  height: number;
  draw: (x: number, y: number) => void;
}
export interface Scene {
  width: number;
  height: number;
  cardWidth: number;
  cards: Card[];
  edges: Edge[];
  loops: { x: number; y: number; width: number; height: number }[];
}

function wrap(value: string) {
  const chars = Array.from(value.replace(/\s+/gu, " ").trim());
  const lines: string[] = [];
  while (chars.length && lines.length < 3) {
    const cut = chars.length <= 26 ? chars.length : Math.max(16, chars.slice(0, 27).lastIndexOf(" "));
    lines.push(chars.splice(0, cut).join("").trim());
  }
  if (chars.length) lines[lines.length - 1] += "…";
  return lines;
}

/** Measure bottom-up. Each subtree owns its lane width including any feedback gutter. */
export function layoutWorkflowGraph(nodes: GraphNode[]): Scene {
  const scene: Scene = { width: 0, height: 0, cardWidth: width, cards: [], edges: [], loops: [] };
  function edge(id: string, target: string, path: string, kind = "flow") {
    scene.edges.push({ id, target, path, kind });
  }
  function sequence(steps: GraphNode[]): Box {
    const boxes = steps.map(measure);
    const height = boxes.reduce((h, b) => h + b.height + gap, 0) - gap;
    return {
      width: Math.max(width, ...boxes.map((b) => b.width)),
      height: Math.max(0, height),
      draw(x, y) {
        boxes.forEach((box, i) => {
          const step = steps[i]!;
          box.draw(x, y);
          y += box.height;
          const next = steps[i + 1];
          if (next && !["return", "throw", "break", "continue"].includes(step.kind))
            edge(step.id + "-next", next.id, `M${x} ${y}v${gap}`);
          y += gap;
        });
      },
    };
  }
  function measure(step: GraphNode): Box {
    const lanes = step.lanes.filter((l) => l.length);
    const columns = lanes.map(sequence);
    const total = columns.reduce((w, b) => w + b.width + gap, 0) - gap;
    const loop = step.kind === "loop";
    const lines = wrap(step.title);
    const detail = [
      step.badge,
      step.label !== step.title ? step.label : undefined,
      step.options?.modelRole ?? step.options?.model,
      step.options?.concurrency ? `×${step.options.concurrency}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    const header = 46 + lines.length * 19 + (detail ? 19 : 0) + (step.kind === "agent" ? 20 : 0);
    const height = header + (columns.length ? gap * 2 + Math.max(...columns.map((b) => b.height)) : 0);
    const span = Math.max(width, total) + (loop ? 100 : 0);
    return {
      width: span,
      height,
      draw(x, y) {
        scene.cards.push({
          id: step.id,
          kind: step.kind,
          x: x - width / 2,
          y,
          height: header,
          lines,
          detail: detail.length > 32 ? detail.slice(0, 31) + "…" : detail,
        });
        if (!columns.length) return;
        const start = y + header,
          end = y + height;
        let left = x - total / 2;
        columns.forEach((column, i) => {
          const lane = lanes[i]!,
            mid = left + column.width / 2;
          edge(step.id + "-fork-" + i, lane[0]!.id, `M${x} ${start}v19H${mid}v19`, "fork");
          column.draw(mid, start + gap);
          const last = lane.at(-1)!;
          // A saved child's return joins its caller. A return inside a guard exits this workflow.
          const terminates =
            ["if", "switch", "loop"].includes(step.kind) &&
            ["return", "throw", "break", "continue"].includes(last.kind);
          if (!terminates)
            edge(
              step.id + "-join-" + i,
              last.id,
              `M${mid} ${start + gap + column.height}V${end - 18}H${x}V${end}`,
              "join",
            );
          left += column.width + gap;
        });
        if (loop) {
          scene.loops.push({ x: x - span / 2 + 30, y: y - 10, width: span - 60, height: height + 16 });
          edge(
            step.id + "-feedback",
            step.id,
            `M${x} ${end - 18}H${x + span / 2}V${y + 24}H${x + width / 2}`,
            "feedback",
          );
        }
      },
    };
  }
  const tree = sequence(nodes);
  scene.width = tree.width + 48;
  scene.height = tree.height + 48;
  tree.draw(scene.width / 2, 24);
  return scene;
}

/** Static map for readers with scripting disabled. SVG element and attribute
 * names are fixed here. Workflow values can enter text and quoted attributes only. */
export function renderSnapshotSvg(scene: Scene, nodes: GraphNode[]): string {
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;")
      .replaceAll("\u2028", "&#8232;")
      .replaceAll("\u2029", "&#8233;");
  const statuses = new Map(nodes.map((node) => [node.id, node.status ?? ""]));
  const parts = scene.loops.map(
    (loop) => `<rect class="loop" rx="20" x="${loop.x}" y="${loop.y}" width="${loop.width}" height="${loop.height}"/>`,
  );
  for (const edge of scene.edges) {
    parts.push(
      `<path data-edge-id="${escape(edge.id)}" class="${escape(edge.kind)}" d="${escape(edge.path)}" data-status="${escape(statuses.get(edge.target) ?? "")}"/>`,
    );
  }
  for (const card of scene.cards) {
    const status = escape(statuses.get(card.id) ?? "");
    parts.push(`<g data-node-id="${escape(card.id)}" data-kind="${escape(card.kind)}" data-status="${status}" transform="translate(${card.x} ${card.y})">
      <rect width="${scene.cardWidth}" height="${card.height}" rx="12"/>
      <text x="16" y="21" class="kind">${escape(card.kind.toUpperCase())}</text>
      <text x="250" y="21" class="kind" text-anchor="end">${status}</text>`);
    let y = 43;
    for (const line of card.lines) {
      parts.push(`<text x="16" y="${y}">${escape(line)}</text>`);
      y += 19;
    }
    if (card.detail) parts.push(`<text x="16" y="${y}" class="small">${escape(card.detail)}</text>`);
    parts.push("</g>");
  }
  return parts.join("");
}
