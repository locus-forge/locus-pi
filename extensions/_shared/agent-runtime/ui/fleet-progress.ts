import type { CustomUiComponent, WidgetFactoryTui } from "../../host/pi-api.js";
import { coerceTheme, defaultRenderProfile } from "../../host/render/profile.js";
import { framesEqual, RenderScheduler } from "../../host/render/scheduler.js";
import { agentLiveStore } from "../agent-live-store.js";
import { fleetMenuState, fleetViewedRowId, registerFleetProjectionOwner, renderFleetMenuRows } from "./fleet-menu.js";
import {
  AGENT_LIVE_SPINNER_FRAME_COUNT,
  compactWorkflowParentRows,
  countAgentLiveStatuses,
  truncate,
} from "./live-panel.js";
import { agentStatusPresentation, singleLine } from "./tool-card-primitives.js";

/** Standalone runs have a fleet and a terminal result, but no workflow journal or stage rail. */
export class FleetProgressComponent implements CustomUiComponent {
  #tui: WidgetFactoryTui = { requestRender() {} };
  #theme = coerceTheme(undefined);
  #owner: ReturnType<typeof registerFleetProjectionOwner> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #spinner = 0;
  #disposed = false;
  #done?: { status: "done" | "error" | "cancelled"; summary: string };
  #frame: { width: number; lines: string[] } | undefined;
  readonly #calm = defaultRenderProfile().calm;
  readonly #scheduler = new RenderScheduler(() => {
    const previous = this.#frame;
    if (previous && framesEqual(previous.lines, this.#project(previous.width))) return;
    this.#tui.requestRender();
  });
  readonly #changed = () => {
    this.#syncTimer();
    this.#scheduler.request();
  };

  constructor(
    readonly label: string,
    readonly runTag: string,
    readonly compact: boolean,
    private readonly onHeight?: (height: number) => void,
  ) {}

  attachTui(tui: WidgetFactoryTui, theme?: unknown): void {
    this.#tui = tui;
    this.#theme = coerceTheme(theme);
    if (this.compact || this.#disposed || this.#done || this.#owner) return;
    this.#owner = registerFleetProjectionOwner(1);
    agentLiveStore.emitter.on("change", this.#changed);
    fleetMenuState.emitter.on("change", this.#changed);
    this.#syncTimer();
  }

  #visibleRows() {
    const rows = compactWorkflowParentRows([...agentLiveStore.rows.values()]);
    const viewed = fleetViewedRowId();
    return viewed === undefined ? rows : rows.filter((row) => row.id === viewed);
  }

  #syncTimer(): void {
    if (!this.#visibleRows().some((row) => row.status === "working")) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    } else if (!this.#timer) {
      this.#timer = setInterval(() => {
        if (!this.#calm) this.#spinner = (this.#spinner + 1) % AGENT_LIVE_SPINNER_FRAME_COUNT;
        this.#scheduler.request();
      }, 1000);
      this.#timer.unref?.();
    }
  }

  finish({ ok, result, error }: { ok: boolean; result?: unknown; error?: string }): void {
    if (this.#disposed || this.#done) return;
    const detail = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {};
    const status = ok ? "done" : detail.status === "cancelled" ? "cancelled" : "error";
    const summary = [error, detail.summary, detail.reason, result].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    const message = summary ?? agentStatusPresentation(status, 0).label;
    const hasError = typeof error === "string" && error.trim() !== "";
    this.#done = { status, summary: singleLine(hasError ? `error: ${message}` : message) };
    this.#stop();
    this.#tui.requestRender();
  }

  render(width: number): string[] {
    if (this.#disposed) return [];
    const lines = this.#project(width);
    this.onHeight?.(lines.length);
    this.#frame = { width, lines };
    return lines;
  }

  #project(width: number): string[] {
    const state = agentStatusPresentation(this.#done?.status ?? "working", this.#spinner);
    const result = this.#done ? truncate(`${state.marker} ${this.#done.summary}`, width) : undefined;
    if (this.compact) {
      return result && this.#done?.status !== "done"
        ? [result, truncate("Details: ← Agents Command Center", width)]
        : [];
    }
    const rows = this.#visibleRows();
    const counts = countAgentLiveStatuses(rows);
    const settled = counts.done + counts.error + counts.cancelled;
    const title = truncate(
      `${this.label} (${this.runTag}) - ${state.label} active=${counts.working} done=${settled}/${rows.length}`,
      width,
    );
    const header = this.#theme.bold?.(title) ?? title;
    const budget = Math.max(1, Math.min((this.#tui.terminal?.rows ?? 24) - 6, 24));
    const done = result ? [this.#theme.fg?.(state.tone, result) ?? result] : [];
    if (budget === 1) return [done[0] ?? header];
    const focused = fleetMenuState.focused;
    if (focused && !this.#owner?.isPrimary()) return [header, ...done];
    // The fleet menu uses AgentLivePanel for both passive rows and the focused viewport.
    const lines = renderFleetMenuRows(focused ? fleetMenuState.visibleRows() : rows, width, {
      spinnerIndex: this.#spinner,
      theme: this.#theme,
      calm: this.#calm,
      focused,
      ...(focused ? { maxRows: Math.max(1, Math.min(8, Math.floor((budget - 3) / 2))) } : {}),
      ...(focused && fleetMenuState.selectedRowId !== undefined ? { selectedRowId: fleetMenuState.selectedRowId } : {}),
      emptyEditorFocusAvailable: fleetMenuState.emptyEditorFocusAvailable,
      fallbackFocusAvailable: fleetMenuState.fallbackFocusAvailable,
    });
    const footer = lines.pop();
    const tail = footer === undefined ? done : [...done, footer];
    const available = Math.max(0, budget - 1 - tail.length);
    if (available > 0 && lines.length > available) {
      lines.splice(available - 1, Infinity, truncate(`  (+${lines.length - available + 1} more)`, width));
    }
    return [header, ...lines.slice(0, available), ...tail].slice(0, budget);
  }

  invalidate(): void {
    this.#frame = undefined;
  }

  #stop(): void {
    agentLiveStore.emitter.off("change", this.#changed);
    fleetMenuState.emitter.off("change", this.#changed);
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#scheduler.cancel();
    this.#owner?.release();
    this.#owner = undefined;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.onHeight?.(0);
    this.#stop();
  }
}
