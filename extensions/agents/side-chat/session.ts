import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ModelRegistry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "../../_shared/host/pi-api.js";

export interface SideSession {
  readonly history: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly busy: boolean;
  readonly error: string | undefined;
  prompt(text: string): Promise<void>;
  cancel(): Promise<void>;
  dispose(): void;
}

const COMPLETED_STOP_REASONS: ReadonlySet<string> = new Set(["stop", "length"]);

function isToolCallBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "toolCall";
}

function isCompletedAssistantEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  if (typeof entry.message.stopReason !== "string" || !COMPLETED_STOP_REASONS.has(entry.message.stopReason)) {
    return false;
  }
  return !Array.isArray(entry.message.content) || !entry.message.content.some(isToolCallBlock);
}

/** Exclude the in-flight turn, including incomplete tool calls. Keep the rest as Pi entries so
 * edits, branch summaries and compaction take effect exactly as on the active branch. */
function completedBranch(entries: SessionEntry[], idle = false): SessionEntry[] {
  if (idle) return entries;
  let end = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isCompletedAssistantEntry(entries[i]!)) {
      end = i + 1;
      break;
    }
  }
  while (end < entries.length && entries[end]!.type !== "message" && entries[end]!.type !== "custom_message") {
    end += 1;
  }
  return entries.slice(0, end);
}

export async function createSideSession(ctx: ExtensionContext, changed: () => void): Promise<SideSession> {
  if (!ctx.model || !ctx.sessionManager?.getBranch)
    throw new Error("Side chat requires a model and an active Pi session.");
  const cwd = ctx.sessionManager.getCwd?.() ?? ctx.cwd ?? process.cwd();
  const model = ctx.model as unknown as NonNullable<CreateAgentSessionOptions["model"]>;
  if (model.api === "pi-virtual")
    throw new Error(
      "Choose a concrete model before opening side chat. Pi does not expose virtual routing to separate sessions.",
    );
  const thinkingLevel = ctx.thinkingLevel;
  const branch = ctx.sessionManager.getBranch();
  const entries = completedBranch(structuredClone(await branch) as unknown as SessionEntry[], ctx.isIdle());
  const manager = SessionManager.inMemory(cwd, undefined, entries);
  if (manager.getBranch().length !== entries.length || manager.getSessionId() === ctx.sessionManager.getSessionId?.())
    throw new Error("This Pi host could not copy the active branch into a separate chat.");

  // The SDK projects the model context, while the viewport keeps earlier messages scrollable.
  const history = entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () =>
      "Answer the user's side question using the conversation so far. This chat is separate from the main conversation. No tools are available.",
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    model,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    sessionManager: manager,
    resourceLoader: loader,
    noTools: "all",
    tools: [],
  });
  try {
    // Extension providers belong to the host. Its registry also owns transient credentials (e.g. --api-key).
    // Keep auth resolution there, without copying credentials or loading extensions in the side chat.
    const registry = ctx.modelRegistry as unknown as ModelRegistry | undefined;
    const provider = registry?.getRegisteredNativeProvider?.(model.provider);
    const config = registry?.getRegisteredProviderConfig?.(model.provider);
    if (provider) session.modelRuntime.registerNativeProvider(provider);
    else if (config) session.modelRuntime.registerProvider(model.provider, config);
    if (session.getActiveToolNames().length) throw new Error("This Pi host could not disable side chat tools.");
    if (typeof registry?.hasConfiguredAuth === "function" && typeof registry.streamSimple === "function") {
      const localAuth = session.modelRuntime.hasConfiguredAuth.bind(session.modelRuntime);
      session.modelRuntime.hasConfiguredAuth = (id) =>
        id === model.provider ? registry.hasConfiguredAuth(model) : localAuth(id);
    }
    return new PiSideSession(session, history, changed, registry);
  } catch (error) {
    session.dispose();
    throw error;
  }
}

class PiSideSession implements SideSession {
  readonly messages: unknown[] = [];
  busy = false;
  error: string | undefined;
  #disposed = false;
  #cancelled = false;
  #unsubscribe: () => void;
  constructor(
    private readonly session: AgentSession,
    readonly history: readonly unknown[],
    private readonly changed: () => void,
    registry: ModelRegistry | undefined,
  ) {
    // abort() alone cannot stop a prompt still inside Pi's async preflight. Check again at
    // the request boundary, before either the parent registry or the local transport runs.
    const runtime = session.modelRuntime;
    const stream = registry?.streamSimple?.bind(registry) ?? runtime.streamSimple.bind(runtime);
    runtime.streamSimple = (model, context, options) => {
      if (this.#cancelled || this.#disposed) {
        session.agent.abort();
        throw new DOMException("Side chat cancelled", "AbortError");
      }
      return stream(model, context, options);
    };
    // Track only new messages. Counting entries in session.messages would lose chat turns on compaction.
    this.#unsubscribe = session.subscribe((event) => {
      if (this.#disposed) return;
      if (event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end") return;
      if (event.message.role === "system") return;
      const lastMessage = this.messages[this.messages.length - 1];
      const lastRole =
        typeof lastMessage === "object" && lastMessage !== null ? (lastMessage as { role?: unknown }).role : undefined;
      if (event.type === "message_start" || this.messages.length === 0 || lastRole !== event.message.role) {
        this.messages.push(event.message);
      } else {
        this.messages[this.messages.length - 1] = event.message;
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        this.error =
          event.message.stopReason === "error"
            ? (event.message.errorMessage ?? "The provider could not answer.")
            : undefined;
      }
      this.changed();
    });
  }

  async prompt(text: string): Promise<void> {
    if (this.busy || this.#disposed) throw new Error("Side chat is no longer available for this question.");
    this.#cancelled = false;
    this.busy = true;
    this.error = undefined;
    this.changed();
    try {
      await this.session.prompt(text, { expandPromptTemplates: false });
    } catch (error) {
      if (this.#cancelled || this.#disposed) return;
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.busy = false;
      if (this.#disposed) this.#release();
      else this.changed();
    }
  }

  async cancel(): Promise<void> {
    if (!this.busy || this.#disposed) return;
    this.#cancelled = true;
    await this.session.abort();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.busy) void this.session.abort();
    else this.#release();
  }

  #release(): void {
    this.#unsubscribe();
    this.session.dispose();
  }
}
