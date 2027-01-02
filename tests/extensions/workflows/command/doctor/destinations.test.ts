import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  claudeOverride,
  resolveSkillDirectories,
} from "../../../../../extensions/workflows/command/skill-doctor/skills-destinations.js";
import { WORKFLOW_SKILL_NAMES } from "../../../../../extensions/workflows/command/skills.js";
import { setup } from "./fixture.js";

describe("skill doctor destination equivalence", () => {
  it("allows CLAUDE_CONFIG_DIR matching $HOME/.claude/ with a trailing slash", async () => {
    const f = setup();
    vi.stubEnv("CLAUDE_CONFIG_DIR", `${path.join(f.home, ".claude")}${path.sep}`);

    expect(claudeOverride(f.home)).toBeUndefined();
    const resolved = resolveSkillDirectories("claude", "user", f.home, f.project);
    expect(resolved.peerBlock).toBeUndefined();

    const output = await f.fresh("doctor install --host claude --scope user");
    expect(output).not.toContain("Shared destination");
    expect(output).not.toContain("Write refused");
    expect(existsSync(path.join(f.home, ".claude", "skills", WORKFLOW_SKILL_NAMES[0]))).toBe(true);
  });

  it("allows CLAUDE_CONFIG_DIR resolving to the same .claude under a symlinked HOME", async () => {
    const f = setup();
    const linkedHome = path.join(f.root, "linked-home");
    symlinkSync(f.home, linkedHome, "dir");
    vi.stubEnv("HOME", linkedHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(f.home, ".claude"));

    expect(claudeOverride(linkedHome)).toBeUndefined();
    expect(resolveSkillDirectories("claude", "user", linkedHome, f.project).peerBlock).toBeUndefined();

    vi.stubEnv("CLAUDE_CONFIG_DIR", `${path.join(f.home, ".claude")}${path.sep}`);
    expect(claudeOverride(linkedHome)).toBeUndefined();
    expect(resolveSkillDirectories("claude", "user", linkedHome, f.project).peerBlock).toBeUndefined();

    const output = await f.fresh("doctor install --host claude --scope user");
    expect(output).not.toContain("Shared destination");
    expect(output).not.toContain("Write refused");
    expect(existsSync(path.join(f.home, ".claude", "skills", WORKFLOW_SKILL_NAMES[0]))).toBe(true);
  });

  it("still blocks a genuinely distinct peer symlink that shares the default Claude destination", () => {
    const f = setup();
    const defaultClaude = path.join(f.home, ".claude");
    mkdirSync(defaultClaude, { recursive: true });

    const distinctPeer = path.join(f.root, "external-claude");
    symlinkSync(defaultClaude, distinctPeer, "dir");
    vi.stubEnv("CLAUDE_CONFIG_DIR", distinctPeer);
    expect(claudeOverride(f.home)).toBe(distinctPeer);
    expect(resolveSkillDirectories("claude", "user", f.home, f.project).peerBlock).toContain("Shared destination");

    const otherDir = path.join(f.root, "other-parent");
    mkdirSync(otherDir, { recursive: true });
    const otherDotClaude = path.join(otherDir, ".claude");
    symlinkSync(defaultClaude, otherDotClaude, "dir");
    vi.stubEnv("CLAUDE_CONFIG_DIR", otherDotClaude);
    expect(claudeOverride(f.home)).toBe(otherDotClaude);
    expect(resolveSkillDirectories("claude", "user", f.home, f.project).peerBlock).toContain("Shared destination");
  });
});
