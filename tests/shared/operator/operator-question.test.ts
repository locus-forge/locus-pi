import { describe, expect, it, vi } from "vitest";
import {
  renderOperatorQuestionAnswer,
  requestOperatorQuestion,
} from "../../../extensions/_shared/operator/input/operator-question.js";
import { createHarness } from "../../test-harness.js";

describe("operator question", () => {
  it("keeps custom entry in the same inline TUI component", async () => {
    const harness = createHarness();
    const input = vi.fn();
    const editor = vi.fn();
    harness.ctx.ui.input = input as never;
    harness.ctx.ui.editor = editor as never;
    harness.customInputQueue.push("\x1b[B", "\r", "custom answer", "\r");

    const result = await requestOperatorQuestion(harness.ctx, {
      subject: "Workflow",
      question: "Choose scope",
      options: [{ label: "Current changes" }],
    });

    expect(result).toEqual({ status: "answered", kind: "custom", answer: "custom answer" });
    expect(renderOperatorQuestionAnswer(result)).toBe("custom answer");
    expect(harness.customComponents).toHaveLength(1);
    expect(harness.customOptions).toEqual([{ overlay: false }]);
    expect(input).not.toHaveBeenCalled();
    expect(editor).not.toHaveBeenCalled();
  });

  it("returns cancelled on Escape without selecting a default", async () => {
    const harness = createHarness();
    harness.customInputQueue.push("\x1b");

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Continue?",
        options: [{ label: "Yes", recommended: true }],
      }),
    ).resolves.toEqual({ status: "cancelled" });
  });

  it("starts a text-only question directly in inline custom entry", async () => {
    const harness = createHarness();
    harness.customInputQueue.push("typed answer", "\r");

    const result = await requestOperatorQuestion(harness.ctx, {
      subject: "Workflow",
      question: "Describe the desired scope",
      options: [],
      allowCustom: true,
    });

    expect(result).toEqual({ status: "answered", kind: "custom", answer: "typed answer" });
    expect(harness.customRenderFrames[0]?.join("\n")).toContain("[INPUT] Workflow");
  });

  it("validates decline labels and preserves cancellation in RPC text entry", async () => {
    const harness = createHarness(process.cwd(), { mode: "rpc" });
    harness.ctx.hasUI = true;
    const spec = { question: "What next?", options: [], allowDecline: true, declineLabel: "End wait" };
    await expect(requestOperatorQuestion(harness.ctx, { ...spec, declineLabel: "Type response" })).rejects.toThrow(
      /decline label/,
    );
    await expect(requestOperatorQuestion(harness.ctx, { ...spec, options: [{ label: "End wait" }] })).rejects.toThrow(
      /decline label/,
    );
    harness.selectQueue.push("End wait", "Type response");
    harness.ctx.ui.input = vi.fn(async () => undefined) as never;
    expect(await requestOperatorQuestion(harness.ctx, spec)).toEqual({ status: "declined" });
    expect(await requestOperatorQuestion(harness.ctx, spec)).toEqual({ status: "cancelled" });
  });

  it("uses native RPC input directly for a text-only question", async () => {
    const harness = createHarness(process.cwd(), { mode: "rpc" });
    harness.ctx.hasUI = true;
    const input = vi.fn(async () => "rpc text");
    harness.ctx.ui.input = input as never;

    const result = await requestOperatorQuestion(
      harness.ctx,
      {
        subject: "Workflow",
        question: "Describe the desired scope",
        options: [],
        allowCustom: true,
      },
      { signal: new AbortController().signal },
    );

    expect(result).toEqual({ status: "answered", kind: "custom", answer: "rpc text" });
    expect(input).toHaveBeenCalledWith("[INPUT] Workflow — Describe the desired scope", "Type a response", {
      signal: expect.any(AbortSignal),
    });
    expect(harness.selectCalls).toEqual([]);
  });

  it("fails honestly in JSON mode", async () => {
    const harness = createHarness(process.cwd(), { mode: "json" });

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Continue?",
        options: [{ label: "Yes" }],
      }),
    ).resolves.toEqual({ status: "unavailable", reason: "no-ui" });
    expect(harness.selectCalls).toEqual([]);
    expect(harness.customComponents).toEqual([]);
  });

  it("rejects ambiguous option contracts before mounting UI", async () => {
    const harness = createHarness();

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Continue?",
        options: [
          { label: "Same", value: "one" },
          { label: "Same", value: "two" },
        ],
      }),
    ).rejects.toThrow("labels and values must be unique");
    expect(harness.customComponents).toEqual([]);
  });

  it("rejects an RPC option whose normalized label collides with the custom choice", async () => {
    const harness = createHarness(process.cwd(), { mode: "rpc" });
    harness.ctx.hasUI = true;

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Continue?",
        options: [{ label: " Other " }],
        allowCustom: true,
        customLabel: "Other",
      }),
    ).rejects.toThrow("custom label must not duplicate");
    expect(harness.selectCalls).toEqual([]);
  });

  it("preserves a literal recommended suffix selected in TUI", async () => {
    const harness = createHarness();
    harness.customInputQueue.push("\r");

    const result = await requestOperatorQuestion(harness.ctx, {
      question: "Choose",
      options: [{ label: "Literal (Recommended)", value: "literal-value" }],
      allowCustom: false,
    });

    expect(result).toEqual({
      status: "answered",
      kind: "option",
      answer: "literal-value",
      label: "Literal (Recommended)",
    });
  });

  it("rejects colliding rendered option labels before mounting TUI", async () => {
    const harness = createHarness();

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Choose",
        options: [
          { label: "Alpha", value: "recommended-alpha", recommended: true },
          { label: "Alpha (Recommended)", value: "literal-alpha" },
        ],
        allowCustom: false,
      }),
    ).rejects.toThrow("rendered option labels must be unique");
    expect(harness.customComponents).toEqual([]);
  });

  it("preserves a literal recommended suffix selected through RPC", async () => {
    const harness = createHarness(process.cwd(), { mode: "rpc" });
    harness.ctx.hasUI = true;
    harness.selectQueue.push("Literal (Recommended)");

    const result = await requestOperatorQuestion(harness.ctx, {
      question: "Choose",
      options: [{ label: "Literal (Recommended)", value: "literal-value" }],
      allowCustom: false,
    });

    expect(result).toEqual({
      status: "answered",
      kind: "option",
      answer: "literal-value",
      label: "Literal (Recommended)",
    });
    expect(harness.selectCalls[0]?.options).toEqual(["Literal (Recommended)"]);
  });

  it("rejects colliding rendered option labels before sending an RPC request", async () => {
    const harness = createHarness(process.cwd(), { mode: "rpc" });
    harness.ctx.hasUI = true;

    await expect(
      requestOperatorQuestion(harness.ctx, {
        question: "Choose",
        options: [
          { label: "Alpha", value: "recommended-alpha", recommended: true },
          { label: "Alpha (Recommended)", value: "literal-alpha" },
        ],
        allowCustom: false,
      }),
    ).rejects.toThrow("rendered option labels must be unique");
    expect(harness.selectCalls).toEqual([]);
  });
});

it("uses an explicit custom label for text-only questions with a decline option", async () => {
  const h = createHarness(process.cwd(), { mode: "rpc" });
  h.ctx.hasUI = true;
  h.selectQueue.push("Write back");
  h.ctx.ui.input = vi.fn(async () => "hello") as never;
  const result = await requestOperatorQuestion(h.ctx, {
    question: "Reply?",
    options: [],
    allowDecline: true,
    customLabel: " Write back ",
  });
  expect(h.selectCalls[0]?.options).toEqual(["Write back", "Decline / Stop waiting"]);
  expect(result).toEqual({ status: "answered", kind: "custom", answer: "hello" });
});
