import path from "node:path";
import { describe, expect, it } from "vitest";

const workflowPath = path.join(process.cwd(), "examples/workflows/live-smoke/live-smoke.workflow.mjs");

interface AgentCall {
  prompt: string;
  options: {
    agent?: string;
    label: string;
    permissionMode: string;
    workspaceMode: string;
    readOnly: boolean;
    tools: string[];
  };
}

async function loadWorkflow(): Promise<(dsl: unknown, input?: unknown) => Promise<unknown>> {
  const module = (await import(workflowPath)) as {
    default?: (dsl: unknown, input?: unknown) => Promise<unknown>;
  };
  expect(typeof module.default).toBe("function");
  return module.default!;
}

describe("workflow example: live-smoke.workflow.mjs", () => {
  it("uses ordinary full-tool children without capability options", async () => {
    const events: string[] = [];
    const calls: AgentCall[] = [];
    const runWorkflow = await loadWorkflow();

    const result = await runWorkflow(
      {
        phase: (name: string) => events.push(`phase:${name}`),
        log: (message: string) => events.push(`log:${message}`),
        async agent(prompt: string, options: AgentCall["options"]) {
          events.push(`start:${options.label}`);
          calls.push({ prompt, options });
          await Promise.resolve();
          events.push(`end:${options.label}`);
          return `${options.label} inspected the directory`;
        },
      },
      "external install",
    );

    expect(events).toEqual([
      "phase:smoke",
      "log:Live smoke for: external install",
      "start:list cwd entries 1",
      "end:list cwd entries 1",
      "start:list cwd entries 2",
      "end:list cwd entries 2",
    ]);
    expect(calls.map((call) => call.options.agent)).toEqual([undefined, undefined]);
    for (const call of calls) {
      expect(call.options).toMatchObject({
        workspaceMode: "project",
      });
      expect(call.options).not.toHaveProperty("tools");
      expect(call.options).not.toHaveProperty("readOnly");
      expect(call.options).not.toHaveProperty("permissionMode");
      expect(call.prompt).toMatch(/\buse an available tool\b/i);
      expect(call.prompt).toMatch(/\bread-only\b/i);
      expect(call.prompt).toMatch(/\blisting\b/i);
      expect(call.prompt).toMatch(/\bcurrent working directory\b/i);
      expect(call.prompt).not.toMatch(/\b(?:find|ls|glob|bash|sh|shell|powershell)\b/i);
      expect(call.prompt.endsWith("Topic: external install.")).toBe(true);
    }
    expect(result).toEqual({
      topic: "external install",
      ok: true,
      notes: {
        first: "list cwd entries 1 inspected the directory",
        second: "list cwd entries 2 inspected the directory",
      },
    });
  });

  it.each([undefined, " \t "])("preserves the default topic for missing or blank input", async (input) => {
    const prompts: string[] = [];
    const logs: string[] = [];
    const runWorkflow = await loadWorkflow();

    const result = await runWorkflow(
      {
        phase: () => undefined,
        log: (message: string) => logs.push(message),
        async agent(prompt: string, options: AgentCall["options"]) {
          prompts.push(prompt);
          return `${options.label} inspected the directory`;
        },
      },
      input,
    );

    expect(logs).toEqual(["Live smoke for: runtime smoke test"]);
    expect(prompts).toHaveLength(2);
    expect(prompts.every((prompt) => prompt.endsWith("Topic: runtime smoke test."))).toBe(true);
    expect(result).toMatchObject({ topic: "runtime smoke test", ok: true });
  });
});
