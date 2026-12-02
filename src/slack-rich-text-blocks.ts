import {
  mergeAdjacentTextElements,
  parseInlineElements,
  type InlineParseContext,
} from "./slack-rich-text-inline.js";
import type {
  CompileOptions,
  CompiledMessageChunk,
  CompileResult,
  ContextBlock,
  PlainTextFallbackChunk,
  RichTextBlock,
  RichTextInlineElement,
  RichTextListElement,
  RichTextPreformattedElement,
  RichTextQuoteElement,
  RichTextSectionElement,
  RichTextSubElement,
  SlackBlock,
  TableBlock,
  TableCell,
  TableColumnSetting,
} from "./slack-rich-text-types.js";

export const DEFAULT_MAX_BLOCKS_PER_MESSAGE = 50;
export const DEFAULT_MAX_CHARS_PER_MESSAGE = 10_500;
export const DEFAULT_MAX_CHARS_PER_BLOCK = 3_000;
export const DEFAULT_MAX_FALLBACK_CHARS = 3_900;

const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLS = 20;
const MAX_TABLE_CHARS = 10_000;
const MAX_LIST_INDENT = 8;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 20_000;
const SLACK_HARD_MAX_BLOCKS = 50;
const SLACK_HARD_MAX_TOTAL_CHARS = 12_000;

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const DIVIDER_RE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const HEADING_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const BLOCKQUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d{1,9})([.)])\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;
const SAFE_LINK_SCHEME_RE = /^(?:https?:\/\/|mailto:)/i;

type TableAlign = "left" | "center" | "right";

interface ListItemAst {
  style: "bullet" | "ordered";
  indent: number;
  startNumber?: number;
  lines: string[];
}

type AstBlock =
  | { type: "fenced_code"; code: string }
  | { type: "divider" }
  | { type: "heading"; level: number; text: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "list"; items: ListItemAst[] }
  | { type: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { type: "paragraph"; lines: string[] };

type EmittedItem =
  | { kind: "section"; section: RichTextSectionElement; isHeading: boolean }
  | { kind: "list"; list: RichTextListElement }
  | { kind: "quote"; quote: RichTextQuoteElement }
  | { kind: "preformatted"; pre: RichTextPreformattedElement }
  | { kind: "divider" }
  | {
      kind: "table";
      headers: string[];
      alignments: TableAlign[];
      rows: string[][];
    };

function measureIndentSpaces(rawIndent: string): number {
  let width = 0;
  for (const ch of rawIndent) {
    width += ch === "\t" ? 2 : 1;
  }
  return width;
}

/** 按 GFM 规则切分表格行，尊重反斜杠转义 `\|` 与行内反引号中的 `|`。 */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let i = 0;
  let inTicks = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (trimmed[i + run] === "`") run += 1;
      if (inTicks === 0) inTicks = run;
      else if (inTicks === run) inTicks = 0;
      current += trimmed.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === "|" && inTicks === 0) {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string): TableAlign[] | undefined {
  if (!line.includes("|")) return undefined;
  const cells = splitTableRow(line);
  if (cells.length === 0) return undefined;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_SEP_CELL_RE.test(cell)) return undefined;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerLine = lines[index]!;
  const sepLine = lines[index + 1]!;
  if (!headerLine.includes("|")) return false;
  const aligns = parseTableDelimiter(sepLine);
  if (!aligns) return false;
  const headers = splitTableRow(headerLine);
  return headers.length > 0 && headers.length === aligns.length;
}

function isBlockBoundary(lines: string[], index: number): boolean {
  const line = lines[index]!;
  if (line.trim() === "") return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  if (DIVIDER_RE.test(line)) return true;
  if (UNORDERED_LIST_RE.test(line) || ORDERED_LIST_RE.test(line)) return true;
  return false;
}

function parseListMatch(line: string):
  | { style: "bullet" | "ordered"; spaces: number; startNumber?: number; content: string }
  | undefined {
  const unordered = UNORDERED_LIST_RE.exec(line);
  if (unordered) {
    return {
      style: "bullet",
      spaces: measureIndentSpaces(unordered[1]!),
      content: unordered[3]!,
    };
  }
  const ordered = ORDERED_LIST_RE.exec(line);
  if (ordered) {
    return {
      style: "ordered",
      spaces: measureIndentSpaces(ordered[1]!),
      startNumber: Number.parseInt(ordered[2]!, 10),
      content: ordered[4]!,
    };
  }
  return undefined;
}

function parseMarkdownBlocks(raw: string, warnings: Set<string>): AstBlock[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const blocks: AstBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. 代码围栏（未闭合时在 EOF 兜底闭合，保证不因模型漏尾围栏丢弃整条回复）
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const fenceChar = marker[0]!;
      const fenceLen = marker.length;
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        const trimmed = cur.trimStart();
        const leadingSpaces = cur.length - trimmed.length;
        if (leadingSpaces <= 3 && trimmed.startsWith(fenceChar.repeat(fenceLen))) {
          let run = 0;
          while (trimmed[run] === fenceChar) run += 1;
          if (trimmed.slice(run).trim() === "") {
            closed = true;
            i += 1;
            break;
          }
        }
        codeLines.push(cur);
        i += 1;
      }
      if (!closed) {
        warnings.add("unclosed_code_fence_closed");
      }
      const code = codeLines.join("\n");
      if (code.length > 0) {
        blocks.push({ type: "fenced_code", code });
      }
      continue;
    }

    // 2. GFM 表格（需早于 divider 检查，避免 `---` 分隔行干扰）
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!);
      const alignments = parseTableDelimiter(lines[i + 1]!)!;
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (
          cur.trim() === "" ||
          !cur.includes("|") ||
          FENCE_OPEN_RE.test(cur) ||
          HEADING_RE.test(cur) ||
          BLOCKQUOTE_RE.test(cur) ||
          DIVIDER_RE.test(cur) ||
          UNORDERED_LIST_RE.test(cur) ||
          ORDERED_LIST_RE.test(cur)
        ) {
          break;
        }
        rows.push(splitTableRow(cur));
        i += 1;
      }
      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // 3. 分割线
    if (DIVIDER_RE.test(line)) {
      blocks.push({ type: "divider" });
      i += 1;
      continue;
    }

    // 4. 标题
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const text = (headingMatch[2] ?? "").trim();
      if (text.length > 0) {
        blocks.push({
          type: "heading",
          level: headingMatch[1]!.length,
          text,
        });
      }
      i += 1;
      continue;
    }

    // 5. 引用块
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = BLOCKQUOTE_RE.exec(lines[i]!);
        if (!m) break;
        quoteLines.push(m[1]!);
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // 6. 列表（支持嵌套缩进、松散空行不断编号、任务复选框与续行）
    const firstList = parseListMatch(line);
    if (firstList) {
      const items: ListItemAst[] = [];
      const indentStack: number[] = [];

      const resolveIndent = (spaces: number): number => {
        if (indentStack.length === 0) {
          indentStack.push(spaces);
          return 0;
        }
        while (indentStack.length > 1 && spaces < indentStack[indentStack.length - 1]!) {
          indentStack.pop();
        }
        const top = indentStack[indentStack.length - 1]!;
        if (spaces > top) {
          indentStack.push(spaces);
        } else if (spaces < top) {
          indentStack[indentStack.length - 1] = spaces;
        }
        return Math.min(indentStack.length - 1, MAX_LIST_INDENT);
      };

      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim() === "") {
          // 松散列表：空行后若紧跟下一个列表项则不中断列表，防止有序列表编号重置为 1。
          let peek = i + 1;
          while (peek < lines.length && lines[peek]!.trim() === "") peek += 1;
          if (peek < lines.length && parseListMatch(lines[peek]!)) {
            i = peek;
            continue;
          }
          break;
        }

        const matched = parseListMatch(cur);
        if (matched) {
          const indent = resolveIndent(matched.spaces);
          let content = matched.content;
          if (matched.style === "bullet") {
            const task = TASK_PREFIX_RE.exec(content);
            if (task) {
              const checked = task[1]!.toLowerCase() === "x";
              content = `${checked ? "☑" : "☐"} ${task[2]!}`;
            }
          }
          items.push({
            style: matched.style,
            indent,
            ...(matched.startNumber !== undefined ? { startNumber: matched.startNumber } : {}),
            lines: [content],
          });
          i += 1;
          continue;
        }

        // 列表项续行：必须有前导缩进，且不是新块起点。
        if (
          items.length > 0 &&
          /^\s+\S/.test(cur) &&
          !FENCE_OPEN_RE.test(cur) &&
          !HEADING_RE.test(cur) &&
          !BLOCKQUOTE_RE.test(cur) &&
          !DIVIDER_RE.test(cur) &&
          !isTableStart(lines, i)
        ) {
          items[items.length - 1]!.lines.push(cur.trim());
          i += 1;
          continue;
        }

        break;
      }

      if (items.length > 0) {
        blocks.push({ type: "list", items });
      }
      continue;
    }

    // 7. 普通段落
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "paragraph", lines: paraLines });
  }

  return blocks;
}

function inlineElementCharLength(el: RichTextInlineElement): number {
  switch (el.type) {
    case "text":
      return el.text.length;
    case "link":
      return (el.text ?? el.url).length;
    case "emoji":
      return el.name.length + 2;
    case "user":
      return el.user_id.length + 3;
    case "channel":
      return el.channel_id.length + 3;
    case "usergroup":
      return el.usergroup_id.length + 12;
    case "broadcast":
      return el.range.length + 1;
  }
}

function inlineElementsCharLength(elements: readonly RichTextInlineElement[]): number {
  let total = 0;
  for (const el of elements) total += inlineElementCharLength(el);
  return total;
}

function subElementCharLength(sub: RichTextSubElement): number {
  switch (sub.type) {
    case "rich_text_section":
    case "rich_text_quote":
      return inlineElementsCharLength(sub.elements);
    case "rich_text_preformatted":
      return sub.elements[0].text.length;
    case "rich_text_list":
      return sub.elements.reduce(
        (sum, sec) => sum + inlineElementsCharLength(sec.elements),
        0,
      );
  }
}

function blockCharLength(block: SlackBlock): number {
  switch (block.type) {
    case "divider":
      return 0;
    case "rich_text":
      return block.elements.reduce((sum, sub) => sum + subElementCharLength(sub), 0);
    case "table": {
      let total = 0;
      for (const row of block.rows) {
        for (const cell of row) {
          if (cell.type === "raw_text") total += cell.text.length;
          else total += inlineElementsCharLength(cell.elements[0].elements);
        }
      }
      return total;
    }
    case "context":
      return block.elements.reduce((sum, el) => sum + el.text.length, 0);
  }
}

/** 按换行与字符边界切分超长代码字符串，避免单个 preformatted 块超过 Slack 限制。 */
function splitLongText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf("\n", maxChars);
    if (cut <= Math.floor(maxChars * 0.25)) {
      cut = maxChars;
    }
    const piece = remaining.slice(0, cut);
    if (piece.length > 0) chunks.push(piece);
    remaining = remaining.slice(cut);
    if (remaining.startsWith("\n")) remaining = remaining.slice(1);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/** 将超长 inline 元素数组按元素与文本边界切分为多个非空段。 */
function splitInlineElements(
  elements: RichTextInlineElement[],
  maxChars: number,
): RichTextInlineElement[][] {
  if (inlineElementsCharLength(elements) <= maxChars) {
    return elements.length > 0 ? [elements] : [];
  }
  const chunks: RichTextInlineElement[][] = [];
  let current: RichTextInlineElement[] = [];
  let currentLen = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(mergeAdjacentTextElements(current));
      current = [];
      currentLen = 0;
    }
  };

  for (const el of elements) {
    const len = inlineElementCharLength(el);
    if (el.type === "text" && len > maxChars) {
      flush();
      const parts = splitLongText(el.text, maxChars);
      for (const part of parts) {
        chunks.push([
          el.style
            ? { type: "text", text: part, style: el.style }
            : { type: "text", text: part },
        ]);
      }
      continue;
    }
    if (currentLen > 0 && currentLen + len > maxChars) {
      flush();
    }
    current.push(el);
    currentLen += len;
  }
  flush();
  return chunks;
}

function compileLinesInline(
  lines: string[],
  ctx: InlineParseContext,
  initialStyle?: { bold?: true },
): RichTextInlineElement[] {
  const out: RichTextInlineElement[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (idx > 0) {
      out.push({ type: "text", text: "\n" });
    }
    const line = lines[idx]!;
    if (line.length > 0) {
      const parsed = parseInlineElements(line, initialStyle, ctx);
      out.push(...parsed);
    }
  }
  return mergeAdjacentTextElements(out);
}

function compileQuoteLines(
  rawLines: string[],
  ctx: InlineParseContext,
): RichTextInlineElement[] {
  // 去掉首尾空引用行
  let start = 0;
  let end = rawLines.length;
  while (start < end && rawLines[start]!.trim() === "") start += 1;
  while (end > start && rawLines[end - 1]!.trim() === "") end -= 1;
  const lines = rawLines.slice(start, end);
  if (lines.length === 0) return [];

  const normalizedLines = lines.map((line) => {
    // rich_text_quote 不支持嵌套列表子块，将引用内列表项转为可读行内圆点。
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) return `• ${ul[1]!}`;
    return line;
  });

  return compileLinesInline(normalizedLines, ctx);
}

function compileListAst(
  items: ListItemAst[],
  ctx: InlineParseContext,
  maxCharsPerBlock: number,
): RichTextListElement[] {
  const lists: RichTextListElement[] = [];
  // 按缩进层级追踪有序列表已累计项数，确保子列表结束后父级序号通过 offset 续接。
  const orderedCountByIndent = new Map<number, number>();

  for (const item of items) {
    // 回到更浅缩进层级时，清除更深层级的有序列表计数。
    for (const key of [...orderedCountByIndent.keys()]) {
      if (key > item.indent) orderedCountByIndent.delete(key);
    }

    const sectionElements = compileLinesInline(item.lines, ctx);
    if (sectionElements.length === 0) continue;

    const sectionChunks = splitInlineElements(sectionElements, maxCharsPerBlock);
    const sections: RichTextSectionElement[] = sectionChunks.map((els) => ({
      type: "rich_text_section",
      elements: els,
    }));

    const prev = lists[lists.length - 1];
    const canAppendToPrev =
      prev !== undefined &&
      prev.style === item.style &&
      (prev.indent ?? 0) === item.indent &&
      subElementCharLength(prev) +
        sections.reduce((s, sec) => s + inlineElementsCharLength(sec.elements), 0) <=
        maxCharsPerBlock;

    if (canAppendToPrev) {
      prev.elements.push(...sections);
    } else {
      const listEl: RichTextListElement = {
        type: "rich_text_list",
        style: item.style,
        ...(item.indent > 0 ? { indent: item.indent } : {}),
        elements: sections,
      };
      if (item.style === "ordered") {
        const seen = orderedCountByIndent.get(item.indent);
        if (seen !== undefined && seen > 0) {
          listEl.offset = seen;
        } else if (item.startNumber !== undefined && item.startNumber > 1) {
          listEl.offset = item.startNumber - 1;
          orderedCountByIndent.set(item.indent, item.startNumber - 1);
        }
      }
      lists.push(listEl);
    }

    if (item.style === "ordered") {
      orderedCountByIndent.set(
        item.indent,
        (orderedCountByIndent.get(item.indent) ?? 0) + sections.length,
      );
    } else {
      orderedCountByIndent.delete(item.indent);
    }
  }

  return lists;
}

function buildNativeTableBlock(
  headers: string[],
  alignments: TableAlign[],
  bodyRows: string[][],
  ctx: InlineParseContext,
  maxTableChars: number,
): { table?: TableBlock; oversized: boolean } {
  const colCount = headers.length;
  const totalRowCount = 1 + bodyRows.length;
  if (
    colCount < 1 ||
    colCount > MAX_TABLE_COLS ||
    totalRowCount > MAX_TABLE_ROWS
  ) {
    return { oversized: true };
  }

  const compileCell = (rawText: string, isHeader: boolean): TableCell => {
    const trimmed = rawText.trim();
    if (!trimmed) return { type: "raw_text", text: " " };
    const elements = parseInlineElements(
      trimmed,
      isHeader ? { bold: true } : undefined,
      ctx,
    );
    if (elements.length === 0) return { type: "raw_text", text: " " };
    if (
      !isHeader &&
      elements.length === 1 &&
      elements[0]!.type === "text" &&
      !elements[0]!.style
    ) {
      return { type: "raw_text", text: elements[0]!.text };
    }
    return {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements }],
    };
  };

  const rows: TableCell[][] = [];
  rows.push(headers.map((h) => compileCell(h, true)));
  for (const rawRow of bodyRows) {
    const normalizedRow: TableCell[] = [];
    for (let col = 0; col < colCount; col += 1) {
      normalizedRow.push(compileCell(rawRow[col] ?? "", false));
    }
    rows.push(normalizedRow);
  }

  const columnSettings: TableColumnSetting[] = alignments.map((align) => ({
    align,
    is_wrapped: true,
  }));

  const table: TableBlock = {
    type: "table",
    rows,
    column_settings: columnSettings,
  };

  if (blockCharLength(table) > Math.min(MAX_TABLE_CHARS, maxTableChars)) {
    return { oversized: true };
  }

  return { table, oversized: false };
}

/** 将超限或同消息第 2+ 张表格降级为结构化 bullet 列表，保留全部链接与内联样式。 */
function buildDegradedTableLists(
  headers: string[],
  bodyRows: string[][],
  ctx: InlineParseContext,
  maxCharsPerBlock: number,
): RichTextListElement[] {
  const rowsToRender = bodyRows.length > 0 ? bodyRows : [headers];
  const lists: RichTextListElement[] = [];
  let currentSections: RichTextSectionElement[] = [];
  let currentChars = 0;

  const flush = () => {
    if (currentSections.length > 0) {
      lists.push({
        type: "rich_text_list",
        style: "bullet",
        elements: currentSections,
      });
      currentSections = [];
      currentChars = 0;
    }
  };

  for (const row of rowsToRender) {
    const elements: RichTextInlineElement[] = [];
    if (bodyRows.length === 0) {
      for (let col = 0; col < headers.length; col += 1) {
        if (col > 0) elements.push({ type: "text", text: " · " });
        const parsed = parseInlineElements(headers[col]!, { bold: true }, ctx);
        elements.push(...parsed);
      }
    } else {
      let written = 0;
      for (let col = 0; col < headers.length; col += 1) {
        const val = (row[col] ?? "").trim();
        if (!val) continue;
        if (written > 0) elements.push({ type: "text", text: " · " });
        const header = headers[col]!.trim();
        if (header) {
          elements.push(...parseInlineElements(header, { bold: true }, ctx));
          elements.push({ type: "text", text: "：" });
        }
        elements.push(...parseInlineElements(val, undefined, ctx));
        written += 1;
      }
    }

    const merged = mergeAdjacentTextElements(elements);
    if (merged.length === 0) continue;

    for (const part of splitInlineElements(merged, maxCharsPerBlock)) {
      const partLen = inlineElementsCharLength(part);
      if (currentChars > 0 && currentChars + partLen > maxCharsPerBlock) {
        flush();
      }
      currentSections.push({ type: "rich_text_section", elements: part });
      currentChars += partLen;
    }
  }

  flush();
  return lists;
}

function neutralizeBroadcastsInFallback(
  text: string,
  allowBroadcast: boolean,
  allowUsergroupMention: boolean,
): string {
  let out = text;
  if (!allowBroadcast) {
    out = out.replace(/<!(here|channel|everyone)(?:\|[^<>]+)?>/gi, "@\u200B$1");
    out = out.replace(
      /(^|[^A-Za-z0-9._-])@(here|channel|everyone)(?![A-Za-z0-9._-])/gi,
      "$1@\u200B$2",
    );
  }
  if (!allowUsergroupMention) {
    out = out.replace(
      /<!subteam\^([A-Z0-9]+)(?:\|([^<>]+))?>/g,
      (_m, id: string, label?: string) => (label ? label.replace(/^@/, "@\u200B") : `subteam:${id}`),
    );
  }
  return out;
}

function renderInlineFallback(
  elements: readonly RichTextInlineElement[],
  allowBroadcast: boolean,
  allowUsergroupMention: boolean,
): string {
  let out = "";
  for (const el of elements) {
    switch (el.type) {
      case "text":
        if (el.style?.code) {
          out += `\`${el.text}\``;
        } else {
          out += neutralizeBroadcastsInFallback(
            el.text,
            allowBroadcast,
            allowUsergroupMention,
          );
        }
        break;
      case "link":
        out += el.text && el.text !== el.url ? `${el.text} (${el.url})` : el.url;
        break;
      case "emoji":
        out += `:${el.name}:`;
        break;
      case "user":
        out += `<@${el.user_id}>`;
        break;
      case "channel":
        out += `<#${el.channel_id}>`;
        break;
      case "usergroup":
        out += allowUsergroupMention
          ? `<!subteam^${el.usergroup_id}>`
          : `subteam:${el.usergroup_id}`;
        break;
      case "broadcast":
        out += allowBroadcast ? `<!${el.range}>` : `@\u200B${el.range}`;
        break;
    }
  }
  return out;
}

function renderBlockFallback(
  block: SlackBlock,
  allowBroadcast: boolean,
  allowUsergroupMention: boolean,
): string {
  switch (block.type) {
    case "divider":
      return "---";
    case "context":
      return block.elements.map((e) => e.text).join(" · ");
    case "table": {
      const lines: string[] = [];
      for (const row of block.rows) {
        const vals = row.map((cell) =>
          cell.type === "raw_text"
            ? cell.text.trim()
            : renderInlineFallback(
                cell.elements[0].elements,
                allowBroadcast,
                allowUsergroupMention,
              ).trim(),
        );
        lines.push(vals.join(" | "));
      }
      return lines.join("\n");
    }
    case "rich_text": {
      const parts: string[] = [];
      for (const sub of block.elements) {
        switch (sub.type) {
          case "rich_text_section":
            parts.push(
              renderInlineFallback(
                sub.elements,
                allowBroadcast,
                allowUsergroupMention,
              ),
            );
            break;
          case "rich_text_quote": {
            const text = renderInlineFallback(
              sub.elements,
              allowBroadcast,
              allowUsergroupMention,
            );
            parts.push(
              text
                .split("\n")
                .map((l) => `> ${l}`)
                .join("\n"),
            );
            break;
          }
          case "rich_text_preformatted":
            parts.push(`\`\`\`\n${sub.elements[0].text}\n\`\`\``);
            break;
          case "rich_text_list": {
            const pad = "  ".repeat(sub.indent ?? 0);
            const startOffset = sub.offset ?? 0;
            const listLines = sub.elements.map((sec, idx) => {
              const prefix =
                sub.style === "ordered" ? `${startOffset + idx + 1}. ` : "- ";
              return (
                pad +
                prefix +
                renderInlineFallback(
                  sec.elements,
                  allowBroadcast,
                  allowUsergroupMention,
                )
              );
            });
            parts.push(listLines.join("\n"));
            break;
          }
        }
      }
      return parts.join("\n\n");
    }
  }
}

function buildFallbackText(
  blocks: readonly SlackBlock[],
  footerFallbackLines: readonly string[],
  maxFallbackChars: number,
  allowBroadcast: boolean,
  allowUsergroupMention: boolean,
): string {
  // 排除已附带的 context footer blocks，避免与 footerFallbackLines 重复。
  const bodyBlocks = blocks.filter((b) => b.type !== "context");
  const body = bodyBlocks
    .map((b) => renderBlockFallback(b, allowBroadcast, allowUsergroupMention))
    .filter((s) => s.length > 0)
    .join("\n\n");

  const footer = footerFallbackLines.filter((l) => l.trim().length > 0).join("\n");
  const contextOnly =
    !body && !footer
      ? blocks
          .map((b) => renderBlockFallback(b, allowBroadcast, allowUsergroupMention))
          .filter((s) => s.length > 0)
          .join("\n")
      : "";
  const combined =
    body && footer
      ? `${body}\n\n${footer}`
      : body || footer || contextOnly || "（空消息）";

  if (combined.length <= maxFallbackChars) return combined;
  if (footer && footer.length + 20 < maxFallbackChars) {
    const budget = maxFallbackChars - footer.length - 4;
    return `${combined.slice(0, Math.max(1, budget)).trimEnd()}…\n\n${footer}`;
  }
  return `${combined.slice(0, Math.max(1, maxFallbackChars - 1)).trimEnd()}…`;
}

export function compileMarkdownToSlack(
  rawMarkdown: string,
  options: CompileOptions = {},
): CompileResult {
  const maxBlocksPerMessage = Math.min(
    Math.max(1, options.maxBlocksPerMessage ?? DEFAULT_MAX_BLOCKS_PER_MESSAGE),
    SLACK_HARD_MAX_BLOCKS,
  );
  const maxCharsPerMessage = Math.min(
    Math.max(500, options.maxCharsPerMessage ?? DEFAULT_MAX_CHARS_PER_MESSAGE),
    SLACK_HARD_MAX_TOTAL_CHARS,
  );
  const maxCharsPerBlock = Math.max(
    200,
    Math.min(
      options.maxCharsPerBlock ?? DEFAULT_MAX_CHARS_PER_BLOCK,
      maxCharsPerMessage,
    ),
  );
  const maxFallbackChars = Math.max(
    200,
    options.maxFallbackChars ?? DEFAULT_MAX_FALLBACK_CHARS,
  );

  const allowBroadcast = Boolean(options.allowBroadcast);
  const allowUsergroupMention = Boolean(options.allowUsergroupMention);
  const footerBlocks = options.footerBlocks ?? [];
  const footerFallbackLines = options.footerFallbackLines ?? [];

  const ctx: InlineParseContext = {
    allowBroadcast,
    allowUsergroupMention,
    warnings: new Set(),
    suppressedBroadcasts: new Set(),
    suppressedUsergroups: new Set(),
  };

  const trimmedInput = rawMarkdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!trimmedInput) {
    throw new Error("empty_markdown_body");
  }

  const astBlocks = parseMarkdownBlocks(trimmedInput, ctx.warnings);
  const emitted: EmittedItem[] = [];

  for (const ast of astBlocks) {
    switch (ast.type) {
      case "divider":
        emitted.push({ kind: "divider" });
        break;
      case "fenced_code": {
        const pieces = splitLongText(ast.code, maxCharsPerBlock);
        for (const piece of pieces) {
          emitted.push({
            kind: "preformatted",
            pre: {
              type: "rich_text_preformatted",
              elements: [{ type: "text", text: piece }],
            },
          });
        }
        break;
      }
      case "heading": {
        const elements = parseInlineElements(ast.text, { bold: true }, ctx);
        for (const part of splitInlineElements(elements, maxCharsPerBlock)) {
          emitted.push({
            kind: "section",
            section: { type: "rich_text_section", elements: part },
            isHeading: true,
          });
        }
        break;
      }
      case "paragraph": {
        const elements = compileLinesInline(ast.lines, ctx);
        for (const part of splitInlineElements(elements, maxCharsPerBlock)) {
          emitted.push({
            kind: "section",
            section: { type: "rich_text_section", elements: part },
            isHeading: false,
          });
        }
        break;
      }
      case "blockquote": {
        const elements = compileQuoteLines(ast.lines, ctx);
        for (const part of splitInlineElements(elements, maxCharsPerBlock)) {
          emitted.push({
            kind: "quote",
            quote: { type: "rich_text_quote", elements: part },
          });
        }
        break;
      }
      case "list": {
        const lists = compileListAst(ast.items, ctx, maxCharsPerBlock);
        for (const list of lists) {
          emitted.push({ kind: "list", list });
        }
        break;
      }
      case "table":
        emitted.push({
          kind: "table",
          headers: ast.headers,
          alignments: ast.alignments,
          rows: ast.rows,
        });
        break;
    }
  }

  // 将 EmittedItem 按 Slack 每条消息限制（最多 50 blocks、<=10.5k chars、最多 1 个原生 table）流式打包成 chunks。
  interface DraftChunk {
    blocks: SlackBlock[];
    charCount: number;
    tableCount: number;
    lastSubWasHeading: boolean;
  }

  const draftChunks: DraftChunk[] = [];
  let current: DraftChunk = {
    blocks: [],
    charCount: 0,
    tableCount: 0,
    lastSubWasHeading: false,
  };

  const commitChunk = () => {
    if (current.blocks.length > 0) {
      draftChunks.push(current);
      current = {
        blocks: [],
        charCount: 0,
        tableCount: 0,
        lastSubWasHeading: false,
      };
    }
  };

  const pushTopLevelBlock = (block: SlackBlock) => {
    const len = blockCharLength(block);
    const isTable = block.type === "table";
    if (
      current.blocks.length > 0 &&
      (current.blocks.length + 1 > maxBlocksPerMessage ||
        current.charCount + len > maxCharsPerMessage ||
        (isTable && current.tableCount >= 1))
    ) {
      commitChunk();
    }
    current.blocks.push(block);
    current.charCount += len;
    if (isTable) current.tableCount += 1;
    current.lastSubWasHeading = false;
  };

  const pushRichTextSub = (sub: RichTextSubElement, isHeading: boolean) => {
    const subLen = subElementCharLength(sub);
    const lastBlock = current.blocks[current.blocks.length - 1];

    // 尝试合入当前尾部 rich_text block，减少 block 数量并保持原生段落间距。
    if (lastBlock && lastBlock.type === "rich_text") {
      const lastBlockLen = blockCharLength(lastBlock);
      const lastSub = lastBlock.elements[lastBlock.elements.length - 1];

      if (
        sub.type === "rich_text_section" &&
        lastSub &&
        lastSub.type === "rich_text_section"
      ) {
        const sep = current.lastSubWasHeading && !isHeading ? "\n" : "\n\n";
        const delta = sep.length + subLen;
        if (
          lastBlockLen + delta <= maxCharsPerBlock &&
          current.charCount + delta <= maxCharsPerMessage
        ) {
          lastSub.elements = mergeAdjacentTextElements([
            ...lastSub.elements,
            { type: "text", text: sep },
            ...sub.elements,
          ]);
          current.charCount += delta;
          current.lastSubWasHeading = isHeading;
          return;
        }
      } else if (
        lastBlockLen + subLen <= maxCharsPerBlock &&
        current.charCount + subLen <= maxCharsPerMessage
      ) {
        lastBlock.elements.push(sub);
        current.charCount += subLen;
        current.lastSubWasHeading = isHeading;
        return;
      }
    }

    // 否则新起一个 rich_text block
    const newBlock: RichTextBlock = { type: "rich_text", elements: [sub] };
    pushTopLevelBlock(newBlock);
    current.lastSubWasHeading = isHeading;
  };

  let tablesInMessage = 0;
  for (const item of emitted) {
    switch (item.kind) {
      case "divider":
        pushTopLevelBlock({ type: "divider" });
        break;
      case "section":
        pushRichTextSub(item.section, item.isHeading);
        break;
      case "list":
        pushRichTextSub(item.list, false);
        break;
      case "quote":
        pushRichTextSub(item.quote, false);
        break;
      case "preformatted":
        pushRichTextSub(item.pre, false);
        break;
      case "table": {
        // 仅同消息第一张合规格表格编译为原生 table block；第 2+ 张或超限表格自动降级为结构化列表。
        if (tablesInMessage >= 1) {
          ctx.warnings.add("extra_table_degraded");
          const degraded = buildDegradedTableLists(
            item.headers,
            item.rows,
            ctx,
            maxCharsPerBlock,
          );
          for (const list of degraded) pushRichTextSub(list, false);
          break;
        }
        const built = buildNativeTableBlock(
          item.headers,
          item.alignments,
          item.rows,
          ctx,
          maxCharsPerMessage,
        );
        if (built.oversized || !built.table) {
          ctx.warnings.add("oversized_table_degraded");
          const degraded = buildDegradedTableLists(
            item.headers,
            item.rows,
            ctx,
            maxCharsPerBlock,
          );
          for (const list of degraded) pushRichTextSub(list, false);
          break;
        }
        pushTopLevelBlock(built.table);
        tablesInMessage += 1;
        break;
      }
    }
  }

  commitChunk();

  if (draftChunks.length === 0) {
    // 极端兜底：例如仅含空代码围栏或空引号时，保留原文纯文本段避免空数组。
    const fallbackEl = parseInlineElements(trimmedInput, undefined, ctx);
    draftChunks.push({
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements:
                fallbackEl.length > 0
                  ? fallbackEl
                  : [{ type: "text", text: trimmedInput.slice(0, maxCharsPerBlock) }],
            },
          ],
        },
      ],
      charCount: trimmedInput.length,
      tableCount: 0,
      lastSubWasHeading: false,
    });
  }

  // 将 Footer context blocks 挂载到最后一个 chunk（超出预算时单起一个尾块承载）。
  if (footerBlocks.length > 0) {
    const footerChars = footerBlocks.reduce((s, b) => s + blockCharLength(b), 0);
    const last = draftChunks[draftChunks.length - 1]!;
    if (
      last.blocks.length + footerBlocks.length <= maxBlocksPerMessage &&
      last.charCount + footerChars <= maxCharsPerMessage
    ) {
      last.blocks.push(...footerBlocks);
      last.charCount += footerChars;
    } else {
      draftChunks.push({
        blocks: [...footerBlocks],
        charCount: footerChars,
        tableCount: 0,
        lastSubWasHeading: false,
      });
    }
  }

  if (draftChunks.length > 1) {
    ctx.warnings.add("message_chunked");
  }

  const chunks: CompiledMessageChunk[] = draftChunks.map((draft, idx) => {
    const isLast = idx === draftChunks.length - 1;
    return {
      blocks: draft.blocks,
      fallbackText: buildFallbackText(
        draft.blocks,
        isLast ? footerFallbackLines : [],
        maxFallbackChars,
        allowBroadcast,
        allowUsergroupMention,
      ),
      stats: {
        blockCount: draft.blocks.length,
        charCount: draft.charCount,
        tableCount: draft.tableCount,
      },
    };
  });

  return {
    chunks,
    warnings: [...ctx.warnings],
    suppressedBroadcasts: [...ctx.suppressedBroadcasts],
    suppressedUsergroups: [...ctx.suppressedUsergroups],
  };
}

/** 识别 Slack chat.postMessage 返回的 blocks 拒绝类错误码，供投递层自动降级。 */
export function isSlackBlocksRejectedError(errorCode: unknown): boolean {
  if (typeof errorCode !== "string") return false;
  return (
    errorCode === "invalid_blocks" ||
    errorCode === "invalid_blocks_format" ||
    errorCode === "msg_blocks_too_long" ||
    errorCode === "blocks_too_long"
  );
}

/** 生成 invalid_blocks 自动降级纯文本分块（带广播中和、file:// 清洗与 Footer 文本）。 */
export function buildPlainTextFallbackChunks(
  rawMarkdown: string,
  options: CompileOptions = {},
): PlainTextFallbackChunk[] {
  const maxFallbackChars = Math.max(
    200,
    options.maxFallbackChars ?? DEFAULT_MAX_FALLBACK_CHARS,
  );
  const compiled = compileMarkdownToSlack(rawMarkdown, {
    ...options,
    footerBlocks: [],
    footerFallbackLines: [],
  });

  const combinedBody = compiled.chunks
    .map((c) => c.fallbackText)
    .filter((t) => t.length > 0)
    .join("\n\n");

  const footer = (options.footerFallbackLines ?? [])
    .filter((l) => l.trim().length > 0)
    .join("\n");
  const fullText =
    combinedBody && footer
      ? `${combinedBody}\n\n${footer}`
      : combinedBody || footer || "（空消息）";

  return splitLongText(fullText, maxFallbackChars).map((text) => ({ text }));
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

/** 本地校验 Slack Block Kit 结构不变量，用于在单测与发送前拦截必败 payload。 */
export function validateSlackBlocks(blocks: readonly SlackBlock[]): ValidationResult {
  const errors: string[] = [];

  if (!Array.isArray(blocks) || blocks.length === 0) {
    errors.push("blocks must be a non-empty array");
    return { valid: false, errors };
  }
  if (blocks.length > SLACK_HARD_MAX_BLOCKS) {
    errors.push(`blocks length ${blocks.length} exceeds ${SLACK_HARD_MAX_BLOCKS}`);
  }

  let tableCount = 0;
  let totalChars = 0;

  const checkStyle = (style: unknown, path: string) => {
    if (style === undefined) return;
    if (!style || typeof style !== "object" || Array.isArray(style)) {
      errors.push(`${path}.style must be an object`);
      return;
    }
    const keys = Object.keys(style);
    if (keys.length === 0) {
      errors.push(`${path}.style must not be empty`);
    }
    for (const k of keys) {
      if (!["bold", "italic", "strike", "code"].includes(k)) {
        errors.push(`${path}.style has unsupported key ${k}`);
      }
      if ((style as Record<string, unknown>)[k] !== true) {
        errors.push(`${path}.style.${k} must be true`);
      }
    }
  };

  const checkInlineElements = (
    elements: readonly RichTextInlineElement[],
    path: string,
  ) => {
    if (!Array.isArray(elements) || elements.length === 0) {
      errors.push(`${path} must be a non-empty array`);
      return;
    }
    elements.forEach((el, idx) => {
      const p = `${path}[${idx}]`;
      switch (el.type) {
        case "text":
          if (typeof el.text !== "string" || el.text.length === 0) {
            errors.push(`${p}.text must be a non-empty string`);
          }
          checkStyle(el.style, p);
          break;
        case "link":
          if (typeof el.url !== "string" || !SAFE_LINK_SCHEME_RE.test(el.url)) {
            errors.push(`${p}.url must use http(s) or mailto scheme`);
          }
          if (el.text !== undefined && (typeof el.text !== "string" || el.text.length === 0)) {
            errors.push(`${p}.text when present must be non-empty`);
          }
          checkStyle(el.style, p);
          break;
        case "emoji":
          if (typeof el.name !== "string" || el.name.length === 0) {
            errors.push(`${p}.name must be non-empty`);
          }
          if ("style" in el) {
            errors.push(`${p} emoji must not carry style`);
          }
          break;
        case "user":
          if (typeof el.user_id !== "string" || !/^[UW][A-Z0-9]+$/.test(el.user_id)) {
            errors.push(`${p}.user_id is invalid`);
          }
          checkStyle(el.style, p);
          break;
        case "channel":
          if (typeof el.channel_id !== "string" || !/^[CGD][A-Z0-9]+$/.test(el.channel_id)) {
            errors.push(`${p}.channel_id is invalid`);
          }
          checkStyle(el.style, p);
          break;
        case "usergroup":
          if (typeof el.usergroup_id !== "string" || !/^[A-Z0-9]+$/.test(el.usergroup_id)) {
            errors.push(`${p}.usergroup_id is invalid`);
          }
          checkStyle(el.style, p);
          break;
        case "broadcast":
          if (!["here", "channel", "everyone"].includes(el.range)) {
            errors.push(`${p}.range is invalid`);
          }
          checkStyle(el.style, p);
          break;
      }
    });
  };

  blocks.forEach((block, bi) => {
    const bp = `blocks[${bi}]`;
    totalChars += blockCharLength(block);
    switch (block.type) {
      case "divider":
        break;
      case "context":
        if (!Array.isArray(block.elements) || block.elements.length === 0 || block.elements.length > 10) {
          errors.push(`${bp}.elements must have 1..10 items`);
        } else {
          for (let ei = 0; ei < block.elements.length; ei += 1) {
            const el = block.elements[ei]!;
            if (typeof el.text !== "string" || el.text.length === 0) {
              errors.push(`${bp}.elements[${ei}].text must be non-empty`);
            }
          }
        }
        break;
      case "table": {
        tableCount += 1;
        if (!Array.isArray(block.rows) || block.rows.length === 0 || block.rows.length > MAX_TABLE_ROWS) {
          errors.push(`${bp}.rows must have 1..${MAX_TABLE_ROWS} rows`);
          break;
        }
        const cols = block.rows[0]!.length;
        if (cols < 1 || cols > MAX_TABLE_COLS) {
          errors.push(`${bp}.rows[0] must have 1..${MAX_TABLE_COLS} cells`);
        }
        if (blockCharLength(block) > MAX_TABLE_CHARS) {
          errors.push(`${bp} exceeds ${MAX_TABLE_CHARS} chars`);
        }
        for (let ri = 0; ri < block.rows.length; ri += 1) {
          const row = block.rows[ri]!;
          if (row.length !== cols) {
            errors.push(`${bp}.rows[${ri}] column count mismatch`);
          }
          for (let ci = 0; ci < row.length; ci += 1) {
            const cell = row[ci]!;
            const cp = `${bp}.rows[${ri}][${ci}]`;
            if (cell.type === "raw_text") {
              if (typeof cell.text !== "string" || cell.text.length === 0) {
                errors.push(`${cp}.text must be non-empty`);
              }
            } else if (cell.type === "rich_text") {
              if (!Array.isArray(cell.elements) || cell.elements.length !== 1 || cell.elements[0]!.type !== "rich_text_section") {
                errors.push(`${cp}.elements must contain one rich_text_section`);
              } else {
                checkInlineElements(cell.elements[0]!.elements, `${cp}.elements[0].elements`);
              }
            }
          }
        }
        break;
      }
      case "rich_text":
        if (!Array.isArray(block.elements) || block.elements.length === 0) {
          errors.push(`${bp}.elements must be non-empty`);
          break;
        }
        for (let si = 0; si < block.elements.length; si += 1) {
          const sub = block.elements[si]!;
          const sp = `${bp}.elements[${si}]`;
          switch (sub.type) {
            case "rich_text_section":
            case "rich_text_quote":
              checkInlineElements(sub.elements, `${sp}.elements`);
              break;
            case "rich_text_preformatted":
              if (
                !Array.isArray(sub.elements) ||
                sub.elements.length !== 1 ||
                sub.elements[0]!.type !== "text" ||
                sub.elements[0]!.text.length === 0
              ) {
                errors.push(`${sp}.elements must contain one non-empty text element`);
              }
              if (sub.elements[0]?.style !== undefined) {
                errors.push(`${sp}.elements[0] must not have style`);
              }
              break;
            case "rich_text_list":
              if (sub.style !== "bullet" && sub.style !== "ordered") {
                errors.push(`${sp}.style must be bullet or ordered`);
              }
              if (sub.indent !== undefined && (sub.indent < 0 || sub.indent > MAX_LIST_INDENT)) {
                errors.push(`${sp}.indent out of range`);
              }
              if (!Array.isArray(sub.elements) || sub.elements.length === 0) {
                errors.push(`${sp}.elements must be non-empty`);
              } else {
                for (let itemIdx = 0; itemIdx < sub.elements.length; itemIdx += 1) {
                  const sec = sub.elements[itemIdx]!;
                  checkInlineElements(sec.elements, `${sp}.elements[${itemIdx}].elements`);
                }
              }
              break;
          }
        }
        break;
    }
  });

  if (tableCount > 1) {
    errors.push(`at most 1 table block allowed per message, got ${tableCount}`);
  }
  if (totalChars > SLACK_HARD_MAX_TOTAL_CHARS) {
    errors.push(`total block chars ${totalChars} exceeds ${SLACK_HARD_MAX_TOTAL_CHARS}`);
  }

  // 检查 JSON 深度与节点总数上限（对齐 Slack 64 层 / 20,000 节点门禁）
  const stack: Array<{ value: unknown; depth: number }> = [{ value: blocks, depth: 1 }];
  let nodeCount = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    nodeCount += 1;
    if (item.depth > MAX_JSON_DEPTH) {
      errors.push(`JSON nesting exceeds ${MAX_JSON_DEPTH}`);
      break;
    }
    if (nodeCount > MAX_JSON_NODES) {
      errors.push(`JSON node count exceeds ${MAX_JSON_NODES}`);
      break;
    }
    if (Array.isArray(item.value)) {
      for (const child of item.value) {
        stack.push({ value: child, depth: item.depth + 1 });
      }
    } else if (item.value && typeof item.value === "object") {
      for (const child of Object.values(item.value)) {
        if (child !== undefined) {
          stack.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
