/** Real Pi loop and workflow bridge, with local Responses events and a counted work tool. */
import { expect, it, vi } from "vitest";
import { agentLiveStore } from "../../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { rawTurn, structuredSdk } from "../../../../fixtures/agent-runtime/structured-sdk.js";

const options = { label: "gate", choice: ["accept", "revise", "blocked"] };
const fallback = { ...options, choiceFallback: "blocked" };
const submit = (value: string, reason?: unknown) => rawTurn([JSON.stringify({ value, reason })]);
const malformed = () => rawTurn(["{}"]);
const work = () => rawTurn(["{}"], "completed", [], ["fixture_work"]);
const control = (events: object[][], tweak?: Parameters<typeof structuredSdk>[2]) =>
  structuredSdk(fallback, events, tweak);

it("ends a valid submission without asking for prose, even at the turn limit", async () => {
  const result = await structuredSdk({ ...options, maxTurns: 1 }, [submit("accept"), submit("revise")]);
  expect(result.value).toBe("accept");
  expect(result.counters).toMatchObject({ prompts: 1, generations: 1, tools: 1 });
  expect(result.journal.at(-1)).toMatchObject({
    callId: "call-0001",
    choiceDecision: { source: "validated", value: "accept", attempts: 1 },
  });
});

it.each(["accept", "revise", "check later"])("returns a public reason for %s in the same turn", async (value) => {
  const reason = "  Evidence from the report.\n<details> & other text.  ";
  const r = await structuredSdk(
    { label: "review", choice: ["accept", "revise", "check later"], result: "decision", maxTurns: 1 },
    [submit(value, reason)],
  );
  expect(r.error).toBeUndefined();
  expect(r.value).toEqual({ decision: value, reason });
  expect(Object.isFrozen(r.value)).toBe(true);
  expect(r.counters).toMatchObject({ sessions: 1, physical: 1, prompts: 1, generations: 1, tools: 1 });
  expect(r.journal.at(-1)?.choiceDecision).toEqual({
    value,
    agentReason: reason,
    source: "validated",
    returnVia: "tool",
    attempts: 1,
  });
  expect(r.replayRecord).toMatchObject([{ ok: true, text: JSON.stringify({ value, reason }) }]);
  const payload = r.payloads[0] as { input: { type?: string; tools?: { name: string }[] }[] };
  const tools = payload.input.find((item) => item.type === "additional_tools")?.tools;
  expect(tools?.find((tool) => tool.name === "workflow_return")).toMatchObject({
    description: expect.stringContaining("reason alongside value"),
    parameters: {
      properties: { reason: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
  });
});

it("keeps a string for existing callers and leaves omitted reasons absent from detailed results", async () => {
  const ordinary = await control([submit("accept", "Checks passed.")]);
  expect(ordinary.value).toBe("accept");
  expect(ordinary.journal.at(-1)?.choiceDecision?.agentReason).toBe("Checks passed.");
  const terse = await structuredSdk({ ...options, result: "decision" }, [submit("revise")]);
  expect(terse.value).toStrictEqual({ decision: "revise" });
  expect(terse.journal.at(-1)?.choiceDecision).not.toHaveProperty("agentReason");
  expect(terse.replayRecord).toMatchObject([{ ok: true, text: '"revise"' }]);
});

it.each([null, 1, false, "", "  \n", {}, ["text"]])(
  "rejects an invalid reason (%j) without coercion",
  async (reason) => {
    const r = await structuredSdk({ ...options, result: "decision" }, [
      submit("accept", reason),
      submit("revise", "Missing tests."),
    ]);
    expect(r.value).toEqual({ decision: "revise", reason: "Missing tests." });
    expect(r.counters).toMatchObject({ sessions: 1, generations: 2 });
    expect(r.journal.find((l) => l.choiceRejection)?.choiceRejection).toEqual({
      attempt: 1,
      reason: "invalid-arguments",
    });
    expect(r.journal.at(-1)?.choiceDecision).toMatchObject({ agentReason: "Missing tests.", attempts: 2 });
  },
);

it("discards reasons from rejected proposals on repair and on fallback", async () => {
  for (const exhausted of [false, true]) {
    const r = await structuredSdk({ ...fallback, result: "decision" }, [
      submit("accept ", "Rejected explanation"),
      exhausted ? rawTurn(['{"value":"accept","reason":"Rejected explanation","extra":1}']) : submit("accept"),
    ]);
    expect(r.value).toStrictEqual({ decision: exhausted ? "blocked" : "accept" });
    expect(JSON.stringify([r.journal, r.replayRecord])).not.toContain("Rejected explanation");
    const decision = r.journal.at(-1)?.choiceDecision;
    expect(decision).not.toHaveProperty("agentReason");
    if (exhausted) {
      expect(decision).toMatchObject({ source: "fallback", reason: "output-contract-exhausted" });
      expect(r.replayRecord).toMatchObject([{ ok: false }]);
    } else expect(decision).toMatchObject({ source: "validated", attempts: 2 });
  }
});

it("requires duplicate submissions to agree on the optional reason too", async () => {
  const first = '{"value":"accept","reason":"All checks passed."}';
  const same = await control([rawTurn([first, '{"reason":"All checks passed.","value":"accept"}'])]);
  expect(same.value).toBe("accept");
  expect(same.journal.at(-1)?.choiceDecision?.agentReason).toBe("All checks passed.");
  for (const other of ['{"value":"accept"}', '{"value":"accept","reason":"Different."}']) {
    const r = await control([rawTurn([first, other])]);
    expect(r.error).toMatchObject({ result: { failureCause: "output-contract-conflict" } });
    expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
  }
});

it("keeps ordinary work before the submission and enforces the turn cap before the next request", async () => {
  const allowed = await control([work(), submit("revise")]);
  expect(allowed.value).toBe("revise");
  expect(allowed.counters).toMatchObject({ generations: 2, effects: 1 });
  const stopped = await structuredSdk({ ...fallback, maxTurns: 1 }, [work(), work(), submit("accept")]);
  expect(stopped.error).toMatchObject({ result: { failureCause: "assistant-turn-budget" } });
  expect(stopped.counters).toMatchObject({ generations: 1, effects: 1 });
});

it.each(["sequential", "parallel"] as const)("blocks mixed %s batches in either order before work", async (mode) => {
  for (const first of [true, false]) {
    const items = [
      ["workflow_return", '{"value":"accept"}'],
      ["fixture_work", "{}"],
    ] as const;
    const batch = first ? items : [...items].reverse();
    const mixed = rawTurn(
      batch.map((b) => b[1]),
      "completed",
      [],
      batch.map((b) => b[0]),
    );
    const result = await control([mixed, submit("revise")], (s) => {
      s.agent.toolExecution = mode;
    });
    expect(result.counters).toMatchObject({ effects: 0, tools: 1, generations: 2, prompts: 2, sessions: 1 });
    expect(result.value).toBe("revise");
    expect(result.journal.find((l) => l.choiceRejection)).toMatchObject({
      callId: "call-0001",
      choiceRejection: { attempt: 1, reason: "mixed-tools" },
    });
    expect(result.journal.at(-1)?.choiceDecision).toMatchObject({ source: "validated", attempts: 2 });
  }
});

it.each([
  ["invalid", submit("other")],
  ["malformed", malformed()],
  ["empty", rawTurn([])],
] as const)("ends the only repair even when it requests an inactive work tool after %s", async (_, first) => {
  const r = await control([first, work(), submit("accept")]);
  expect(r.counters).toMatchObject({ generations: 2, effects: 0, prompts: 2, sessions: 1 });
  expect(r.value).toBe("blocked");
  expect(r.journal.filter((l) => l.choiceRejection).map((l) => l.choiceRejection?.attempt)).toEqual([1, 2]);
  expect(r.journal.find((l) => l.choiceRejection?.attempt === 2)?.choiceRejection?.reason).toBe("work-during-repair");
});

it("charges host-rejected arguments and throws without fallback even if blocked is a member", async () => {
  const r = await structuredSdk(options, [malformed(), malformed(), submit("accept")]);
  expect(r.counters).toMatchObject({ generations: 2, tools: 0 });
  expect(r.value).toBeUndefined();
  expect(r.error).toMatchObject({ result: { failureCause: "output-contract-exhausted" } });
  expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
  expect(r.journal.filter((l) => l.choiceRejection).map((l) => l.choiceRejection?.reason)).toEqual([
    "invalid-arguments",
    "invalid-arguments",
  ]);
});

it("accepts identical returns once and refuses disagreement or a malformed sibling in either order", async () => {
  const good = '{"value":"accept"}';
  const ok = await control([rawTurn([good, good])]);
  expect(ok.value).toBe("accept");
  expect(ok.counters.generations).toBe(1);
  expect(ok.acceptance?.attempts).toBe(1);
  for (const batch of [
    [good, "{}"],
    ["{}", good],
    [good, '{"value":"revise"}'],
  ]) {
    const r = await control([rawTurn(batch)]);
    expect(r.error).toMatchObject({ result: { failureCause: "output-contract-conflict" } });
    expect(r.counters.generations).toBe(1);
    expect(r.acceptance).toBeUndefined();
  }
});

it.each(["denied", "failed-result", "truncated", "missing", "provider"] as const)(
  "does not turn %s into fallback",
  async (issue) => {
    const r = await control(
      [
        issue === "truncated"
          ? rawTurn(['{"value":"accept"}'], "incomplete")
          : issue === "provider"
            ? rawTurn([], "failed")
            : submit("accept"),
      ],
      (s) => {
        if (issue === "denied") s.agent.beforeToolCall = async () => ({ block: true, reason: "policy" });
        if (issue === "failed-result") s.agent.afterToolCall = async () => ({ isError: true });
        if (issue === "missing") s.setActiveToolsByName(["fixture_work"]);
      },
    );
    const expected = {
      denied: "output-refused",
      "failed-result": "output-refused",
      truncated: "output-incomplete",
      missing: "output-contract-unavailable",
      provider: "provider-error",
    };
    expect(r.error).toMatchObject({ result: { failureCause: expected[issue] } });
    expect(r.counters.generations).toBe(issue === "missing" ? 0 : 1);
    expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
    expect(r.acceptance).toBeUndefined();
  },
);

it.each(["steer", "followUp"] as const)("refuses a queued %s after submission or correction", async (method) => {
  for (const repair of [false, true]) {
    const r = await control([...(repair ? [malformed()] : []), submit("accept"), submit("revise")], (s) => {
      let queued = false;
      s.agent.finishTurn = ({ toolResults }) => {
        if (!queued && toolResults.some((t) => !t.isError)) {
          queued = true;
          s.agent[method]({ role: "user", content: "Reconsider", timestamp: Date.now() });
        }
      };
    });
    expect(r.counters.generations).toBe(repair ? 2 : 1);
    expect(r.error).toMatchObject({ result: { failureCause: "output-protocol-unknown" } });
    expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
  }
});

it.each([false, true])(
  "operator cancellation during export wins over a choice or fallback (exhausted=%s)",
  async (exhausted) => {
    let cancelled = false;
    const r = await control(exhausted ? [malformed(), malformed()] : [submit("accept", "Cancelled result")], (s) => {
      const original = s.exportToJsonl.bind(s);
      s.exportToJsonl = (...args) => {
        const path = original(...args);
        cancelled = [...agentLiveStore.rows.keys()].some((id) => agentLiveStore.cancel(id));
        return path;
      };
    });
    expect(cancelled).toBe(true);
    expect(r.error).toMatchObject({ result: { status: "cancelled", failureCause: "cancelled" } });
    expect(r.journal.some((l) => l.choiceDecision || l.outputAcceptance)).toBe(false);
    expect(r.replayRecord).toMatchObject([{ ok: false }]);
  },
);

it("the author may choose revise or omit fallback entirely without a blocked member", async () => {
  const route = { label: "route", choice: ["accept", "revise"] };
  const stops = await structuredSdk(route, [rawTurn([]), rawTurn([])]);
  expect(stops.error).toMatchObject({
    name: "WorkflowAgentExecutionError",
    result: { failureCause: "output-contract-exhausted" },
  });
  const r = await structuredSdk({ ...route, choiceFallback: "revise" }, [rawTurn([]), rawTurn([])]);
  expect(r.value).toBe("revise");
  expect(r.journal.at(-1)?.choiceDecision).toMatchObject({ source: "fallback", value: "revise" });
});

it("fails before execution if a prior hook drops control of choice completion", async () => {
  const r = await control([submit("accept")], (s) => {
    s.agent.prepareRequest = () => {
      delete s.agent.finishTurn;
    };
  });
  expect(r.counters.generations).toBe(0);
  expect(r.error).toMatchObject({ result: { failureCause: "output-protocol-unknown" } });
});

it("rejects unmatched final tool results before exposing the choice", async () => {
  const r = await control([submit("accept")], (s) => {
    s.agent.finishTurn = ({ toolResults }) => {
      toolResults[0]!.toolCallId = "different";
    };
  });
  expect(r.value).toBeUndefined();
  expect(r.error).toMatchObject({ result: { failureCause: "output-protocol-unknown" } });
});

it("requires a remaining tool slot before generating more research or a correction", async () => {
  for (const first of [submit("wrong"), malformed(), work()]) {
    const r = await structuredSdk({ ...fallback, maxToolCalls: 1 }, [first, rawTurn([]), rawTurn([])]);
    expect(r.counters.generations).toBe(1);
    expect(r.error).toMatchObject({ result: { failureCause: "tool-call-budget" } });
    expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
  }
  const last = await structuredSdk({ ...fallback, maxToolCalls: 1 }, [submit("accept")]);
  expect(last.value).toBe("accept");
});

it("requires an own fallback declaration even when the prototype supplies a valid member", async () => {
  const inherited = Object.assign(Object.create({ choiceFallback: "accept" }), options);
  const r = await structuredSdk(inherited, [rawTurn([]), rawTurn([])]);
  expect(r.error).toMatchObject({ result: { failureCause: "output-contract-exhausted" } });
  expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
});

it.each(["executable", "declaration"] as const)(
  "checks the effective %s on the first and repair requests",
  async (missing) => {
    for (const target of [1, 2]) {
      let count = 0;
      const r = await control([malformed(), malformed()], (s) => {
        s.agent.prepareRequest = ({ context }) => {
          if (++count !== target) return;
          return {
            context:
              missing === "executable"
                ? { ...context, tools: [] }
                : { ...context, messages: context.messages.filter((m) => m.role !== "system") },
          };
        };
      });
      expect(r.counters.generations).toBe(target - 1);
      expect(r.error).toMatchObject({ result: { failureCause: "output-protocol-unknown" } });
      expect(r.value).toBeUndefined();
    }
  },
);

it.each(["denied-work", "failed-rejection", "altered-arguments"] as const)(
  "an independent host fault cannot be repaired or replaced by a default (%s)",
  async (mode) => {
    const r = await control(
      [mode === "denied-work" ? work() : submit("invalid"), submit("invalid"), submit("accept")],
      (s) => {
        if (mode === "denied-work")
          s.agent.beforeToolCall = async ({ toolCall }) =>
            toolCall.name === "fixture_work" ? { block: true, reason: "denied" } : undefined;
        if (mode === "failed-rejection")
          s.agent.afterToolCall = async () => {
            throw new Error("result hook failed");
          };
        if (mode === "altered-arguments")
          s.agent.beforeToolCall = async ({ args }) => {
            (args as { value: string }).value = "other";
            return undefined;
          };
      },
    );
    expect(r.counters.generations).toBe(1);
    expect(r.error).toMatchObject({ result: { failureCause: "output-refused" } });
    expect(r.journal.some((l) => l.choiceDecision || l.choiceRejection)).toBe(false);
  },
);

it.each(["rewritten", "blank-id"] as const)("refuses %s proposals modified during admission", async (mode) => {
  const r = await control([submit("invalid")], (s) => {
    s.agent.beforeToolCall = async ({ args, toolCall }) => {
      if (mode === "blank-id") toolCall.id = "  ";
      else {
        toolCall.arguments.value = "accept";
        (args as { value: string }).value = "accept";
      }
      return undefined;
    };
  });
  expect(r.error).toBeDefined();
  expect(r.journal.some((l) => l.choiceDecision)).toBe(false);
});

it.each([false, true])("checks the deadline again after synchronous cleanup (fallback=%s)", async (exhausted) => {
  const now = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(now);
  try {
    const r = await structuredSdk(
      { ...fallback, timeoutMs: 60_000 },
      exhausted ? [malformed(), malformed()] : [submit("accept")],
      (s) => {
        const dispose = s.dispose.bind(s);
        s.dispose = () => {
          dispose();
          clock.mockReturnValue(now() + 120_000);
        };
      },
    );
    expect(r.error).toMatchObject({ result: { failureCause: "call-timeout" } });
    expect(r.journal.some((l) => l.choiceDecision || l.outputAcceptance)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
