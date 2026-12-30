import type { Component, TUI } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../../../_shared/host/render-profile.js";
import { createSessionConversationScreen, type SessionConversationScreen } from "../conversation-adapter.js";
import { sanitizeSessionText, sessionDisplayTitle, sessionIdentityKey } from "../model.js";
import { isAbortError, readSessionBranchViewFromFile } from "../preview.js";
import type { SessionBranchView, SessionCatalogEntry, SessionPreview } from "../types.js";

export interface SessionReaderHost {
  readonly tui: TUI;
  readonly theme?: ThemeLike;
  readonly getHeight: () => number;
  readonly canResume: boolean;
  readonly repaint: () => void;
  readonly mountSubView?: (root: Component, focus: Component) => void;
  readonly restoreShell?: () => void;
  readonly onPreviewLoaded: (key: string, preview: SessionPreview) => void;
  readonly onResume: (entry: SessionCatalogEntry, preview: SessionPreview | undefined) => void;
}

/** Owns the full-screen read-only conversation viewer lifecycle, async loading, and refresh state. */
export class SessionReaderController {
  #screen: SessionConversationScreen | undefined;
  #entry: SessionCatalogEntry | undefined;
  #branch: SessionBranchView | undefined;
  #abort: AbortController | undefined;
  #loading = false;
  #bytes: { readonly loaded: number; readonly total: number } | undefined;
  #error: string | undefined;
  #notice = "";
  #newEntriesNotice = "";
  #disposed = false;

  constructor(private readonly host: SessionReaderHost) {}

  get active(): boolean {
    return this.#screen !== undefined;
  }

  invalidate(): void {
    this.#screen?.conversationView.invalidate();
  }

  scrollBy(lines: number): void {
    this.#screen?.scrollView.scrollBy(lines);
  }

  handleInput(data: string): void {
    this.#screen?.focus.handleInput?.(data);
  }

  renderInline(width: number, height: number): string[] {
    return this.#screen ? this.#screen.renderInline(width, height) : [];
  }

  open(entry: SessionCatalogEntry): string | undefined {
    if (entry.unreadableReason !== undefined) {
      return `Cannot open unreadable session: ${sanitizeSessionText(entry.unreadableReason)}`;
    }
    this.#abort?.abort();
    this.#entry = entry;
    this.#branch = undefined;
    this.#error = undefined;
    this.#notice = "";
    this.#newEntriesNotice = "";

    const close = (): void => {
      this.#abort?.abort();
      this.#screen?.dispose();
      this.#screen = undefined;
      this.#entry = undefined;
      this.#branch = undefined;
      this.host.restoreShell?.();
      this.host.repaint();
    };

    const screen = createSessionConversationScreen({
      entry,
      tui: this.host.tui,
      ...(this.host.theme !== undefined ? { theme: this.host.theme } : {}),
      getHeight: this.host.getHeight,
      readBranch: () => this.#branch,
      readStatus: () => ({
        loading: this.#loading,
        ...(this.#bytes !== undefined ? { loadedBytes: this.#bytes.loaded, totalBytes: this.#bytes.total } : {}),
        ...(this.#error !== undefined ? { error: this.#error } : {}),
        ...(this.#newEntriesNotice !== "" ? { newEntriesNotice: this.#newEntriesNotice } : {}),
      }),
      onClose: close,
      onRefresh: () => this.#load(true),
      onResume: () => {
        if (entry.isCurrent) {
          close();
          this.host.onResume(entry, this.#branch?.preview);
          return;
        }
        if (!this.host.canResume) {
          this.#notice = "Read-only shortcut view: run /sessions to switch to another session.";
          this.host.repaint();
          return;
        }
        this.host.onResume(entry, this.#branch?.preview);
      },
      onJumpToEnd: () => {
        this.#newEntriesNotice = "";
      },
      onNotice: () => this.#notice,
    });
    this.#screen = screen;
    this.host.mountSubView?.(screen.root, screen.focus);
    this.#load(false);
    this.host.repaint();
    return undefined;
  }

  dispose(): void {
    this.#disposed = true;
    this.#abort?.abort();
    this.#screen?.dispose();
    this.#screen = undefined;
    this.#entry = undefined;
    this.#branch = undefined;
  }

  #load(isRefresh: boolean): void {
    const entry = this.#entry;
    if (entry === undefined || this.#disposed) return;
    this.#abort?.abort();
    const abort = new AbortController();
    this.#abort = abort;
    this.#loading = true;
    this.#bytes = undefined;
    this.#error = undefined;
    const prevCount = this.#branch?.items.length;

    void readSessionBranchViewFromFile(entry, {
      signal: abort.signal,
      onProgress: (loaded, total) => {
        if (this.#disposed || abort.signal.aborted || this.#abort !== abort) return;
        this.#bytes = { loaded, total };
        this.host.repaint();
      },
    }).then(
      (branch) => {
        if (this.#disposed || abort.signal.aborted || this.#abort !== abort) return;
        this.#loading = false;
        this.#bytes = undefined;
        if (branch.preview.error !== undefined) {
          this.#error = branch.preview.error;
        } else {
          this.#branch = branch;
          this.host.onPreviewLoaded(sessionIdentityKey(entry.identity), branch.preview);
          if (isRefresh && prevCount !== undefined && branch.items.length > prevCount) {
            this.#newEntriesNotice = "New entries saved on disk · press End to jump to bottom";
          }
        }
        this.host.repaint();
      },
      (error) => {
        if (this.#disposed || abort.signal.aborted || isAbortError(error)) return;
        this.#loading = false;
        this.#bytes = undefined;
        this.#error = error instanceof Error ? error.message : String(error);
        this.host.repaint();
      },
    );
  }
}

export function resumeLabelFor(entry: SessionCatalogEntry, preview: SessionPreview | undefined): string {
  return sessionDisplayTitle(entry, preview);
}
