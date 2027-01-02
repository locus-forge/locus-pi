import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThemeLike } from "../../../_shared/host/render/profile.js";
import {
  buildPreviewLines,
  compactDirectoryDisplay,
  compactSingleLine,
  directoryBaseName,
  formatRelativeSessionTime,
  sameSessionIdentity,
  sanitizeSessionText,
  sessionDisplayTitle,
  sessionIdentityKey,
  sessionLastPromptSnippet,
  type PreviewLine,
} from "../model.js";
import type { SessionBrowserScope, SessionCatalogEntry, SessionPreview } from "../types.js";

export interface BrowserRenderState {
  readonly width: number;
  readonly height: number;
  readonly split: boolean;
  readonly nowMs: number;
  readonly cwd: string;
  readonly sessionDir: string;
  readonly scope: SessionBrowserScope;
  readonly gitRoot: string | undefined;
  readonly entriesCount: number;
  readonly visible: readonly SessionCatalogEntry[];
  readonly selected: SessionCatalogEntry | undefined;
  readonly previews: ReadonlyMap<string, SessionPreview>;
  readonly loadingCatalog: boolean;
  readonly catalogLoaded: number;
  readonly catalogTotal: number;
  readonly catalogError: string | undefined;
  readonly loadingPreviewBytes: { readonly loaded: number; readonly total: number } | undefined;
  readonly listOffset: number;
  readonly previewOffset: number;
  readonly focus: "list" | "preview";
  readonly searchFocused: boolean;
  readonly searchQuery: string;
  readonly fullPaths: boolean;
  readonly notice: string;
  readonly theme: ThemeLike | undefined;
}

export interface BrowserRenderOutput {
  readonly lines: string[];
  readonly nextListOffset: number;
  readonly nextPreviewOffset: number;
  readonly contentHeight: number;
}

/** Pure frame renderer for `SessionsBrowser` (wide split `>= 115`, narrow single-pane `< 115`). */
export function renderSessionsBrowserFrame(state: BrowserRenderState): BrowserRenderOutput {
  const safeWidth = Math.max(1, state.width);
  const height = Math.max(5, state.height);
  const compactRows = height < 18;
  const linesPerRow = compactRows ? 1 : 2;

  const leftWidth = state.split ? Math.floor((safeWidth - 3) / 2) : safeWidth;
  const rightWidth = state.split ? Math.max(1, safeWidth - leftWidth - 3) : safeWidth;

  const headerLines = renderHeader(state, safeWidth, leftWidth, rightWidth);
  const footerReserved = 3;
  const contentHeight = Math.max(1, height - headerLines.length - footerReserved);

  const showProjectRow = state.visible.length > 0 && contentHeight >= 2;
  const sessionRowsBudget = Math.max(1, contentHeight - (showProjectRow ? 1 : 0));
  const listCapacity = Math.max(1, Math.floor(sessionRowsBudget / linesPerRow));
  const selectedIndex = state.selected
    ? state.visible.findIndex((entry) => sameSessionIdentity(entry.identity, state.selected!.identity))
    : -1;
  let nextListOffset = state.listOffset;
  if (selectedIndex >= 0) {
    if (selectedIndex < nextListOffset) nextListOffset = selectedIndex;
    if (selectedIndex >= nextListOffset + listCapacity) nextListOffset = selectedIndex - listCapacity + 1;
  }
  nextListOffset = Math.min(nextListOffset, Math.max(0, state.visible.length - listCapacity));

  const previewLines = renderPreviewPanel(state, rightWidth);
  const nextPreviewOffset = Math.min(state.previewOffset, Math.max(0, previewLines.length - contentHeight));

  const renderedLeft = renderListPanel(state, leftWidth, linesPerRow, listCapacity, nextListOffset, showProjectRow);
  const bodyLines: string[] = [];
  for (let i = 0; i < contentHeight; i++) {
    const left = padLine(truncateToWidth(renderedLeft[i] ?? "", leftWidth), leftWidth);
    const right = previewLines[nextPreviewOffset + i] ?? "";
    bodyLines.push(state.split ? `${left}${violet(" │ ")}${right}` : state.focus === "preview" ? right : left);
  }

  const footerLines = renderFooter(state, safeWidth, previewLines.length, nextPreviewOffset, contentHeight);
  const all = [...headerLines, ...bodyLines, ...footerLines].slice(0, height);
  while (all.length < height) all.push("");
  return {
    lines: all.map((line) => truncateToWidth(line, safeWidth)),
    nextListOffset,
    nextPreviewOffset,
    contentHeight,
  };
}

function renderHeader(state: BrowserRenderState, width: number, leftWidth: number, rightWidth: number): string[] {
  const activeDir = activeScopeDirectory(state);
  const projectName = directoryBaseName(activeDir);
  const scopeFolder = compactDirectoryDisplay(activeDir, Math.max(16, Math.floor(width / 2)), state.fullPaths);
  const countLabel = state.loadingCatalog
    ? `Scanning: ${state.catalogLoaded}/${state.catalogTotal || "?"}…`
    : `${state.entriesCount} session${state.entriesCount === 1 ? "" : "s"}`;
  const scopeLabel =
    state.gitRoot === undefined
      ? "Current folder"
      : state.scope === "git-root"
        ? "Git root (G folder)"
        : "Current folder (G Git root)";
  const titleLine = violet(truncateToWidth(`Sessions Command Center · Project: ${projectName}`, width));
  const scopeLine = quiet(
    state.theme,
    truncateToWidth(`Folder: ${scopeFolder}  ·  Scope: ${scopeLabel}  ·  ${countLabel}`, width),
  );

  const cursor = state.searchFocused ? "▌" : "";
  const matchText = state.loadingCatalog
    ? "indexing…"
    : state.searchQuery
      ? `matches ${state.visible.length}/${state.entriesCount}`
      : `showing ${state.visible.length}`;
  const searchPrefix = `${state.searchFocused ? "› " : "  "}Search (/): ${sanitizeSessionText(state.searchQuery)}${cursor}`;
  const searchLine = truncateToWidth(padBetween(searchPrefix, quiet(state.theme, matchText), width), width);

  const timeColumnWidth = leftWidth >= 35 ? 10 : 0;
  const listHeading = (state.focus === "list" && !state.searchFocused ? "› " : "  ") + "Sessions";
  const detailHeading = (state.focus === "preview" && !state.searchFocused ? "› " : "  ") + "Session Details";
  const listTitleWidth = leftWidth - timeColumnWidth - (timeColumnWidth ? 1 : 0);
  const listTitle =
    padLine(violet(truncateToWidth(listHeading, listTitleWidth)), listTitleWidth) +
    (timeColumnWidth ? " " + quiet(state.theme, padRightAlign("Updated", timeColumnWidth)) : "");
  const detailTitle = violet(truncateToWidth(detailHeading, rightWidth));
  const paneHeadings = state.split
    ? `${listTitle}${violet(" │ ")}${detailTitle}`
    : state.focus === "preview"
      ? violet(truncateToWidth(detailHeading, width))
      : listTitle;

  return [titleLine, scopeLine, searchLine, violet("─".repeat(width)), paneHeadings];
}

function renderListPanel(
  state: BrowserRenderState,
  leftWidth: number,
  linesPerRow: number,
  capacity: number,
  listOffset: number,
  showProjectRow: boolean,
): string[] {
  const lines: string[] = [];
  if (state.catalogError !== undefined && state.visible.length === 0) {
    lines.push(
      errorText(
        state.theme,
        truncateToWidth(`Error reading sessions: ${sanitizeSessionText(state.catalogError)}`, leftWidth),
      ),
    );
    return lines;
  }
  if (state.visible.length === 0) {
    if (state.loadingCatalog) {
      lines.push(
        quiet(state.theme, `Scanning saved Pi sessions (${state.catalogLoaded}/${state.catalogTotal || "?"})…`),
      );
    } else if (state.searchQuery !== "") {
      lines.push(
        quiet(state.theme, `No sessions match "${compactSingleLine(state.searchQuery)}". Press Esc to clear.`),
      );
    } else {
      const emptyLabel =
        state.scope === "git-root" ? "No saved Pi sessions in Git root." : "No saved Pi sessions in current folder.";
      lines.push(quiet(state.theme, emptyLabel));
      lines.push(
        quiet(
          state.theme,
          `Dir: ${compactDirectoryDisplay(state.sessionDir, Math.max(10, leftWidth - 5), state.fullPaths)}`,
        ),
      );
      if (state.gitRoot !== undefined) {
        const hint =
          state.scope === "git-root"
            ? "Press G to return to current folder."
            : `Press G to view Git root sessions (${directoryBaseName(state.gitRoot)}).`;
        lines.push(quiet(state.theme, truncateToWidth(hint, leftWidth)));
      }
    }
    return lines;
  }

  if (showProjectRow) {
    const projectName = directoryBaseName(activeScopeDirectory(state));
    const projectRight = state.searchQuery
      ? `${state.visible.length}/${state.entriesCount}`
      : `${state.visible.length} saved`;
    const projectLabel = quiet(state.theme, `  Project: ${projectName}`);
    lines.push(padLine(padBetween(projectLabel, quiet(state.theme, projectRight), leftWidth), leftWidth));
  }

  const slice = state.visible.slice(listOffset, listOffset + capacity);
  for (let i = 0; i < slice.length; i++) {
    const entry = slice[i]!;
    const absoluteIndex = listOffset + i;
    const isLast = absoluteIndex === state.visible.length - 1;
    const branch = isLast ? "└─" : "├─";
    const continuation = isLast ? "  " : "│ ";
    const isSelected = state.selected !== undefined && sameSessionIdentity(entry.identity, state.selected.identity);
    const preview = state.previews.get(sessionIdentityKey(entry.identity));
    const marker = isSelected ? "▸ " : "  ";
    const badge = entry.isCurrent
      ? successText(state.theme, "● [current] ")
      : entry.unreadableReason || preview?.error
        ? errorText(state.theme, "! ")
        : "○ ";
    const timeText = formatRelativeSessionTime(entry.updatedAtMs, state.nowMs);
    const prefix = `${quiet(state.theme, `  ${branch}`)}${marker}`;
    const titleBudget = Math.max(
      6,
      leftWidth - visibleWidth(prefix) - visibleWidth(badge) - visibleWidth(timeText) - 2,
    );
    const title = truncateToWidth(sessionDisplayTitle(entry, preview), titleBudget);
    let row1 = padLine(
      truncateToWidth(padBetween(`${prefix}${badge}${title}`, quiet(state.theme, timeText), leftWidth), leftWidth),
      leftWidth,
    );
    if (isSelected) row1 = selectedRow(state.theme, row1);
    lines.push(row1);

    if (linesPerRow === 2) {
      const snippet = sessionLastPromptSnippet(entry, preview);
      const subText = entry.unreadableReason
        ? `  ${continuation}  ! ${compactSingleLine(entry.unreadableReason)}`
        : snippet
          ? `  ${continuation}  └ "${snippet}"`
          : `  ${continuation}  └ (no user prompt yet)`;
      let row2 = padLine(truncateToWidth(quiet(state.theme, subText), leftWidth), leftWidth);
      if (isSelected) row2 = selectedRow(state.theme, row2);
      lines.push(row2);
    }
  }
  return lines;
}

function renderPreviewPanel(state: BrowserRenderState, rightWidth: number): string[] {
  const selected = state.selected;
  if (selected === undefined) {
    return [
      quiet(state.theme, state.loadingCatalog ? "Scanning saved sessions…" : "Select a saved session to inspect."),
    ];
  }
  const preview = state.previews.get(sessionIdentityKey(selected.identity));
  const structured = buildPreviewLines(selected, preview, {
    nowMs: state.nowMs,
    fullPaths: state.fullPaths,
    sessionDir: state.sessionDir,
    loading: preview === undefined && selected.unreadableReason === undefined,
    ...(state.loadingPreviewBytes !== undefined ? { loadingBytes: state.loadingPreviewBytes } : {}),
  });
  const lines =
    state.scope === "git-root"
      ? structured.map((line, index) =>
          index === 1 ? { ...line, text: line.text.replace(" · Scope: Current folder", " · Scope: Git root") } : line,
        )
      : structured;
  return lines.flatMap((line) => paintPreviewLine(state.theme, line, rightWidth));
}

function paintPreviewLine(theme: ThemeLike | undefined, line: PreviewLine, width: number): string[] {
  const wrapped = line.text === "" ? [""] : wrapTextWithAnsi(line.text, Math.max(1, width));
  return wrapped.map((chunk) => {
    if (line.tone === "heading") return violet(chunk);
    if (line.tone === "success") return successText(theme, chunk);
    if (line.tone === "warning") return warningText(theme, chunk);
    if (line.tone === "error") return errorText(theme, chunk);
    if (line.tone === "meta" || line.tone === "muted") return quiet(theme, chunk);
    return chunk;
  });
}

function renderFooter(
  state: BrowserRenderState,
  width: number,
  totalPreview: number,
  previewOffset: number,
  contentHeight: number,
): string[] {
  const resumeText = state.selected?.isCurrent ? "R return" : "R resume";
  const scopeHint = state.gitRoot !== undefined ? " · G scope" : "";
  const controls = state.searchFocused
    ? "Type to filter · ↑↓ select · Ctrl+U clear · Enter/Esc finish search"
    : ([
        `/ search · Shift+Tab/1-2 tabs · Tab pane · ↑↓ select · Enter read · ${resumeText} · Ctrl+R refresh · P paths${scopeHint} · Esc back`,
        `/ search · 1/2 tabs · Tab pane · Enter read · ${resumeText} · P paths${scopeHint} · Esc back`,
        `/ search · Tab · Enter · ${resumeText}${scopeHint} · Esc`,
      ].find((c) => visibleWidth(c) <= width) ?? `Enter · ${resumeText} · Esc`);
  const end = Math.min(totalPreview, previewOffset + contentHeight);
  const projectName = directoryBaseName(activeScopeDirectory(state));
  const status = `Focus: ${state.focus} · Project: ${projectName} · Paths: ${state.fullPaths ? "full" : "short"} · Details ${totalPreview ? previewOffset + 1 : 0}–${end}/${totalPreview}`;
  return [
    violet("─".repeat(width)),
    truncateToWidth(state.notice ? warningText(state.theme, state.notice) : quiet(state.theme, controls), width),
    truncateToWidth(quiet(state.theme, status), width),
  ];
}

function activeScopeDirectory(state: BrowserRenderState): string {
  return state.scope === "git-root" && state.gitRoot !== undefined ? state.gitRoot : state.cwd;
}

const quiet = (theme: ThemeLike | undefined, text: string) =>
  theme?.fg?.("muted", text) ?? `\x1b[38;5;147m${text}\x1b[39m`;
const violet = (text: string) => `\x1b[38;5;141m${text}\x1b[39m`;
const successText = (theme: ThemeLike | undefined, text: string) =>
  theme?.fg?.("success", text) ?? `\x1b[38;5;84m${text}\x1b[39m`;
const warningText = (theme: ThemeLike | undefined, text: string) =>
  theme?.fg?.("warning", text) ?? `\x1b[38;5;221m${text}\x1b[39m`;
const errorText = (theme: ThemeLike | undefined, text: string) =>
  theme?.fg?.("error", text) ?? `\x1b[38;5;203m${text}\x1b[39m`;
const selectedRow = (theme: ThemeLike | undefined, line: string) =>
  theme?.bg?.("userMessageBg", line) ?? `\x1b[48;2;38;34;48m${line}\x1b[49m`;
const padLine = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
const padRightAlign = (text: string, width: number) => " ".repeat(Math.max(0, width - visibleWidth(text))) + text;
const padBetween = (left: string, right: string, width: number) =>
  truncateToWidth(`${left}${" ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)))}${right}`, width);
