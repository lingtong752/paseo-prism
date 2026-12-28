export type DenseLinkKind = "external" | "anchor" | "file";

export type DenseInlineSpan =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "strong"; readonly children: readonly DenseInlineSpan[] }
  | { readonly type: "em"; readonly children: readonly DenseInlineSpan[] }
  | { readonly type: "strike"; readonly children: readonly DenseInlineSpan[] }
  | { readonly type: "code"; readonly text: string; readonly isFilePath: boolean }
  | {
      readonly type: "link";
      readonly kind: DenseLinkKind;
      readonly label: string;
      readonly href: string;
    };

export interface DenseListItem {
  readonly marker: string;
  readonly indent: number;
  readonly checked?: boolean;
  readonly spans: readonly DenseInlineSpan[];
}

export type DenseTableAlignment = "left" | "center" | "right";

export type DenseBlock =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3 | 4; readonly spans: readonly DenseInlineSpan[] }
  | { readonly type: "paragraph"; readonly spans: readonly DenseInlineSpan[] }
  | { readonly type: "blockquote"; readonly blocks: readonly DenseBlock[] }
  | { readonly type: "code"; readonly language: string; readonly content: string }
  | {
      readonly type: "table";
      readonly headers: readonly (readonly DenseInlineSpan[])[];
      readonly alignments: readonly DenseTableAlignment[];
      readonly rows: readonly (readonly (readonly DenseInlineSpan[])[])[];
    }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly DenseListItem[] }
  | { readonly type: "hr" };

const MAX_NATIVE_DENSE_CHARS = 48_000;

const LOCAL_FILE_PATH_RE =
  /^(?:~\/|\/|\.{1,2}\/|[A-Za-z0-9_@.-]+\/)[A-Za-z0-9_@./-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)?$|^[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|py|go|rs|java|kt|swift|sh|yml|yaml|toml)(?::\d+(?::\d+)?)?$/;

export function isLikelyFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 180 || /\s/.test(trimmed)) return false;
  if (/^(?:https?|mailto|paseo):/i.test(trimmed)) return false;
  return LOCAL_FILE_PATH_RE.test(trimmed);
}

export function classifyDenseLink(href: string): DenseLinkKind {
  const trimmed = href.trim();
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return "external";
  if (trimmed.startsWith("#")) return "anchor";
  return "file";
}

function stripFencedCodeForDetection(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fenceChar && match) {
      fenceChar = match[1][0];
      fenceLen = match[1].length;
      continue;
    }
    if (fenceChar) {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

export function shouldFallbackToNativeMarkdown(text: string): boolean {
  if (!text || text.length > MAX_NATIVE_DENSE_CHARS) return true;
  const outsideCode = stripFencedCodeForDetection(text);
  if (/\$\$|\\\[|\\\(/.test(outsideCode)) return true;
  if (/^\s*:::/m.test(outsideCode)) return true;
  if (/!\[[^\]]*\]\([^)]+\)/.test(outsideCode)) return true;
  if (/<(?:details|summary|table|img|svg|iframe|video|audio)\b/i.test(outsideCode)) return true;
  return false;
}

function parseRgb(color: string): [number, number, number] | null {
  const trimmed = color.trim();
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
    }
    return null;
  }
  const rgbMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }
  return null;
}

function toHexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");
}

export function mixThemeColors(fg: string, bg: string, fgWeight: number): string {
  const clamped = Math.max(0, Math.min(1, fgWeight));
  const fgRgb = parseRgb(fg);
  const bgRgb = parseRgb(bg);
  if (!fgRgb || !bgRgb) return fg;
  const r = fgRgb[0] * clamped + bgRgb[0] * (1 - clamped);
  const g = fgRgb[1] * clamped + bgRgb[1] * (1 - clamped);
  const b = fgRgb[2] * clamped + bgRgb[2] * (1 - clamped);
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function findMatchingDelimiter(source: string, start: number, delimiter: string): number {
  let cursor = start;
  while (cursor < source.length) {
    const idx = source.indexOf(delimiter, cursor);
    if (idx === -1) return -1;
    if (idx > 0 && source[idx - 1] === "\\") {
      cursor = idx + delimiter.length;
      continue;
    }
    return idx;
  }
  return -1;
}

export function parseDenseInlineSpans(input: string, depth = 0): DenseInlineSpan[] {
  if (!input) return [];
  if (depth > 4) return [{ type: "text", text: input }];

  const spans: DenseInlineSpan[] = [];
  let plain = "";
  let index = 0;

  const flushPlain = () => {
    if (plain) {
      spans.push({ type: "text", text: plain });
      plain = "";
    }
  };

  while (index < input.length) {
    const rest = input.slice(index);

    if (rest[0] === "\\" && rest.length > 1 && /[\\`*_{}[\]()#+\-.!~|]/.test(rest[1])) {
      plain += rest[1];
      index += 2;
      continue;
    }

    if (rest[0] === "`") {
      const tickMatch = rest.match(/^(`+)/);
      const ticks = tickMatch ? tickMatch[1] : "`";
      const end = input.indexOf(ticks, index + ticks.length);
      if (end !== -1) {
        const rawCode = input.slice(index + ticks.length, end).trim();
        flushPlain();
        spans.push({
          type: "code",
          text: rawCode,
          isFilePath: isLikelyFilePath(rawCode),
        });
        index = end + ticks.length;
        continue;
      }
    }

    if (rest[0] === "[") {
      const linkMatch = rest.match(/^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
      if (linkMatch) {
        const rawLabel = linkMatch[1].replace(/^`([^`]+)`$/, "$1");
        const href = linkMatch[2];
        flushPlain();
        spans.push({
          type: "link",
          kind: classifyDenseLink(href),
          label: rawLabel,
          href,
        });
        index += linkMatch[0].length;
        continue;
      }
    }

    if (rest.startsWith("https://") || rest.startsWith("http://")) {
      const urlMatch = rest.match(/^https?:\/\/[^\s<>()[\]"'`，。；：！？、]+/);
      if (urlMatch) {
        let url = urlMatch[0];
        while (/[.,;:!?)]$/.test(url)) {
          url = url.slice(0, -1);
        }
        flushPlain();
        spans.push({
          type: "link",
          kind: "external",
          label: url,
          href: url,
        });
        index += url.length;
        continue;
      }
    }

    if (rest.startsWith("**") || rest.startsWith("__")) {
      const delim = rest.slice(0, 2);
      const end = findMatchingDelimiter(input, index + 2, delim);
      if (end !== -1 && end > index + 2) {
        const inner = input.slice(index + 2, end);
        flushPlain();
        spans.push({ type: "strong", children: parseDenseInlineSpans(inner, depth + 1) });
        index = end + 2;
        continue;
      }
    }

    if (rest.startsWith("~~")) {
      const end = findMatchingDelimiter(input, index + 2, "~~");
      if (end !== -1 && end > index + 2) {
        const inner = input.slice(index + 2, end);
        flushPlain();
        spans.push({ type: "strike", children: parseDenseInlineSpans(inner, depth + 1) });
        index = end + 2;
        continue;
      }
    }

    if (rest[0] === "*" && rest[1] !== "*" && rest[1] !== " ") {
      const end = findMatchingDelimiter(input, index + 1, "*");
      if (end !== -1 && end > index + 1 && input[end - 1] !== " ") {
        const inner = input.slice(index + 1, end);
        flushPlain();
        spans.push({ type: "em", children: parseDenseInlineSpans(inner, depth + 1) });
        index = end + 1;
        continue;
      }
    }

    plain += rest[0];
    index += 1;
  }

  flushPlain();
  return spans;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx];
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "\\" && idx + 1 < trimmed.length && trimmed[idx + 1] === "|") {
      current += "|";
      idx += 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): DenseTableAlignment[] | null {
  if (!line.includes("|") && !line.trim().startsWith("-")) return null;
  const cells = splitTableCells(line);
  if (cells.length < 2) return null;
  const alignments: DenseTableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:[-*_]\s*){3,}$/.test(line);
}

function matchListLine(line: string): {
  ordered: boolean;
  indent: number;
  marker: string;
  checked?: boolean;
  content: string;
} | null {
  const unordered = line.match(/^(\s*)[-*+]\s+(.*)$/);
  if (unordered) {
    const indent = Math.min(3, Math.floor(unordered[1].replace(/\t/g, "  ").length / 2));
    const task = unordered[2].match(/^\[([ xX])\]\s+(.*)$/);
    if (task) {
      const checked = task[1].toLowerCase() === "x";
      return {
        ordered: false,
        indent,
        marker: checked ? "☑" : "☐",
        checked,
        content: task[2],
      };
    }
    return {
      ordered: false,
      indent,
      marker: indent === 0 ? "•" : "◦",
      content: unordered[2],
    };
  }
  const ordered = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (ordered) {
    const indent = Math.min(3, Math.floor(ordered[1].replace(/\t/g, "  ").length / 2));
    return {
      ordered: true,
      indent,
      marker: `${ordered[2]}.`,
      content: ordered[3],
    };
  }
  return null;
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (matchListLine(line)) return true;
  if (idx + 1 < lines.length && line.includes("|") && parseTableAlignments(lines[idx + 1])) {
    return true;
  }
  return false;
}

export function parseDenseMarkdownBlocks(input: string, depth = 0): DenseBlock[] {
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  const blocks: DenseBlock[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim()) {
      idx += 1;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const language = fenceMatch[2] ?? "";
      const codeLines: string[] = [];
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      idx += 1;
      while (idx < lines.length && !closeRe.test(lines[idx])) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push({
        type: "code",
        language,
        content: codeLines.join("\n"),
      });
      continue;
    }

    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({
        type: "heading",
        level,
        spans: parseDenseInlineSpans(headingMatch[2]),
      });
      idx += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      blocks.push({ type: "hr" });
      idx += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (idx < lines.length && /^\s*>\s?/.test(lines[idx])) {
        quoteLines.push(lines[idx].replace(/^\s*>\s?/, ""));
        idx += 1;
      }
      const nested =
        depth < 2
          ? parseDenseMarkdownBlocks(quoteLines.join("\n"), depth + 1)
          : [{ type: "paragraph" as const, spans: parseDenseInlineSpans(quoteLines.join(" ").trim()) }];
      blocks.push({
        type: "blockquote",
        blocks: nested.length > 0 ? nested : [{ type: "paragraph", spans: [] }],
      });
      continue;
    }

    if (idx + 1 < lines.length && line.includes("|")) {
      const alignments = parseTableAlignments(lines[idx + 1]);
      if (alignments) {
        const headerCells = splitTableCells(line);
        const colCount = Math.max(headerCells.length, alignments.length);
        const normalizedAlignments: DenseTableAlignment[] = [];
        for (let col = 0; col < colCount; col += 1) {
          normalizedAlignments.push(alignments[col] ?? "left");
        }
        const headers: DenseInlineSpan[][] = [];
        for (let col = 0; col < colCount; col += 1) {
          headers.push(parseDenseInlineSpans(headerCells[col] ?? ""));
        }
        idx += 2;
        const rows: DenseInlineSpan[][][] = [];
        while (idx < lines.length && lines[idx].trim() && lines[idx].includes("|")) {
          const rowCells = splitTableCells(lines[idx]);
          const rowSpans: DenseInlineSpan[][] = [];
          for (let col = 0; col < colCount; col += 1) {
            rowSpans.push(parseDenseInlineSpans(rowCells[col] ?? ""));
          }
          rows.push(rowSpans);
          idx += 1;
        }
        blocks.push({
          type: "table",
          headers,
          alignments: normalizedAlignments,
          rows,
        });
        continue;
      }
    }

    const firstList = matchListLine(line);
    if (firstList) {
      const items: DenseListItem[] = [];
      const ordered = firstList.ordered;
      while (idx < lines.length) {
        const matched = matchListLine(lines[idx]);
        if (!matched) break;
        const itemLines = [matched.content];
        idx += 1;
        while (
          idx < lines.length &&
          lines[idx].trim() &&
          /^\s{2,}/.test(lines[idx]) &&
          !isBlockStarter(lines, idx)
        ) {
          itemLines.push(lines[idx].trim());
          idx += 1;
        }
        items.push({
          marker: matched.marker,
          indent: matched.indent,
          checked: matched.checked,
          spans: parseDenseInlineSpans(itemLines.join(" ")),
        });
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paraLines: string[] = [line.trim()];
    idx += 1;
    while (idx < lines.length && lines[idx].trim() && !isBlockStarter(lines, idx)) {
      paraLines.push(lines[idx].trim());
      idx += 1;
    }
    blocks.push({
      type: "paragraph",
      spans: parseDenseInlineSpans(paraLines.join("\n")),
    });
  }

  return blocks;
}
