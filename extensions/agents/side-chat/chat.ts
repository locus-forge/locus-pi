import { SIDE_CHAT_STATUS } from "../../_shared/agent-runtime/ui/status-line-render.js";
import { getCommandText, type ExtensionAPI, type ExtensionContext } from "../../_shared/host/pi-api.js";
import { registerCommandWithUiLifecycle } from "../../_shared/operator/command-ui.js";
import { canSwitchChats } from "../fleet/command-center/editor.js";
import type { SideSession } from "./session.js";

async function createSideSession(ctx: ExtensionContext, changed: () => void): Promise<SideSession> {
  const sdk = await import("./session.js");
  return sdk.createSideSession(ctx, changed);
}

export const sideCommands: readonly string[] = ["side", "btw", "btv"];

export function registerSideCommands(pi: ExtensionAPI, current: () => SideChat): void {
  for (const command of sideCommands) {
    registerCommandWithUiLifecycle(
      pi,
      {
        command,
        group: "side",
        surfaces: ["overlay-selector", "blocking-prompt", "status"],
        persistentStatuses: [SIDE_CHAT_STATUS],
      },
      {
        description:
          command === "side"
            ? "Ask a question in a separate chat with this conversation’s history, or reopen it."
            : "Alias for /side [question].",
        handler: (args, ctx) => current().open(ctx, getCommandText(args).trim()),
      },
    );
  }
}

const CONTINUE = "Continue the existing side chat";
const REPLACE = "Start from the current main conversation (discard the previous side chat)";

/** One temporary conversation per parent session. Its lifetime is independent of terminal focus. */
export class SideChat {
  #session: SideSession | undefined;
  #ui: ExtensionContext["ui"] | undefined;
  #label: string | undefined;
  #opening = false;
  #disposed = false;

  constructor(
    private readonly show: (ctx: ExtensionContext, ready: () => void) => Promise<void>,
    private readonly repaint: () => void,
    private readonly create = createSideSession,
  ) {}

  get session(): SideSession | undefined {
    return this.#session;
  }

  status(): string | undefined {
    const session = this.#session;
    if (!session) return undefined;
    if (session.busy) return "running";
    if (session.error) return "failed";
    return session.messages.length ? "ready" : "idle";
  }

  async open(ctx: ExtensionContext, question: string): Promise<void> {
    if (this.#disposed || this.#opening) return;
    if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.ui.custom) {
      ctx.ui.notify("Side chat requires interactive Pi.", "warning");
      return;
    }
    if (!question && !this.#session) {
      ctx.ui.notify("Start a side chat with /side <question>.", "info");
      return;
    }
    this.#opening = true;
    try {
      if (question) {
        let replace = !this.#session;
        if (this.#session) {
          const choice = await ctx.ui.select("Side chat already open", [CONTINUE, REPLACE, "Cancel"]);
          if (this.#disposed || !choice || (typeof choice !== "string" && choice.cancelled)) return;
          const selected = typeof choice === "string" ? choice : choice.value;
          if (selected !== CONTINUE && selected !== REPLACE) return;
          replace = selected === REPLACE;
          if (
            replace &&
            this.#session.busy &&
            !(await ctx.ui.confirm("Replace side chat?", "Stop the current reply and discard the chat?"))
          )
            return;
          if (this.#disposed) return;
        }
        if (replace) {
          // Preserve the prior chat until the replacement has been initialized successfully.
          let session: SideSession | undefined;
          session = await this.create(ctx, () => {
            if (session && this.#session === session) this.#changed();
          });
          if (this.#disposed) {
            session.dispose();
            return;
          }
          const previous = this.#session;
          this.#session = session;
          this.#ui = ctx.ui;
          previous?.dispose();
        }
        if (this.#session?.busy) {
          ctx.ui.notify("Side chat is still responding. Wait or use /cancel there first.", "warning");
          return;
        }
      }
      // Only submit after the terminal has actually transferred to this chat.
      await this.show(ctx, () => {
        if (this.#session && question) this.send(this.#session, question);
      });
    } catch (error) {
      if (!this.#disposed) ctx.ui.notify(`Side chat: ${String(error)}`, "error");
    } finally {
      this.#opening = false;
    }
  }

  send(session: SideSession, text: string): void {
    if (this.#session !== session) return;
    // The view remains usable while the model runs. Errors stay in the side chat.
    void session.prompt(text).catch((error) => {
      if (this.#session === session && !session.error) this.#ui?.notify(String(error), "error");
    });
    this.#changed();
  }

  #changed(): void {
    const label = `${canSwitchChats() ? "F2 → Side chat" : "/side"} · ${this.status()}`;
    if (this.#label !== label) {
      this.#label = label;
      this.#ui?.setStatus(SIDE_CHAT_STATUS, label);
    }
    this.repaint();
  }

  close(): void {
    const session = this.#session;
    this.#session = undefined;
    this.#label = undefined;
    session?.dispose();
    this.#ui?.setStatus(SIDE_CHAT_STATUS, undefined);
    this.#ui = undefined;
  }

  dispose(): void {
    this.#disposed = true;
    this.close();
  }
}
