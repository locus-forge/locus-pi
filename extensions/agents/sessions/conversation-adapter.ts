import {
  getKeybindings,
  matchesKey,
  ScrollView,
  truncateToWidth,
  visibleWidth,
  VStack,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ThemeLike } from "../../_shared/host/render/profile.js";
import { NativeAgentConversation } from "../fleet/screens/native-conversation.js";
import {
  formatByteCount,
  formatRelativeSessionTime,
  formatShortSessionId,
  sanitizeSessionText,
  sessionDisplayTitle,
} from "./model.js";
import type { SessionBranchItem, SessionBranchView, SessionCatalogEntry } from "./types.js";

type Segment =
  | { readonly kind: "native"; readonly messages: unknown[] }
  | { readonly kind: "card"; readonly title: string; readonly body: string; readonly tone: "warning" | "muted" };

/**
 * Read-only conversation renderer for saved Pi sessions.
 * Reuses `NativeAgentConversation` WITHOUT `initialTask` and surfaces compaction/branch-summary cards explicitly.
 */
export class SessionConversationView implements Component {
  #nativeSegments: Array<{ messages: unknown[]; view: NativeAgentConversation }> = [];
  #lastBranch: SessionBranchView | undefined;
  #lastItemsRef: readonly SessionBranchItem[] | undefined;
  #segments: Segment[] = [];
  #toolsExpanded = false;

  constructor(
    private readonly readBranch: () => SessionBranchView | undefined,
    private readonly tui: TUI,
    private readonly cwd: string,
    private readonly theme?: ThemeLike,
    private readonly readStatus?: () => {
      readonly loading: boolean;
      readonly loadedBytes?: number;
      readonly totalBytes?: number;
      readonly error?: string;
    },
  ) {}

  toggleToolsExpanded(): void {
    this.#toolsExpanded = !this.#toolsExpanded;
    for (const segment of this.#nativeSegments) segment.view.toggleToolsExpanded();
    this.tui.requestRender();
  }

  invalidate(): void {
    for (const segment of this.#nativeSegments) segment.view.invalidate();
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const status = this.readStatus?.();
    if (status?.error) {
      return [this.#fg("error", `Cannot read saved session: ${sanitizeSessionText(status.error)}`)];
    }
    const branch = this.readBranch();
    if (branch === undefined) {
      if (status?.loading) {
        const bytesLabel =
          status.loadedBytes !== undefined && status.totalBytes !== undefined
            ? ` (${formatByteCount(status.loadedBytes)} / ${formatByteCount(status.totalBytes)})`
            : "";
        return [this.#fg("warning", `Loading saved branch${bytesLabel}… [Esc cancels]`)];
      }
      return [this.#fg("muted", "No saved branch messages.")];
    }

    if (branch !== this.#lastBranch || branch.items !== this.#lastItemsRef) {
      this.#rebuildSegments(branch);
    }

    if (this.#segments.length === 0) {
      return [this.#fg("muted", "This saved session has no user or assistant messages on the active branch.")];
    }

    const lines: string[] = [];
    let nativeIndex = 0;
    for (const segment of this.#segments) {
      if (segment.kind === "native") {
        const view = this.#nativeSegments[nativeIndex++]!.view;
        lines.push(...view.render(safeWidth));
      } else {
        if (lines.length > 0) lines.push("");
        lines.push(...this.#renderCard(segment.title, segment.body, segment.tone, safeWidth));
        lines.push("");
      }
    }
    return lines;
  }

  #rebuildSegments(branch: SessionBranchView): void {
    this.#lastBranch = branch;
    this.#lastItemsRef = branch.items;
    this.#segments = groupBranchItems(branch.items);
    const nextNative: Array<{ messages: unknown[]; view: NativeAgentConversation }> = [];
    for (const segment of this.#segments) {
      if (segment.kind !== "native") continue;
      // Intentionally pass NO `initialTask` so ordinary Pi sessions keep their exact user message.
      const view = new NativeAgentConversation(() => segment.messages, this.tui, branch.cwd || this.cwd);
      if (this.#toolsExpanded) view.toggleToolsExpanded();
      nextNative.push({ messages: segment.messages, view });
    }
    this.#nativeSegments = nextNative;
  }

  #renderCard(title: string, body: string, tone: "warning" | "muted", width: number): string[] {
    const innerWidth = Math.max(8, width - 2);
    const divider = "─".repeat(Math.min(width, 60));
    const lines = [this.#fg(tone, divider), this.#fg(tone, truncateToWidth(title, width))];
    const cleanBody = sanitizeSessionText(body).trim();
    if (cleanBody !== "") {
      for (const rawLine of cleanBody.split("\n")) {
        for (const wrapped of wrapTextWithAnsi(rawLine, innerWidth)) {
          lines.push(`  ${wrapped}`);
        }
      }
    }
    lines.push(this.#fg(tone, divider));
    return lines;
  }

  #fg(tone: string, text: string): string {
    return this.theme?.fg?.(tone, text) ?? text;
  }
}

function groupBranchItems(items: readonly SessionBranchItem[]): Segment[] {
  const segments: Segment[] = [];
  let nativeBucket: unknown[] = [];

  const flushNative = (): void => {
    if (nativeBucket.length > 0) {
      segments.push({ kind: "native", messages: nativeBucket });
      nativeBucket = [];
    }
  };

  for (const item of items) {
    if (item.kind === "compaction") {
      flushNative();
      segments.push({
        kind: "card",
        title: `[COMPACTION · ${item.tokensBefore.toLocaleString()} tokens compacted before this point]`,
        body: item.summary,
        tone: "warning",
      });
      continue;
    }
    if (item.kind === "branch_summary") {
      flushNative();
      const fromLabel = item.fromId ? ` from ${formatShortSessionId(item.fromId)}` : "";
      segments.push({
        kind: "card",
        title: `[BRANCH SUMMARY${fromLabel}]`,
        body: item.summary,
        tone: "warning",
      });
      continue;
    }
    const msg = item.message as {
      role?: unknown;
      command?: unknown;
      output?: unknown;
      content?: unknown;
      customType?: unknown;
      display?: unknown;
    };
    if (msg?.role === "user" || msg?.role === "assistant" || msg?.role === "toolResult") {
      nativeBucket.push(item.message);
      continue;
    }
    if (msg?.role === "bashExecution") {
      flushNative();
      const cmd = typeof msg.command === "string" ? msg.command : "";
      const out = typeof msg.output === "string" ? msg.output : "";
      segments.push({
        kind: "card",
        title: `[SHELL ! ${cmd}]`,
        body: out,
        tone: "muted",
      });
      continue;
    }
    if (msg?.role === "custom" && msg.display === true) {
      flushNative();
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content
                .filter((p): p is { type?: unknown; text?: unknown } => typeof p === "object" && p !== null)
                .filter((p) => p.type === "text" && typeof p.text === "string")
                .map((p) => p.text!)
                .join("\n")
            : "";
      segments.push({
        kind: "card",
        title: `[CUSTOM · ${typeof msg.customType === "string" ? msg.customType : "message"}]`,
        body: text,
        tone: "muted",
      });
    }
  }
  flushNative();
  return segments;
}

export interface SessionConversationScreenOptions {
  readonly entry: SessionCatalogEntry;
  readonly tui: TUI;
  readonly theme?: ThemeLike;
  readonly getHeight: () => number;
  readonly readBranch: () => SessionBranchView | undefined;
  readonly readStatus: () => {
    readonly loading: boolean;
    readonly loadedBytes?: number;
    readonly totalBytes?: number;
    readonly error?: string;
    readonly newEntriesNotice?: string;
  };
  readonly onClose: () => void;
  readonly onRefresh: () => void;
  readonly onResume: () => void;
  readonly onJumpToEnd?: () => void;
  readonly onNotice?: () => string;
}

export interface SessionConversationScreen {
  readonly root: VStack;
  readonly focus: Component;
  readonly scrollView: ScrollView;
  readonly conversationView: SessionConversationView;
  renderInline(width: number, height: number): string[];
  dispose(): void;
}

/**
 * Full-screen read-only conversation viewer backed by `ScrollView({ follow: "none" })`.
 * Scroll position never jumps to bottom on background/manual refreshes.
 */
export function createSessionConversationScreen(options: SessionConversationScreenOptions): SessionConversationScreen {
  const conversationView = new SessionConversationView(
    options.readBranch,
    options.tui,
    options.entry.cwd,
    options.theme,
    options.readStatus,
  );
  // follow: "none" guarantees older messages being read never snap to the bottom on refresh.
  const scrollView = new ScrollView(conversationView, { primary: true, follow: "none", scrollbar: "auto" });

  const header: Component = {
    invalidate() {},
    render: (width) => {
      const safeWidth = Math.max(1, width);
      const branch = options.readBranch();
      const preview = branch?.preview;
      const title = sessionDisplayTitle(options.entry, preview);
      const shortId = formatShortSessionId(options.entry.id);
      const updated = formatRelativeSessionTime(branch?.updatedAtMs ?? options.entry.updatedAtMs, Date.now());
      const badge = options.entry.isCurrent ? "[current]" : "Saved branch (read-only)";
      const top = `← Esc Back  ${title} · ID ${shortId} · Updated ${updated} · ${badge}`;
      const lines = [truncateToWidth(options.theme?.fg?.("accent", top) ?? top, safeWidth)];

      const warnings: string[] = [];
      if (preview?.hasCompaction) {
        const countNote = preview.compactedBeforeCount ? `${preview.compactedBeforeCount} earlier entries ` : "";
        warnings.push(`Compaction active (${countNote}summarized)`);
      }
      if (preview?.hasBranchSummary) warnings.push("Branch summary present");
      if (preview?.hasPartialTail) warnings.push("Partial trailing line ignored");
      if (preview?.truncated) warnings.push("Large session truncated to head+tail");
      if (warnings.length > 0) {
        const warnLine = `⚠ ${warnings.join(" · ")} · Read-only (file unchanged)`;
        lines.push(truncateToWidth(options.theme?.fg?.("warning", warnLine) ?? warnLine, safeWidth));
      }
      lines.push(options.theme?.fg?.("borderMuted", "─".repeat(safeWidth)) ?? "─".repeat(safeWidth));
      return lines;
    },
  };

  const controls: Component = {
    invalidate() {},
    render: (width) => {
      const safeWidth = Math.max(1, width);
      const status = options.readStatus();
      const extraNotice = options.onNotice?.() || status.newEntriesNotice || "";
      const resumeLabel = options.entry.isCurrent ? "[R] Return to chat" : "[R] Resume session";
      const keyLine = `[Esc] Back · [↑↓/PgUp/PgDn] Scroll · [Home/End] Top/Bottom · [Ctrl+O] Tools · [Ctrl+R] Refresh · ${resumeLabel}`;
      const lines = [options.theme?.fg?.("borderMuted", "─".repeat(safeWidth)) ?? "─".repeat(safeWidth)];
      if (extraNotice) {
        lines.push(truncateToWidth(options.theme?.fg?.("warning", extraNotice) ?? extraNotice, safeWidth));
      }
      lines.push(truncateToWidth(options.theme?.fg?.("muted", keyLine) ?? keyLine, safeWidth));
      return lines;
    },
    handleInput: (data) => {
      if (matchesKey(data, "escape") || matchesKey(data, "backspace")) {
        options.onClose();
        return;
      }
      if (getKeybindings().matches(data, "app.tools.expand")) {
        conversationView.toggleToolsExpanded();
        return;
      }
      const pageStep = Math.max(1, options.getHeight() - 6);
      if (matchesKey(data, "up")) scrollView.scrollBy(-1);
      else if (matchesKey(data, "down")) scrollView.scrollBy(1);
      else if (matchesKey(data, "pageUp")) scrollView.scrollBy(-pageStep);
      else if (matchesKey(data, "pageDown")) scrollView.scrollBy(pageStep);
      else if (matchesKey(data, "home") || data === "g") scrollView.scrollToStart();
      else if (matchesKey(data, "end") || data === "G") {
        scrollView.scrollToEnd();
        options.onJumpToEnd?.();
      } else if (matchesKey(data, "ctrl+r")) {
        options.onRefresh();
      } else if (data === "r" || data === "R" || matchesKey(data, "r") || matchesKey(data, "shift+r")) {
        options.onResume();
      }
      options.tui.requestRender();
    },
  };

  const root = new VStack([
    { component: header, grow: 0, shrink: 0 },
    { component: scrollView, basis: 0, grow: 1, minSize: 1 },
    { component: controls, grow: 0, shrink: 0 },
  ]);

  return {
    root,
    focus: controls,
    scrollView,
    conversationView,
    renderInline(width: number, height: number): string[] {
      const safeWidth = Math.max(1, width);
      const safeHeight = Math.max(5, height);
      const headerLines = header.render(safeWidth);
      const controlLines = controls.render(safeWidth);
      const bodyHeight = Math.max(1, safeHeight - headerLines.length - controlLines.length);
      const allLines = scrollView.render(safeWidth);
      scrollView.updateLayout(allLines.length, bodyHeight, () => options.tui.requestRender());
      const visible = allLines.slice(scrollView.scrollTop, scrollView.scrollTop + bodyHeight);
      while (visible.length < bodyHeight) visible.push("");
      return [...headerLines, ...visible, ...controlLines].map((line) =>
        visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth) : line,
      );
    },
    dispose(): void {},
  };
}
