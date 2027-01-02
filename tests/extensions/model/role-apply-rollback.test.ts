import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModelRolesConfigPath, loadModelRolesState } from "../../../extensions/_shared/model/model-settings.js";
import type { ModelLike, ThinkingLevel } from "../../../extensions/_shared/host/pi-api.js";
import { MODEL_ROLE_ACTIONS } from "../../../extensions/model/model-role-selector.js";
import { applyModelRole } from "../../../extensions/model/role-apply.js";
import { createHarness } from "../../test-harness.js";

const FAST: ModelLike = {
  provider: "test",
  id: "fast",
  name: "Test Fast",
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh" },
};
const STRONG: ModelLike = {
  provider: "test",
  id: "strong",
  name: "Test Strong",
  reasoning: true,
  thinkingLevelMap: { xhigh: "xhigh" },
};
const DEFAULT_ACTION = MODEL_ROLE_ACTIONS[0]!;

describe("applyModelRole compensating rollback (M-7b)", () => {
  let previousHome: string | undefined;
  let root: string;

  beforeEach(async () => {
    previousHome = process.env.PI_MODEL_ROLES_HOME;
    root = await mkdtemp(join(tmpdir(), "pi-model-rollback-"));
    process.env.PI_MODEL_ROLES_HOME = join(root, "home");
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env.PI_MODEL_ROLES_HOME;
    else process.env.PI_MODEL_ROLES_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });

  it("rolls back live model and effort when thinking clamping fails", async () => {
    const h = createHarness(join(root, "project"), { models: [FAST, STRONG] });
    await h.pi.setModel!(STRONG);
    h.pi.setThinkingLevel!("low");

    const originalSetThinking = h.pi.setThinkingLevel!;
    h.pi.setThinkingLevel = (level: ThinkingLevel) => {
      // Clamp requested "high" to "off", allow restoring "low".
      originalSetThinking(level === "high" ? "off" : level);
    };

    const applied = await applyModelRole(h.pi, h.ctx, {
      model: FAST,
      action: DEFAULT_ACTION,
      thinking: "high",
    });

    expect(h.ctx.model).toMatchObject({ provider: "test", id: "strong" });
    expect(h.pi.getThinkingLevel!()).toBe("low");
    expect(applied.currentSelector).toBe("test/strong");
    expect(applied.currentThinking).toBe("low");
    expect(applied.receipt.kind).toBe("error");
    expect(applied.receipt.text).toContain("Pi clamped effort high to off; default route was not saved.");
    expect(applied.receipt.text).toContain("Current session restored to test/strong · effort low");
    expect(h.entries[0]).toMatchObject({
      type: "model-roles",
      data: { beforeModel: "test/strong", currentModel: "test/strong", modelApplied: false, rolePersisted: false },
    });
    expect((await loadModelRolesState()).effective.get("default")?.assignment).toBeUndefined();
  });

  it("rolls back live model and effort when setModelRoleSetting persistence fails", async () => {
    const roleDir = dirname(getModelRolesConfigPath());
    await mkdir(roleDir, { recursive: true });
    await chmod(roleDir, 0o555);
    try {
      const h = createHarness(join(root, "project"), { models: [FAST, STRONG] });
      await h.pi.setModel!(STRONG);
      h.pi.setThinkingLevel!("low");

      const applied = await applyModelRole(h.pi, h.ctx, {
        model: FAST,
        action: DEFAULT_ACTION,
        thinking: "high",
      });

      expect(h.ctx.model).toMatchObject({ provider: "test", id: "strong" });
      expect(h.pi.getThinkingLevel!()).toBe("low");
      expect(applied.currentSelector).toBe("test/strong");
      expect(applied.currentThinking).toBe("low");
      expect(applied.receipt.kind).toBe("error");
      expect(applied.receipt.text).toContain("default route was not saved");
      expect(applied.receipt.text).toContain("EACCES");
      expect(applied.receipt.text).toContain("Current session restored to test/strong · effort low");
      expect(h.entries[0]).toMatchObject({
        type: "model-roles",
        data: { beforeModel: "test/strong", currentModel: "test/strong", modelApplied: false, rolePersisted: false },
      });
    } finally {
      await chmod(roleDir, 0o755);
    }
  });

  it("records rollback failure transparently and reports truthful post-rollback session state", async () => {
    const roleDir = dirname(getModelRolesConfigPath());
    await mkdir(roleDir, { recursive: true });
    await chmod(roleDir, 0o555);
    try {
      const h = createHarness(join(root, "project"), { models: [FAST, STRONG] });
      await h.pi.setModel!(STRONG);
      h.pi.setThinkingLevel!("low");

      const realSetModel = h.pi.setModel!;
      let calls = 0;
      h.pi.setModel = vi.fn(async (nextModel: ModelLike) => {
        calls += 1;
        if (calls === 2) throw new Error("host locked during rollback");
        return realSetModel(nextModel);
      });

      const applied = await applyModelRole(h.pi, h.ctx, {
        model: FAST,
        action: DEFAULT_ACTION,
        thinking: "high",
      });

      // Model rollback failed so session stayed on FAST, while effort rollback restored "low".
      expect(h.ctx.model).toMatchObject({ provider: "test", id: "fast" });
      expect(h.pi.getThinkingLevel!()).toBe("low");
      expect(applied.currentSelector).toBe("test/fast");
      expect(applied.currentThinking).toBe("low");
      expect(applied.receipt.kind).toBe("warning");
      expect(applied.receipt.text).toContain("test/fast · effort low");
      expect(applied.receipt.text).toContain("Rollback failed");
      expect(applied.receipt.text).toContain("host locked during rollback");
    } finally {
      await chmod(roleDir, 0o755);
    }
  });
});
