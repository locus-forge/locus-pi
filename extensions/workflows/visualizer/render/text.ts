import type { GraphNode } from "../graph.js";

export function wrap(value: string, maxChars = 27, maxLines = 3): string[] {
  const chars = Array.from(value.replace(/\s+/gu, " ").trim());
  if (!chars.length) return [""];
  const lines: string[] = [];
  while (chars.length && lines.length < maxLines) {
    if (chars.length <= maxChars) {
      lines.push(chars.splice(0, chars.length).join("").trim());
      break;
    }
    const cut = chars.slice(0, maxChars + 1).lastIndexOf(" ");
    lines.push(
      chars
        .splice(0, cut >= 6 ? cut : maxChars)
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

export function shortChildName(raw: string): string {
  const trimmed = raw.trim().replace(/^['"]|['"]$/gu, "");
  const parts = trimmed
    .replace(/\.workflow\.mjs$/u, "")
    .split("/")
    .filter((p) => p && p !== "." && p !== "..");
  return parts.at(-1) ?? trimmed;
}

export function humanizeChildName(raw: string): string {
  const base = shortChildName(raw).replace(/[-_]+/gu, " ").trim();
  return base ? base[0]!.toUpperCase() + base.slice(1) : raw;
}

export function cleanRouteLabel(raw: string): string {
  const trimmed = raw.trim();
  return /^["']([^"']+)["']$/u.exec(trimmed)?.[1] ?? trimmed;
}

export function firstCommentSentence(comment: string | undefined): string | undefined {
  if (!comment) return undefined;
  const trimmed = comment.split(/(?<=[.!?])\s+/u)[0]?.trim() ?? comment.trim();
  return trimmed.length > 56 ? trimmed.slice(0, 55).trimEnd() + "…" : trimmed || undefined;
}

export function exitPresentation(node: GraphNode): { title: string; outcome?: "success" | "failure" } {
  const note = firstCommentSentence(node.comment);
  if (node.kind !== "return") return { title: note ?? node.title };
  const raw = node.title.trim();
  const { status, reason, ok } = node.returnInfo ?? {};
  if (status && reason) return { title: status + " · " + reason };
  if (reason) return { title: reason };
  if (status) return { title: "return " + status };
  if (node.failedResult) return { title: note ?? "Return failed result", outcome: "failure" };
  if (ok) return { title: note ?? "Return result", outcome: "success" };
  if (note) return { title: note };
  return { title: raw.replace(/^return\s+/u, "").replace(/;\s*$/u, "") || "return" };
}

export function cleanDisplayTitle(raw: string): string {
  const trimmed = raw.trim();
  return /^`([\s\S]+)`$/u.exec(trimmed)?.[1]!.trim() ?? trimmed;
}

export function cleanBranchCondition(raw: string, comment?: string): string {
  const note = firstCommentSentence(comment);
  if (note) return note;
  const trimmed = raw.replace(/\s+/gu, " ").trim();
  const inner = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1).trim() : trimmed;
  const eq = /^([\w.]+)\s*===\s*(["'][^"']+["']|\w+)$/u.exec(inner);
  if (eq) return `${eq[1]} = ${eq[2]!.replace(/^["']|["']$/gu, "")}?`;
  const neq = /^([\w.]+)\s*!==\s*(["'][^"']+["']|\w+)$/u.exec(inner);
  if (neq) return `${neq[1]} ≠ ${neq[2]!.replace(/^["']|["']$/gu, "")}?`;
  return inner;
}

export function compactLoopCondition(raw: string): string {
  return raw
    .replace(/\(\s+/gu, "(")
    .replace(/\s+\)/gu, ")")
    .replace(/\s*;\s*/gu, "; ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function buildAgentDetail(node: GraphNode, extra?: string): string {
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
