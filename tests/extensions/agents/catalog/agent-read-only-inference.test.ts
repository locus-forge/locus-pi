import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAgentMarkdown } from "../../../../extensions/_shared/agent-runtime/agents.js";
import { createReadOnlyAgentSessionCapabilities } from "../../../../extensions/_shared/agent-runtime/agent-read-only-policy.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function parseTools(toolsLine?: string, readOnlyLine?: string) {
  const lines = [
    "---",
    "name: test-agent",
    "description: Test agent",
    ...(toolsLine === undefined ? [] : [toolsLine]),
    ...(readOnlyLine === undefined ? [] : [readOnlyLine]),
    "---",
    "Instructions.",
  ];
  return parseAgentMarkdown(lines.join("\n"), "project", "/repo/.agents/agents/test-agent.md");
}

describe("parseAgentMarkdown readOnly inference", () => {
  it("infers readOnly: true only when every declared tool is retained by the host read-only policy", () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), "locus-agent-readonly-"));
    tempRoots.push(projectRoot);
    const knownReadOnlyTools = ["read", "grep", "find", "ls", "git_read", "ast_index", "repository_check", "yield"];

    const parsed = parseTools(`tools: ${knownReadOnlyTools.join(", ")}`);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.definition?.readOnly).toBe(true);

    // None of the tools that triggered readOnly: true may be silently dropped at runtime.
    const capabilities = createReadOnlyAgentSessionCapabilities(projectRoot, parsed.definition!.allowedTools);
    expect(capabilities.tools).toEqual(knownReadOnlyTools);
  });

  it.each([
    ["workflow", "tools: read, workflow"],
    ["task", "tools: read, task"],
    ["spawn_agent", "tools: read, spawn_agent"],
    ["custom tool", "tools: read, custom_mcp_tool"],
    ["unknown search tool", "tools: read, search"],
    ["wildcard", "tools: *"],
    ["bash", "tools: read, bash"],
    ["edit", "tools: read, edit"],
    ["write", "tools: read, write"],
    ["ast_edit", "tools: read, ast_edit"],
    ["resolve", "tools: read, resolve"],
  ])("does not infer readOnly: true when %s is declared without explicit readOnly", (_label, toolsLine) => {
    const parsed = parseTools(toolsLine);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.definition?.readOnly).toBe(false);
  });

  it("defaults readOnly: false when tools are omitted", () => {
    const parsed = parseTools();
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.definition?.allowedTools).toEqual(["*"]);
    expect(parsed.definition?.readOnly).toBe(false);
  });

  it("honors explicit readOnly: true and readOnly: false overrides", () => {
    const forcedReadOnly = parseTools("tools: read, workflow, custom_tool", "readOnly: true");
    expect(forcedReadOnly.diagnostics).toEqual([]);
    expect(forcedReadOnly.definition?.readOnly).toBe(true);

    const forcedWritable = parseTools("tools: read, grep", "readOnly: false");
    expect(forcedWritable.diagnostics).toEqual([]);
    expect(forcedWritable.definition?.readOnly).toBe(false);
  });
});
