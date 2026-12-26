/** Fixed, dependency-free safe DOM Markdown, diff, and clock helpers. No innerHTML or href/src sinks. */
export const viewerMarkdownScript =
  String.raw`
const INLINE_MD_RE = /` +
  "`([^`\\n]+)`" +
  String.raw`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\[([^\]]+)\]\(([^)\s]+)\)|(^|[^*\w])\*([^*\n]+)\*(?!\*)/g;

function formatClockTime(ts) {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

function renderDiffView(parent, diffText) {
  const box = element(parent, "div", null, "tool-diff");
  for (const line of String(diffText).split("\n")) {
    const cls = line.startsWith("+") ? "diff-added" : line.startsWith("-") ? "diff-removed" : "diff-context";
    element(box, "div", line || " ", cls);
  }
}

function renderInlineMarkdown(parent, text) {
  if (!text) return;
  INLINE_MD_RE.lastIndex = 0;
  let match = INLINE_MD_RE.exec(text);
  if (!match) {
    parent.textContent = text;
    return;
  }
  let pos = 0;
  while (match) {
    const start = match.index;
    if (start > pos) element(parent, "span", text.slice(pos, start));
    if (match[1] !== undefined) {
      element(parent, "code", match[1]);
    } else if (match[2] !== undefined) {
      element(parent, "strong", match[2]);
    } else if (match[3] !== undefined) {
      element(parent, "s", match[3]);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      const url = match[5].trim();
      const safe = /^(?:https?:|mailto:|file:)/i.test(url);
      const linkSpan = element(parent, "span", match[4], "md-link");
      if (safe) linkSpan.setAttribute("title", url);
    } else if (match[7] !== undefined) {
      if (match[6]) element(parent, "span", match[6]);
      element(parent, "em", match[7]);
    }
    pos = start + match[0].length;
    match = INLINE_MD_RE.exec(text);
  }
  if (pos < text.length) element(parent, "span", text.slice(pos));
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(trimmed) && trimmed.includes("|");
}

function renderMarkdown(parent, rawText) {
  if (!rawText) return;
  const lines = String(rawText).replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = line.match(/^(` +
  "```" +
  String.raw`|~~~)\s*([\w.+-]*)/);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2];
      i += 1;
      const codeLines = [];
      while (i < lines.length && !lines[i].startsWith(marker)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const wrap = element(parent, "div", null, "md-code-wrap");
      if (lang) element(wrap, "div", lang, "md-code-lang");
      const pre = element(wrap, "pre", null, "md-code");
      element(pre, "code", codeLines.join("\n"));
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const h = element(parent, "h4", null, "md-h md-h" + heading[1].length);
      renderInlineMarkdown(h, heading[2].trim());
      i += 1;
      continue;
    }
    if (/^(?:---|\*\*\*|___)\s*$/.test(line.trim())) {
      element(parent, "hr", null, "md-hr");
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      const bq = element(parent, "blockquote", null, "md-quote");
      renderInlineMarkdown(bq, qLines.join("\n"));
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const wrap = element(parent, "div", null, "md-table-wrap");
      const table = element(wrap, "table", null, "md-table");
      const thead = element(table, "thead");
      const htr = element(thead, "tr");
      for (const cell of headers) renderInlineMarkdown(element(htr, "th"), cell);
      const tbody = element(table, "tbody");
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const tr = element(tbody, "tr");
        const cells = splitTableRow(lines[i]);
        for (let c = 0; c < headers.length; c += 1) {
          renderInlineMarkdown(element(tr, "td"), cells[c] || "");
        }
        i += 1;
      }
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = element(parent, "ul", null, "md-list");
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        renderInlineMarkdown(element(ul, "li"), lines[i].replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = element(parent, "ol", null, "md-list");
      const start = Number.parseInt(line, 10);
      if (Number.isSafeInteger(start)) ol.setAttribute("start", String(start));
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        renderInlineMarkdown(element(ol, "li"), lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      continue;
    }
    // Consume the current line even if it only resembles a block opener (e.g. an empty heading).
    const para = [lines[i++]];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(` +
  "```" +
  String.raw`|~~~|#{1,4}\s+|>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/.test(lines[i]) &&
      !/^(?:---|\*\*\*|___)\s*$/.test(lines[i].trim()) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i += 1;
    }
    const p = element(parent, "p");
    renderInlineMarkdown(p, para.join("\n"));
  }
}
`;
