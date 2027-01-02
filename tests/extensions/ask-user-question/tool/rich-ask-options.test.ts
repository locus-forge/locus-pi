import { describe, expect, it } from "vitest";
import askUserQuestion from "../../../../extensions/ask-user-question/index.js";
import { createHarness, renderToolResult, runTool } from "../../../test-harness.js";

describe("rich ask options, defaults, and result cards", () => {
  it("honors explicit allowCustom: false in TUI and RPC select and TUI multi-select/timed prompts", async () => {
    // TUI single-select (OperatorQuestionComponent): End lands on last option, not Other.
    const tuiSelect = createHarness();
    askUserQuestion(tuiSelect.pi);
    tuiSelect.customInputQueue.push("G", "\r");
    const selectRes = await runTool(tuiSelect, "ask", {
      question: "Strict choice?",
      kind: "select",
      options: ["alpha", "beta"],
      allowCustom: false,
    });
    expect(selectRes.details?.value).toBe("beta");
    expect(tuiSelect.customRenderFrames.some((frame) => frame.join("\n").includes("Other (type your own)"))).toBe(
      false,
    );

    // RPC single-select omits Other when allowCustom: false.
    const rpcSelect = createHarness(process.cwd(), { mode: "rpc" });
    rpcSelect.ctx.hasUI = true;
    rpcSelect.selectQueue.push("alpha");
    askUserQuestion(rpcSelect.pi);
    const rpcRes = await runTool(rpcSelect, "ask", {
      question: "RPC strict?",
      kind: "select",
      options: ["alpha", "beta"],
      allowCustom: false,
    });
    expect(rpcRes.details?.value).toBe("alpha");
    expect(rpcSelect.selectCalls[0]?.options).toEqual(["alpha", "beta"]);

    // TUI timed select (AskQuestionComponent) omits Other and blocks custom input entry.
    const timedSelect = createHarness();
    askUserQuestion(timedSelect.pi);
    timedSelect.customInputQueue.push("G", "\r");
    const timedRes = await runTool(timedSelect, "ask", {
      question: "Timed strict?",
      kind: "select",
      options: ["alpha", "beta"],
      allowCustom: false,
      timeoutMs: 5000,
    });
    expect(timedRes.details?.value).toBe("beta");
    expect(timedSelect.customRenderFrames.some((frame) => frame.join("\n").includes("Other (type your own)"))).toBe(
      false,
    );

    // TUI multi-select (AskQuestionComponent) omits Other when allowCustom: false.
    const multiSelect = createHarness();
    askUserQuestion(multiSelect.pi);
    multiSelect.customInputQueue.push("G", " ", "G", "\r");
    const multiRes = await runTool(multiSelect, "ask", {
      question: "Multi strict?",
      kind: "multi-select",
      options: ["alpha", "beta"],
      allowCustom: false,
    });
    expect(multiRes.details?.value).toEqual(["beta"]);
    expect(multiSelect.customRenderFrames.some((frame) => frame.join("\n").includes("Other (type your own)"))).toBe(
      false,
    );
  });

  it("pre-selects valid default: string[] entries in rich multi-select and preserves toggle/Done flow", async () => {
    const h = createHarness();
    askUserQuestion(h.pi);
    // Initial cursor lands on first valid default ("beta"), with "beta" & "gamma" pre-checked and Done visible.
    // Toggle "beta" off, move down past "gamma" to Done, submit.
    h.customInputQueue.push(" ", "\x1b[B", "\x1b[B", "\r");

    const result = await runTool(h, "ask", {
      question: "Choose features",
      kind: "multi-select",
      options: ["alpha", "beta", "gamma"],
      default: ["invalid", "beta", "gamma", "beta"],
    });

    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({
      question: "Choose features",
      options: ["alpha", "beta", "gamma"],
      selectedOptions: ["gamma"],
      value: ["gamma"],
      visibleValue: ["gamma"],
    });
    const initialFrame = h.customRenderFrames[0]!.join("\n");
    expect(initialFrame).toContain("[ ] alpha");
    expect(initialFrame).toContain("> [x] beta");
    expect(initialFrame).toContain("[x] gamma");
    expect(initialFrame).toContain("Done selecting");
  });

  it("renders structured result cards for answered rich select/multi-select and keeps human question on cancel", async () => {
    const h = createHarness();
    askUserQuestion(h.pi);
    h.customInputQueue.push("\x1b[B", "\r");

    const answered = await runTool(h, "ask", {
      question: "Pick release channel",
      kind: "select",
      options: ["stable", "beta"],
    });

    expect(answered.details).toMatchObject({
      questionId: expect.stringMatching(/^q_[0-9a-f]+$/),
      question: "Pick release channel",
      options: ["stable", "beta"],
      selectedOptions: ["beta"],
      value: "beta",
    });
    const card = renderToolResult(h.tools.get("ask")!, answered, h.ctx).render(80).join("\n");
    expect(card).toContain("[RESULT] Ask");
    expect(card).toContain("Q: Pick release channel");
    expect(card).toContain("( ) stable");
    expect(card).toContain("(o) beta");
    expect(card).toContain("-> answered");

    // Rich cancel keeps human-readable question alongside questionId (does not overwrite with FNV-1a hash).
    h.customInputQueue.push("\x1b");
    const cancelled = await runTool(h, "ask", {
      question: "Pick release channel",
      kind: "select",
      options: ["stable", "beta"],
    });
    expect(cancelled.isError).toBe(true);
    expect(cancelled.details?.question).toBe("Pick release channel");
    expect(cancelled.details?.questionId).toMatch(/^q_[0-9a-f]+$/);
    const cancelledCard = renderToolResult(h.tools.get("ask")!, cancelled, h.ctx).render(80).join("\n");
    expect(cancelledCard).toContain("[ERROR] Ask");
    expect(cancelledCard).toContain("cancelled");
  });
});
