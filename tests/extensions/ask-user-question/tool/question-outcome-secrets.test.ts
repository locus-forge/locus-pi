import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import askUserQuestion from "../../../../extensions/ask-user-question/index.js";
import { sessionJsonlPath } from "../../../../extensions/_shared/host/files.js";
import { clearDevEvents, getDevEvents } from "../../../../extensions/_shared/runtime/event-bus.js";
import { createHarness, renderToolResult, runTool } from "../../../test-harness.js";

const cases = ["select", "multi-select", "custom-select", "custom-multi-select", "text", "editor"] as const;

describe.each(["tui", "rpc"] as const)("%s secret question outcomes", (mode) => {
  const roots: string[] = [];
  beforeEach(() => {
    process.env.LOCUS_PI_SESSION_STORE = "jsonl";
    clearDevEvents();
  });
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    delete process.env.LOCUS_PI_SESSION_STORE;
    clearDevEvents();
  });

  it.each(cases.filter((kind) => mode === "tui" || (kind !== "text" && kind !== "editor")))(
    "masks %s before either journal receives an answer",
    async (scenario) => {
      const root = mkdtempSync(path.join(tmpdir(), "locus-question-secret-"));
      roots.push(root);
      const h = createHarness(root, { mode });
      h.ctx.hasUI = true;
      askUserQuestion(h.pi);
      const secret = `SYNTHETIC_ONLY_${mode}_${scenario}_ANSWER`;
      const custom = scenario.startsWith("custom-");
      const kind = scenario.replace("custom-", "") as "select" | "multi-select" | "text" | "editor";
      const options = custom ? ["one", "two"] : [secret, "two"];
      h.ctx.ui.input = async () => ({ value: secret, cancelled: false });
      h.ctx.ui.editor = async () => ({ value: secret, cancelled: false });
      if (mode === "rpc") {
        h.selectQueue.push(
          ...(custom
            ? ["Other (type your own)"]
            : kind === "multi-select"
              ? [`[ ] ${secret}`, "Done selecting"]
              : [secret]),
        );
      } else if (custom) {
        h.customInputQueue.push("\x1b[B", "\x1b[B", "\r", secret, "\r");
      } else if (kind === "multi-select") {
        h.customInputQueue.push(" ", "\x1b[B", "\x1b[B", "\r");
      } else {
        h.customInputQueue.push("\r");
      }
      // Capture at the actual append boundary: mutating a record afterwards cannot
      // make a previously transmitted secret pass this assertion.
      const writes: string[] = [];
      const appendEntry = h.pi.appendEntry.bind(h.pi);
      h.pi.appendEntry = async (type, data) => {
        writes.push(JSON.stringify({ type, data }));
        return appendEntry(type, data);
      };

      const result = await runTool(h, "ask", { question: "Secret answer?", kind, options, sensitivity: "secret" });
      const jsonl = readFileSync(sessionJsonlPath(root), "utf8");
      const rendered = renderToolResult(h.tools.get("ask")!, result, h.ctx).render(100).join("\n");
      const surfaces = { result, writes, jsonl, rendered, events: getDevEvents(), notifications: h.notifications };
      for (const [name, surface] of Object.entries(surfaces)) {
        expect.soft(JSON.stringify(surface), name).not.toContain(secret);
      }
      expect(result.isError).not.toBe(true);
      expect(result.details?.value).toBeUndefined();
      expect(JSON.stringify(result.details?.visibleValue)).toContain("[REDACTED:secret-answer]");
      expect(writes).toHaveLength(1);
      expect(jsonl.split("\n").filter((line) => line.includes('"type":"decision"'))).toHaveLength(1);
      expect(h.entries[0]).toMatchObject({ data: { answer: "[REDACTED:secret-answer]", status: "answered" } });
      expect(getDevEvents().filter((event) => event.type === "ask:answered")).toHaveLength(1);
    },
  );
});

describe("secret-pattern redaction across internal, public, and OMP ask channels", () => {
  const roots: string[] = [];
  beforeEach(() => {
    process.env.LOCUS_PI_SESSION_STORE = "jsonl";
    clearDevEvents();
  });
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    delete process.env.LOCUS_PI_SESSION_STORE;
    clearDevEvents();
  });

  const secretSamples = [
    ["openai-key", `use ${"sk"}-1234567890abcdef1234567890abcdef1234 now`, "[REDACTED:openai-key]"],
    ["github-token", `${"ghp"}_1234567890abcdef1234567890abcdef1234`, "[REDACTED:github-token]"],
    ["aws-key", `key ${"AKIA"}IOSFODNN7EXAMPLE`, "[REDACTED:aws-key]"],
    [
      "jwt",
      `${"eyJ"}hbGciOiJIUzI1NiJ9.${"eyJ"}zdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U`,
      "[REDACTED:jwt]",
    ],
    [
      "private-key",
      `${"-----BEGIN"} ${"RSA PRIVATE KEY-----"}\nMIIEowIBAAKCAQEAtest\n${"-----END"} ${"RSA PRIVATE KEY-----"}`,
      "[REDACTED:private-key]",
    ],
    ["password", 'password="super-secret-value"', "[REDACTED:password]"],
  ] as const;

  it.each(secretSamples)(
    "redacts %s in rich internal/public text answers before journal persistence and tool return",
    async (_label, rawSecret, marker) => {
      for (const sensitivity of [undefined, "public"] as const) {
        const root = mkdtempSync(path.join(tmpdir(), "locus-question-pattern-"));
        roots.push(root);
        const h = createHarness(root);
        h.ctx.hasUI = true;
        h.ctx.ui.input = async () => ({ value: rawSecret, cancelled: false });
        askUserQuestion(h.pi);

        const writes: string[] = [];
        const appendEntry = h.pi.appendEntry.bind(h.pi);
        h.pi.appendEntry = async (type, data) => {
          writes.push(JSON.stringify({ type, data }));
          return appendEntry(type, data);
        };

        const result = await runTool(h, "ask", {
          question: "Provide config note",
          kind: "text",
          ...(sensitivity === undefined ? {} : { sensitivity }),
        });

        const jsonl = readFileSync(sessionJsonlPath(root), "utf8");
        const rendered = renderToolResult(h.tools.get("ask")!, result, h.ctx).render(100).join("\n");
        const surfaces = { result, writes, jsonl, rendered, entries: h.entries };
        for (const [name, surface] of Object.entries(surfaces)) {
          const text = JSON.stringify(surface);
          expect(text, name).not.toContain(rawSecret);
          expect(text, name).toContain(marker);
        }
        expect(result.details?.value).toContain(marker);
        expect(result.details?.visibleValue).toContain(marker);
      }
    },
  );

  it("redacts secret patterns across OMP single/multi answers, custom input, details, content, and JSONL", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "locus-question-omp-pattern-"));
    roots.push(root);
    const h = createHarness(root);
    askUserQuestion(h.pi);

    const openAiKey = `${"sk"}-1234567890abcdef1234567890abcdef1234`;
    const ghToken = `${"ghp"}_1234567890abcdef1234567890abcdef1234`;

    // Single OMP custom input
    h.customInputQueue.push("\x1b[B", "\r", `token ${openAiKey}`, "\r");
    const single = await runTool(h, "ask", {
      questions: [{ id: "cfg", question: "Config?", options: [{ label: "default" }] }],
    });

    // Multi OMP batch: one option with ghToken, one benign option
    h.customInputQueue.push("\r", "\r");
    const batch = await runTool(h, "ask", {
      questions: [
        { id: "tok", question: "Token?", options: [{ label: `use ${ghToken}` }] },
        { id: "env", question: "Env?", options: [{ label: "staging" }] },
      ],
    });

    const jsonl = readFileSync(sessionJsonlPath(root), "utf8");
    const singleRendered = renderToolResult(h.tools.get("ask")!, single, h.ctx).render(100).join("\n");
    const batchRendered = renderToolResult(h.tools.get("ask")!, batch, h.ctx).render(100).join("\n");
    const combined = JSON.stringify({ single, batch, entries: h.entries, jsonl, singleRendered, batchRendered });

    expect(combined).not.toContain(openAiKey);
    expect(combined).not.toContain(ghToken);
    expect(single.details?.customInput).toBe("token [REDACTED:openai-key]");
    expect(single.content[0]).toMatchObject({ text: "User provided custom input: token [REDACTED:openai-key]" });
    expect(batch.details?.results).toMatchObject([
      { id: "tok", selectedOptions: ["use [REDACTED:github-token]"] },
      { id: "env", selectedOptions: ["staging"] },
    ]);
    expect(batch.content[0]).toMatchObject({
      text: "User answers:\ntok: use [REDACTED:github-token]\nenv: staging",
    });
    expect(batchRendered).toContain("(o) use [REDACTED:github-token]");
    expect(batchRendered).toContain("(o) staging");
  });

  it("redacts secret patterns in rich select/multi-select details and rendered cards", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "locus-question-rich-select-pattern-"));
    roots.push(root);
    const h = createHarness(root);
    askUserQuestion(h.pi);
    const awsKey = `${"AKIA"}IOSFODNN7EXAMPLE`;

    h.customInputQueue.push("\x1b[B", "\x1b[B", "\r", `aws=${awsKey}`, "\r");
    const result = await runTool(h, "ask", {
      question: "Pick target",
      kind: "select",
      options: ["prod", "staging"],
    });

    const jsonl = readFileSync(sessionJsonlPath(root), "utf8");
    const rendered = renderToolResult(h.tools.get("ask")!, result, h.ctx).render(100).join("\n");
    const combined = JSON.stringify({ result, entries: h.entries, jsonl, rendered });

    expect(combined).not.toContain(awsKey);
    expect(result.details).toMatchObject({
      question: "Pick target",
      options: ["prod", "staging"],
      selectedOptions: [],
      customInput: "aws=[REDACTED:aws-key]",
      value: "aws=[REDACTED:aws-key]",
      visibleValue: "aws=[REDACTED:aws-key]",
    });
    expect(rendered).toContain("Q: Pick target");
    expect(rendered).toContain("(o) (custom) aws=[REDACTED:aws-key]");
  });

  it("redacts secret patterns embedded in question and Rich reason across all persistence and return surfaces", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "locus-question-text-secret-"));
    roots.push(root);
    const h = createHarness(root);
    askUserQuestion(h.pi);

    const openAiKey = `${"sk"}-1234567890abcdef1234567890abcdef1234`;
    const ghToken = `${"ghp"}_1234567890abcdef1234567890abcdef1234`;
    const awsKey = `${"AKIA"}IOSFODNN7EXAMPLE`;

    const writes: string[] = [];
    const appendEntry = h.pi.appendEntry.bind(h.pi);
    h.pi.appendEntry = async (type, data) => {
      writes.push(JSON.stringify({ type, data }));
      return appendEntry(type, data);
    };

    // Rich select with secrets embedded in both question and reason
    h.customInputQueue.push("\r");
    const richSelect = await runTool(h, "ask", {
      question: `Rotate ${openAiKey}?`,
      reason: `Matched ${ghToken} in config`,
      kind: "select",
      options: ["yes", "no"],
    });

    // OMP question with secret embedded in question text
    h.customInputQueue.push("\r");
    const ompSingle = await runTool(h, "ask", {
      questions: [{ id: "rot", question: `Revoke ${awsKey}?`, options: [{ label: "revoke" }] }],
    });

    // Rich secret-sensitivity question keeps benign question text intact while masking answer
    h.ctx.hasUI = true;
    h.ctx.ui.input = async () => ({ value: "top-secret-value", cancelled: false });
    const richSecret = await runTool(h, "ask", {
      question: "Secret?",
      kind: "text",
      sensitivity: "secret",
    });

    const jsonl = readFileSync(sessionJsonlPath(root), "utf8");
    const richCard = renderToolResult(h.tools.get("ask")!, richSelect, h.ctx).render(100).join("\n");
    const ompCard = renderToolResult(h.tools.get("ask")!, ompSingle, h.ctx).render(100).join("\n");
    const surfaces = { richSelect, ompSingle, richSecret, writes, entries: h.entries, jsonl, richCard, ompCard };

    for (const [name, surface] of Object.entries(surfaces)) {
      const text = JSON.stringify(surface);
      expect(text, name).not.toContain(openAiKey);
      expect(text, name).not.toContain(ghToken);
      expect(text, name).not.toContain(awsKey);
      expect(text, name).not.toContain("top-secret-value");
    }
    expect(richSelect.details?.question).toBe(
      "Rotate [REDACTED:openai-key]?\n\nReason: Matched [REDACTED:github-token] in config",
    );
    expect(richCard).toContain("Q: Rotate [REDACTED:openai-key]?");
    expect(richCard).toContain("Reason: Matched [REDACTED:github-token] in config");
    expect(ompSingle.details?.question).toBe("Revoke [REDACTED:aws-key]?");
    expect(ompCard).toContain("Q: Revoke [REDACTED:aws-key]?");
    expect(richSecret.details?.question).toBe("Secret?");
    expect(h.entries).toHaveLength(3);
    expect(h.entries[0]).toMatchObject({ data: { question: "Secret?", answer: "[REDACTED:secret-answer]" } });
  });
});
