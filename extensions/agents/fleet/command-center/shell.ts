import { decodePrintableKey, matchesKey, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../../../_shared/host/render-profile.js";
import { styleActiveSelection } from "../../../_shared/operator/operator-ui.js";
import type { AgentsCommandCenter } from "./center.js";
import type { SessionsBrowser } from "../../sessions/browser.js";
import type { CommandCenterTab } from "../../sessions/types.js";

export interface CommandCenterShellOptions {
  readonly initialTab?: CommandCenterTab;
  readonly agents: AgentsCommandCenter;
  readonly sessions: SessionsBrowser;
  readonly repaint: () => void;
  readonly theme?: ThemeLike;
}

/**
 * Tabbed Command Center shell sharing one terminal lease across `Agents` and `Sessions`.
 * Reserves `Shift+Tab`, `[` / `]`, and `1` / `2` (outside text capture) for tab switching
 * while keeping `Tab` dedicated to pane focus in both views.
 */
export class CommandCenterShell implements Component {
  #tab: CommandCenterTab;
  #clock: ReturnType<typeof setInterval> | undefined;
  readonly #agents: AgentsCommandCenter;
  readonly #sessions: SessionsBrowser;

  constructor(private readonly options: CommandCenterShellOptions) {
    this.#tab = options.initialTab ?? "agents";
    this.#agents = options.agents;
    this.#sessions = options.sessions;
    if (this.#tab === "sessions") this.#sessions.activate();
    this.setVisible(true);
  }

  setVisible(visible: boolean): void {
    if (visible && this.#tab === "agents") {
      this.#clock ??= setInterval(() => this.options.repaint(), 1000);
      this.#clock.unref?.();
    } else {
      clearInterval(this.#clock);
      this.#clock = undefined;
    }
  }

  get activeTab(): CommandCenterTab {
    return this.#tab;
  }

  get selectedKey(): string | undefined {
    return this.#tab === "sessions" ? this.#sessions.selectedKey : this.#agents.selectedKey;
  }

  setActiveTab(tab: CommandCenterTab): void {
    if (this.#tab === tab) return;
    this.#tab = tab;
    this.setVisible(true);
    if (tab === "sessions") this.#sessions.activate();
    this.options.repaint();
  }

  invalidate(): void {
    this.#agents.invalidate();
    this.#sessions.invalidate();
  }

  scrollDetailsBy(lines: number): void {
    if (this.#tab === "sessions") this.#sessions.scrollDetailsBy(lines);
    else this.#agents.scrollDetailsBy(lines);
  }

  handleInput(data: string): void {
    if (this.#tab === "sessions" && (this.#sessions.isCapturingTextInput() || this.#sessions.isInConversationView())) {
      this.#sessions.handleInput(data);
      return;
    }
    if (matchesKey(data, "shift+tab") || data === "\x1b[Z") {
      this.setActiveTab(this.#tab === "agents" ? "sessions" : "agents");
      return;
    }
    const key = decodePrintableKey(data) ?? data;
    if (key === "[" || key === "]") {
      this.setActiveTab(this.#tab === "agents" ? "sessions" : "agents");
      return;
    }
    if (key === "1") {
      this.setActiveTab("agents");
      return;
    }
    if (key === "2") {
      this.setActiveTab("sessions");
      return;
    }
    if (this.#tab === "sessions") this.#sessions.handleInput(data);
    else this.#agents.handleInput(data);
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    if (this.#tab === "sessions" && this.#sessions.isInConversationView()) {
      return this.#sessions.render(safeWidth);
    }
    const tabBar = this.#renderTabBar(safeWidth);
    const body = this.#tab === "sessions" ? this.#sessions.render(safeWidth) : this.#agents.render(safeWidth);
    return [tabBar, ...body];
  }

  dispose(): void {
    this.setVisible(false);
    this.#sessions.dispose();
  }

  #renderTabBar(width: number): string {
    const agentsLabel =
      this.#tab === "agents" ? styleActiveSelection(this.options.theme, "[Agents]") : this.#muted("Agents");
    const sessionsLabel =
      this.#tab === "sessions" ? styleActiveSelection(this.options.theme, "[Sessions]") : this.#muted("Sessions");
    const hint =
      width >= 90 ? this.#muted("  ·  Shift+Tab / [ ] / 1-2 tabs") : width >= 56 ? this.#muted("  ·  1/2 tabs") : "";
    return truncateToWidth(`  ${agentsLabel}   ${sessionsLabel}${hint}`, width);
  }

  #muted(text: string): string {
    return this.options.theme?.fg?.("muted", text) ?? `\x1b[38;5;147m${text}\x1b[39m`;
  }
}
