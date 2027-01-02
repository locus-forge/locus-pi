import { decodePrintableKey, matchesKey, type Component, type TUI } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../../_shared/host/render/profile.js";
import { resolveAlternateGitRoot, resolveScopedBrowserContext, SessionCatalog } from "./catalog.js";
import {
  filterSessions,
  resolveSelectedSession,
  sameSessionIdentity,
  sanitizeSessionText,
  sessionDisplayTitle,
  sessionIdentityKey,
} from "./model.js";
import { isAbortError, SessionPreviewLoader } from "./preview.js";
import { renderSessionsBrowserFrame } from "./ui/browser-render.js";
import { SessionReaderController } from "./ui/reader-controller.js";
import type {
  ResumeIntent,
  SessionBrowserContext,
  SessionBrowserScope,
  SessionCatalogEntry,
  SessionCatalogProgress,
  SessionIdentity,
  SessionPreview,
} from "./types.js";

const SPLIT_WIDTH_THRESHOLD = 115;

export interface SessionsBrowserOptions {
  readonly context: SessionBrowserContext;
  readonly getHeight: () => number;
  readonly tui: TUI;
  readonly repaint: () => void;
  readonly dismiss: () => void;
  readonly onResumeIntent: (intent: ResumeIntent) => void;
  readonly theme?: ThemeLike;
  readonly initialSearchQuery?: string;
  readonly mountSubView?: (root: Component, focus: Component) => void;
  readonly restoreShell?: () => void;
  readonly catalog?: SessionCatalog;
  readonly previewLoader?: SessionPreviewLoader;
  readonly now?: () => number;
}

/** Terminal browser for saved native Pi sessions, scoped to cwd by default with optional Git-root toggle. */
export class SessionsBrowser implements Component {
  readonly #catalog: SessionCatalog;
  readonly #previewLoader: SessionPreviewLoader;
  readonly #reader: SessionReaderController;
  readonly #previews = new Map<string, SessionPreview>();
  readonly #now: () => number;
  readonly #gitRoot: string | undefined;
  #entries: SessionCatalogEntry[] = [];
  #sessionDir: string;
  #scope: SessionBrowserScope = "cwd";
  #loadingCatalog = false;
  #catalogLoaded = 0;
  #catalogTotal = 0;
  #catalogError: string | undefined;
  #activated = false;
  #disposed = false;

  #selected: SessionIdentity | undefined;
  #selectionPinned = false;
  #listOffset = 0;
  #previewOffset = 0;
  #previewPageSize = 16;
  #focus: "list" | "preview" = "list";
  #searchFocused = false;
  #searchQuery = "";
  #fullPaths = false;
  #notice = "";

  #catalogAbort: AbortController | undefined;
  #selectionAbort: AbortController | undefined;
  #selectionSeq = 0;
  #loadingPreviewBytes: { readonly loaded: number; readonly total: number } | undefined;

  constructor(private readonly options: SessionsBrowserOptions) {
    this.#catalog = options.catalog ?? new SessionCatalog();
    this.#previewLoader = options.previewLoader ?? new SessionPreviewLoader();
    this.#now = options.now ?? (() => Date.now());
    this.#gitRoot = resolveAlternateGitRoot(options.context)?.gitRoot;
    this.#sessionDir = options.context.sessionDir ?? options.context.cwd;
    this.#searchQuery = options.initialSearchQuery?.trim() ?? "";
    this.#reader = new SessionReaderController({
      tui: options.tui,
      ...(options.theme !== undefined ? { theme: options.theme } : {}),
      getHeight: options.getHeight,
      canResume: options.context.canResume,
      repaint: options.repaint,
      ...(options.mountSubView !== undefined ? { mountSubView: options.mountSubView } : {}),
      ...(options.restoreShell !== undefined ? { restoreShell: options.restoreShell } : {}),
      onPreviewLoaded: (key, preview) => {
        this.#previews.set(key, preview);
      },
      onResume: (entry, preview) => this.#triggerResume(entry, preview),
    });
  }

  get selectedKey(): string | undefined {
    return this.#selected === undefined ? undefined : sessionIdentityKey(this.#selected);
  }

  isCapturingTextInput(): boolean {
    return this.#searchFocused;
  }

  isInConversationView(): boolean {
    return this.#reader.active;
  }

  invalidate(): void {
    this.#reader.invalidate();
  }

  activate(): void {
    if (this.#activated || this.#disposed) return;
    this.#activated = true;
    this.refresh();
  }

  refresh(): void {
    if (this.#disposed) return;
    this.#catalogAbort?.abort();
    const abort = new AbortController();
    this.#catalogAbort = abort;
    const scopedContext = resolveScopedBrowserContext(this.options.context, this.#scope);
    this.#sessionDir = scopedContext.sessionDir ?? scopedContext.cwd;
    this.#loadingCatalog = true;
    this.#catalogError = undefined;
    this.options.repaint();

    void this.#catalog
      .list(scopedContext, {
        signal: abort.signal,
        onProgress: (progress) => {
          if (this.#disposed || abort.signal.aborted || this.#catalogAbort !== abort) return;
          this.#applyCatalogProgress(progress);
        },
      })
      .then(
        (finalProgress) => {
          if (this.#disposed || abort.signal.aborted || this.#catalogAbort !== abort) return;
          this.#applyCatalogProgress(finalProgress);
        },
        (error) => {
          if (this.#disposed || abort.signal.aborted || isAbortError(error)) return;
          this.#loadingCatalog = false;
          this.#catalogError = error instanceof Error ? error.message : String(error);
          this.options.repaint();
        },
      );
  }

  scrollDetailsBy(lines: number): void {
    if (lines === 0) return;
    if (this.#reader.active) {
      this.#reader.scrollBy(lines);
      this.options.repaint();
      return;
    }
    const step = Math.sign(lines) * (Math.abs(lines) === 1 ? this.#previewPageSize : Math.abs(lines));
    this.#previewOffset = Math.max(0, this.#previewOffset + step);
    this.#focus = "preview";
    this.options.repaint();
  }

  handleInput(data: string): void {
    if (this.#disposed) return;
    if (this.#reader.active) {
      this.#reader.handleInput(data);
      return;
    }
    if (this.#searchFocused) {
      this.#handleSearchInput(data);
      return;
    }
    if (data === "/" || decodePrintableKey(data) === "/") {
      this.#searchFocused = true;
      this.#notice = "";
      this.options.repaint();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.#loadingPreviewBytes !== undefined && this.#selectionAbort !== undefined) {
        this.#selectionAbort.abort();
        this.#loadingPreviewBytes = undefined;
        this.#notice = "Cancelled large session read.";
      } else if (this.#searchQuery !== "") {
        this.#searchQuery = "";
        this.#syncSelection(false);
      } else {
        this.options.dismiss();
        return;
      }
      this.options.repaint();
      return;
    }
    if (matchesKey(data, "backspace")) {
      if (this.#searchQuery !== "") {
        this.#searchQuery = "";
        this.#syncSelection(false);
        this.options.repaint();
      } else this.options.dismiss();
      return;
    }
    if (matchesKey(data, "left")) {
      if (this.#focus === "preview") this.#focus = "list";
      else {
        this.options.dismiss();
        return;
      }
    } else if (matchesKey(data, "right")) this.#focus = "preview";
    else if (matchesKey(data, "tab")) this.#focus = this.#focus === "list" ? "preview" : "list";
    else if (matchesLayoutKey(data, "p", "з")) {
      this.#fullPaths = !this.#fullPaths;
      this.#previewOffset = 0;
    } else if (matchesLayoutKey(data, "g", "п")) {
      this.#toggleScope();
      return;
    } else if (matchesKey(data, "ctrl+r")) {
      this.#notice = "";
      this.refresh();
      return;
    } else if (matchesKey(data, "pageDown")) {
      this.scrollDetailsBy(this.#previewPageSize);
      return;
    } else if (matchesKey(data, "pageUp")) {
      this.scrollDetailsBy(-this.#previewPageSize);
      return;
    } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const delta = matchesKey(data, "up") ? -1 : 1;
      if (this.#focus === "preview") this.#previewOffset = Math.max(0, this.#previewOffset + delta);
      else this.#moveSelection(delta);
      this.#notice = "";
    } else if (matchesKey(data, "enter")) {
      this.#openConversationViewer();
      return;
    } else if (data === "r" || data === "R" || matchesKey(data, "r") || matchesKey(data, "shift+r")) {
      this.#triggerResume(this.#selectedEntry());
      return;
    }
    this.options.repaint();
  }

  render(width: number): string[] {
    if (!this.#activated) this.activate();
    const safeWidth = Math.max(1, width);
    const height = Math.max(5, this.options.getHeight());
    if (this.#reader.active && this.options.mountSubView === undefined) {
      return this.#reader.renderInline(safeWidth, height);
    }
    const visible = this.#visibleEntries();
    const selected = this.#selectedEntry(visible);
    const rendered = renderSessionsBrowserFrame({
      width: safeWidth,
      height,
      split: safeWidth >= SPLIT_WIDTH_THRESHOLD,
      nowMs: this.#now(),
      cwd: this.options.context.cwd,
      sessionDir: this.#sessionDir,
      scope: this.#scope,
      gitRoot: this.#gitRoot,
      entriesCount: this.#entries.length,
      visible,
      selected,
      previews: this.#previews,
      loadingCatalog: this.#loadingCatalog,
      catalogLoaded: this.#catalogLoaded,
      catalogTotal: this.#catalogTotal,
      catalogError: this.#catalogError,
      loadingPreviewBytes: this.#loadingPreviewBytes,
      listOffset: this.#listOffset,
      previewOffset: this.#previewOffset,
      focus: this.#focus,
      searchFocused: this.#searchFocused,
      searchQuery: this.#searchQuery,
      fullPaths: this.#fullPaths,
      notice: this.#notice,
      theme: this.options.theme,
    });
    this.#listOffset = rendered.nextListOffset;
    this.#previewOffset = rendered.nextPreviewOffset;
    this.#previewPageSize = rendered.contentHeight;
    return rendered.lines;
  }

  dispose(): void {
    this.#disposed = true;
    this.#catalogAbort?.abort();
    this.#selectionAbort?.abort();
    this.#reader.dispose();
    this.#previewLoader.dispose();
  }

  #toggleScope(): void {
    if (this.#gitRoot === undefined) return;
    this.#scope = this.#scope === "cwd" ? "git-root" : "cwd";
    this.#entries = [];
    this.#selectionPinned = false;
    this.#listOffset = this.#previewOffset = this.#catalogLoaded = this.#catalogTotal = 0;
    this.#selected = this.#loadingPreviewBytes = undefined;
    this.#selectionAbort?.abort();
    this.#notice = "";
    this.refresh();
  }

  #applyCatalogProgress(progress: SessionCatalogProgress): void {
    this.#entries = [...progress.entries];
    this.#sessionDir = progress.sessionDir;
    this.#loadingCatalog = progress.loading;
    this.#catalogLoaded = progress.loaded;
    this.#catalogTotal = progress.total;
    this.#catalogError = progress.error;
    this.#syncSelection(true);
    if (!progress.loading && this.#selected !== undefined) this.#selectionPinned = true;
    this.options.repaint();
  }

  #moveSelection(delta: number): void {
    const visible = this.#visibleEntries();
    if (visible.length === 0) return;
    const idx = visible.findIndex((entry) => sameSessionIdentity(entry.identity, this.#selected));
    const next = visible[(Math.max(0, idx) + delta + visible.length) % visible.length]!;
    this.#selected = next.identity;
    this.#selectionPinned = true;
    this.#previewOffset = 0;
    this.#loadSelectedPreview();
  }

  #handleSearchInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
      this.#searchFocused = false;
      this.options.repaint();
      return;
    }
    if (matchesKey(data, "ctrl+u")) {
      this.#searchQuery = "";
      this.#syncSelection(false);
      this.options.repaint();
      return;
    }
    if (matchesKey(data, "backspace")) {
      const chars = [...this.#searchQuery];
      if (chars.length > 0) {
        chars.pop();
        this.#searchQuery = chars.join("");
        this.#syncSelection(false);
      }
      this.options.repaint();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      this.#moveSelection(matchesKey(data, "up") ? -1 : 1);
      this.options.repaint();
      return;
    }
    const printable =
      decodePrintableKey(data) ??
      (data.length > 0 && !data.startsWith("\x1b") && !/[\x00-\x1f\x7f]/u.test(data) ? data : undefined);
    if (printable !== undefined && !/[\x00-\x1f\x7f]/u.test(printable)) {
      this.#searchQuery += printable;
      this.#syncSelection(false);
      this.options.repaint();
    }
  }

  #visibleEntries(): SessionCatalogEntry[] {
    return filterSessions(this.#entries, this.#searchQuery, this.#previews);
  }

  #selectedEntry(visible = this.#visibleEntries()): SessionCatalogEntry | undefined {
    return this.#selected === undefined
      ? visible[0]
      : (visible.find((e) => sameSessionIdentity(e.identity, this.#selected)) ?? visible[0]);
  }

  #syncSelection(preserveScroll: boolean): void {
    const visible = this.#visibleEntries();
    const prevKey = this.#selected ? sessionIdentityKey(this.#selected) : undefined;
    this.#selected = resolveSelectedSession(visible, this.#selectionPinned ? this.#selected : undefined);
    const nextKey = this.#selected ? sessionIdentityKey(this.#selected) : undefined;
    if (!preserveScroll && prevKey !== nextKey) this.#previewOffset = 0;
    if (prevKey !== nextKey || (this.#selected !== undefined && !this.#previews.has(nextKey!))) {
      this.#loadSelectedPreview();
    }
    this.#hydrateVisibleSnippets();
  }

  #loadSelectedPreview(): void {
    const entry = this.#selectedEntry();
    this.#selectionAbort?.abort();
    this.#loadingPreviewBytes = undefined;
    if (entry === undefined || entry.unreadableReason !== undefined) return;
    const cached = this.#previewLoader.getCachedPreview(entry);
    if (cached !== undefined) {
      this.#previews.set(sessionIdentityKey(entry.identity), cached);
      return;
    }
    const abort = new AbortController();
    this.#selectionAbort = abort;
    const seq = ++this.#selectionSeq;
    void this.#previewLoader
      .loadPreview(entry, {
        priority: "high",
        signal: abort.signal,
        onProgress: (loaded, total) => {
          if (this.#disposed || seq !== this.#selectionSeq || abort.signal.aborted) return;
          this.#loadingPreviewBytes = { loaded, total };
          this.options.repaint();
        },
      })
      .then(
        (preview) => {
          if (this.#disposed || seq !== this.#selectionSeq || abort.signal.aborted) return;
          this.#loadingPreviewBytes = undefined;
          this.#previews.set(sessionIdentityKey(entry.identity), preview);
          this.options.repaint();
        },
        (error) => {
          if (this.#disposed || seq !== this.#selectionSeq || isAbortError(error)) return;
          this.#loadingPreviewBytes = undefined;
          this.options.repaint();
        },
      );
  }

  #hydrateVisibleSnippets(): void {
    const slice = this.#visibleEntries().slice(this.#listOffset, this.#listOffset + 12);
    for (const entry of slice) {
      if (entry.unreadableReason !== undefined || this.#previewLoader.hasCachedOrPending(entry.identity)) continue;
      const key = sessionIdentityKey(entry.identity);
      void this.#previewLoader.loadPreview(entry, { priority: "low" }).then(
        (preview) => {
          if (this.#disposed) return;
          this.#previews.set(key, preview);
          this.options.repaint();
        },
        () => {},
      );
    }
  }

  #openConversationViewer(): void {
    const entry = this.#selectedEntry();
    if (entry === undefined) {
      this.#notice = "No session selected.";
      this.options.repaint();
      return;
    }
    this.#selectionPinned = true;
    this.#notice = "";
    const error = this.#reader.open(entry);
    if (error !== undefined) {
      this.#notice = error;
      this.options.repaint();
    }
  }

  #triggerResume(entry: SessionCatalogEntry | undefined, overridePreview?: SessionPreview): void {
    if (entry === undefined) {
      this.#notice = "No session selected.";
      this.options.repaint();
      return;
    }
    if (entry.unreadableReason !== undefined) {
      this.#notice = `Cannot resume unreadable session: ${sanitizeSessionText(entry.unreadableReason)}`;
      this.options.repaint();
      return;
    }
    const preview = overridePreview ?? this.#previews.get(sessionIdentityKey(entry.identity));
    if (preview?.error !== undefined) {
      this.#notice = `Cannot resume unreadable session: ${sanitizeSessionText(preview.error)}`;
      this.options.repaint();
      return;
    }
    if (!entry.isCurrent && !this.options.context.canResume) {
      this.#notice = "Read-only shortcut view: run /sessions to switch to another session.";
      this.options.repaint();
      return;
    }
    this.options.onResumeIntent({
      sessionId: entry.id,
      sessionPath: entry.path,
      sessionLabel: sessionDisplayTitle(entry, preview),
      sourceEpoch: this.options.context.sourceEpoch,
      isCurrent: entry.isCurrent,
    });
  }
}

function matchesLayoutKey(data: string, latin: "p" | "g", cyrillic: string): boolean {
  const ch = (decodePrintableKey(data) ?? data).toLowerCase();
  return matchesKey(data, latin) || matchesKey(data, `shift+${latin}`) || ch === latin || ch === cyrillic;
}
