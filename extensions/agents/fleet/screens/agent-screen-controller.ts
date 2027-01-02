import { SideChat } from "../../side-chat/chat.js";
import { coerceTheme } from "../../../_shared/host/render/profile.js";
import type { ExtensionContext } from "../../../_shared/host/pi-api.js";
import { buildSessionBrowserContext } from "../../sessions/catalog.js";
import type { AgentScreenExitResult, AgentScreenOpenOptions } from "../../sessions/types.js";
import { AgentTerminalLease, supportsAgentTerminal } from "./terminal-lease.js";
import { AgentScreen } from "./agent-screen.js";

/** Owns one terminal handoff at a time; background agents never own terminal callbacks. */
export class AgentScreenController {
  #lease: AgentTerminalLease | undefined;
  #screen: AgentScreen | undefined;
  #done: ((result: AgentScreenExitResult) => void) | undefined;
  #opening = false;
  #shutdown = false;
  readonly side = new SideChat(
    async (ctx, ready) => {
      await this.open(ctx, { sideChat: ready });
    },
    () => {
      if (this.#done) this.#lease?.screen.requestRender();
    },
  );

  async open(
    ctx: ExtensionContext,
    targetOrOptions: string | (AgentScreenOpenOptions & { sideChat?: () => void }) = "",
  ): Promise<AgentScreenExitResult> {
    const opts = typeof targetOrOptions === "string" ? { target: targetOrOptions } : targetOrOptions;
    const target = opts.target ?? "";
    if (this.#shutdown || ctx.mode !== "tui" || !ctx.hasUI || ctx.ui.custom === undefined) return { kind: "closed" };
    if (target === "main") {
      this.close();
      return { kind: "closed" };
    }
    const sessionContext = buildSessionBrowserContext(ctx, {
      canResume: opts.canResume === true,
      sourceEpoch: opts.sourceEpoch ?? 0,
    });
    const activate = async (screen: AgentScreen) => {
      screen.setSessionContext(sessionContext);
      if (opts.sideChat) {
        screen.showSide();
        opts.sideChat();
      } else if (target === "") {
        screen.list("", {
          ...(opts.initialTab !== undefined ? { initialTab: opts.initialTab } : {}),
          ...(opts.initialSearchQuery !== undefined ? { initialSearchQuery: opts.initialSearchQuery } : {}),
        });
      } else await screen.select(target);
    };
    if (this.#screen && this.#done) {
      await activate(this.#screen);
      return { kind: "closed" };
    }
    if (this.#opening) return { kind: "closed" };
    this.#opening = true;
    try {
      const result = await ctx.ui.custom<AgentScreenExitResult>(
        (host, theme, _keys, done) => {
          if (!supportsAgentTerminal(host)) throw new Error("Agent screens require Pi's terminal renderer API.");
          const lease = this.#lease ?? new AgentTerminalLease(host);
          this.#lease = lease;
          const screen =
            this.#screen ??
            new AgentScreen(
              lease.screen,
              () => this.close(),
              (message) => ctx.ui.notify(message, "error"),
              coerceTheme(theme),
              (intent) => this.close(false, { kind: "resume", intent }),
              this.side,
            );
          this.#screen = screen;
          this.#done = (exitResult) => done(exitResult);
          // Pi mounts its inert slot in the next microtask. The child owns the terminal afterwards.
          queueMicrotask(() =>
            queueMicrotask(() => {
              if (this.#shutdown || this.#lease !== lease || this.#done === undefined) return;
              void (async () => {
                try {
                  lease.start();
                  await activate(screen);
                } catch (error) {
                  this.close();
                  ctx.ui.notify(`Agent screen failed: ${String(error)}`, "error");
                }
              })();
            }),
          );
          return { render: () => [], invalidate() {}, dispose: () => this.close() };
        },
        { overlay: false },
      );
      return result ?? { kind: "closed" };
    } finally {
      this.#opening = false;
      if (this.#done !== undefined) this.close(false);
    }
  }

  close(shutdown = false, result: AgentScreenExitResult = { kind: "closed" }): void {
    if (shutdown) this.#shutdown = true;
    this.#screen?.suspend();
    const done = this.#done;
    this.#done = undefined;
    const lease = this.#lease;
    if (shutdown) {
      this.#screen?.dispose();
      this.side.dispose();
      this.#screen = undefined;
      this.#lease = undefined;
    }
    // Restore the host editor while stopped, then resume host before resolving open().
    try {
      done?.(result);
    } finally {
      lease?.close(!this.#shutdown);
    }
  }
}
