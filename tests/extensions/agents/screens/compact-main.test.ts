import { agentLiveStore } from "../../../../extensions/_shared/agent-runtime/agent-live-store.js";
import { viewerExternalRows } from "../../../../extensions/_shared/operator/viewer-geometry.js";
import { installAgentFleetProgress } from "../../../../extensions/agents/operator/agent-progress-widget.js";
import { createHarness } from "../../../test-harness.js";
import { expect, it } from "vitest";
import { WorkflowProgressComponent } from "../../../../extensions/workflows/operator/progress-widget.js";
it("modern main has no duplicate passive roster or unknown metrics; errors and handoff remain actionable", () => {
  const panel = new WorkflowProgressComponent({ requestRender() {} }, {}, "flow.mjs", "run1", {
    compactActivity: true,
    scope: "workflow",
  });
  expect(panel.render(80)).toEqual([]);
  panel.finish({ ok: true, disposition: { status: "completed" } });
  expect(panel.render(80)).toEqual([]);
  panel.finish({ ok: false, error: "Validation failed" });
  expect(panel.render(80).join("\n")).toContain("Validation failed");
  expect(panel.render(80).join("\n")).toContain("/workflows status");
  expect(panel.render(80).join("\n")).not.toMatch(/phase=|tok:|waiting for workflow agents/);
  panel.finish({ ok: true, disposition: { status: "awaiting_operator", detail: "Approve next step" } });
  expect(panel.render(80).join("\n")).toContain("Approve next step");
  expect(panel.render(80)).toHaveLength(2);
  panel.dispose();
});

it("shows standalone failures in compact mode and releases viewer space on disposal", () => {
  const h = createHarness(undefined, { mode: "tui" });
  h.ctx.hasUI = true;
  const baseline = viewerExternalRows();
  agentLiveStore.retainSessions = true;
  const panel = installAgentFleetProgress(h.ctx, "agents", "run reviewer", "agent");
  try {
    expect(h.widgetOptions.get("agents")?.placement).toBe("belowEditor");
    expect(panel.render(80)).toEqual([]);
    panel.finish({ ok: false, error: "  ", result: { status: "failed", reason: "Review stopped" } });
    expect(panel.render(80)).toEqual(["✗ Review stopped", "Details: ← Agents Command Center"]);
    expect(viewerExternalRows()).toBe(baseline + 2);
  } finally {
    panel.dispose();
    agentLiveStore.reset();
  }
  expect(viewerExternalRows()).toBe(baseline);
});

it("publishes standalone live rows and terminal text to RPC, then stops listening", () => {
  const h = createHarness(undefined, { mode: "rpc" });
  h.ctx.hasUI = true;
  const before = agentLiveStore.emitter.listenerCount("change");
  const panel = installAgentFleetProgress(h.ctx, "agents", "spawn_agent reviewer", "spawn_agent");
  try {
    agentLiveStore.begin({ id: "reviewer", label: "Read changes" });
    expect(h.widgets.get("agents")).toContain("Read changes");
    expect(h.widgets.get("agents")).toContain("active=0 done=0/1");
    expect(agentLiveStore.emitter.listenerCount("change")).toBe(before + 1);
    panel.finish({ ok: true, result: { summary: "Review complete" } });
    expect(h.widgets.get("agents")).toContain("✓ Review complete");
    expect(agentLiveStore.emitter.listenerCount("change")).toBe(before);
  } finally {
    panel.dispose();
    agentLiveStore.reset();
  }
});
