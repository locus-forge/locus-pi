import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export interface ExtensionContext {
  cwd?: string;
  session?: { projectRoot: string };
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface ExtensionAPI {
  registerTool(tool: {
    name: string;
    description: string;
    parameters: TSchema;
    approval: "read" | ((args: unknown) => "read" | { tier: "write"; reason: string });
    formatApprovalDetails?: (args: unknown) => string[];
    execute(
      id: string,
      params: unknown,
      signal: AbortSignal | undefined,
      update: unknown,
      ctx: ExtensionContext,
    ): Promise<ToolResult>;
  }): void;
}

export function getProjectRoot(ctx: ExtensionContext): string {
  return ctx.session?.projectRoot ?? ctx.cwd ?? process.cwd();
}

export function textResult(text: string, details?: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], ...(details && { details }) };
}

export function errorResult(text: string, details?: Record<string, unknown>): ToolResult {
  return { ...textResult(text, details), isError: true };
}

export function validateParams<T extends TSchema>(
  schema: T,
  params: unknown,
): { ok: true; value: Static<T> } | { ok: false; result: ToolResult } {
  const errors = [...Value.Errors(schema, params)].map(({ path, message }) => ({ path: path || "/", message }));
  if (!errors.length) return { ok: true, value: params as Static<T> };
  const message = errors.map((error) => `- ${error.path}: ${error.message}`).join("\n");
  return { ok: false, result: errorResult(`Validation failed:\n${message}`, { errors }) };
}

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]+?-----END [A-Z ]+ PRIVATE KEY-----/g, "[REDACTED:private-key]"],
  [/sk-[A-Za-z0-9]{32,}/g, "[REDACTED:openai-key]"],
  [/gh[pousr]_[A-Za-z0-9]{36,}/g, "[REDACTED:github-token]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED:aws-key]"],
  [/eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "[REDACTED:jwt]"],
  [/[a-z]+:\/\/[^:\s]+:[^@\s]+@/gi, "[REDACTED:connection-string]@"],
  [/(password|passwd|pwd|secret)\s*=\s*['\"][^'\"]+['\"]/gi, "$1=[REDACTED:password]"],
  [/((?:api[_-]?key|token|secret|auth)[A-Za-z0-9_\-]*\s*[:=]\s*)[A-Za-z0-9_\-]{32,}/gi, "$1[REDACTED:api-key]"],
  [/(--(?:token|password|secret|api-key)=)[^\s]+/gi, "$1[REDACTED:cli-secret]"],
];

export function safeToolText(text: string, maxBytes: number) {
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
  const lines = text.split(/\r?\n/);
  const maxLines = 2000;
  const truncated = lines.length > maxLines;
  if (truncated) text = `${lines.slice(0, maxLines).join("\n")}\n[TRUNCATED:lines ${lines.length - maxLines}]`;
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return { text, truncated };
  let end = Math.max(0, maxBytes - 64);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: `${bytes.toString("utf8", 0, end)}\n[TRUNCATED:bytes ${bytes.length - end}]`, truncated: true };
}
