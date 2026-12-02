import type {
  InlineCompileOptions,
  RichTextInlineElement,
  RichTextStyle,
} from "./slack-rich-text-types.js";

export interface InlineParseContext {
  allowBroadcast: boolean;
  allowUsergroupMention: boolean;
  warnings: Set<string>;
  suppressedBroadcasts: Set<string>;
  suppressedUsergroups: Set<string>;
}

export interface InlineCompileResult {
  elements: RichTextInlineElement[];
  warnings: string[];
  suppressedBroadcasts: string[];
  suppressedUsergroups: string[];
}

const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const ASCII_WORD_RE = /^[A-Za-z0-9_]$/;
const ASCII_DIGIT_RE = /^[0-9]$/;
const WHITESPACE_RE = /^\s$/;
const ESCAPABLE_RE = /^[\\*_~`[\]<>()|]$/;

// RFC-3986 ASCII URL 字符集，天然在任意中文汉字与全角标点前截断，避免吞尾。
const URL_CHAR_RE = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]$/;
const URL_HOST_START_RE = /^https?:\/\/[A-Za-z0-9.-]/i;
const SAFE_LINK_SCHEME_RE = /^(?:https?:\/\/|mailto:)/i;
const FILE_LINK_SCHEME_RE = /^file:\/\//i;
const LOCAL_ABS_PATH_RE = /^\/(?:Users|home|var|tmp|opt|etc|private|Volumes|workspace|app)\//;
const EMOJI_TOKEN_RE = /^:([a-z0-9][a-z0-9_+-]{0,63}):/;
const USER_MENTION_RE = /^<@([UW][A-Z0-9]+)(?:\|[^<>\n]+)?>/;
const CHANNEL_MENTION_RE = /^<#([CGD][A-Z0-9]+)(?:\|[^<>\n]+)?>/;
const SUBTEAM_MENTION_RE = /^<!subteam\^([A-Z0-9]+)(?:\|([^<>\n]+))?>/;
const BROADCAST_ANGLE_RE = /^<!(here|channel|everyone)(?:\|[^<>\n]+)?>/;
const SLACK_LINK_RE = /^<((?:https?:\/\/|mailto:)[^<>\s|]+)(?:\|([^<>\n]+))?>/i;
const SLACK_FILE_LINK_RE = /^<(file:\/\/[^<>\s|]+)(?:\|([^<>\n]+))?>/i;
const BARE_FILE_URL_RE = /^file:\/\/\/[^\s<>()[\]'"，。；：、！？（）【】「」『』《》]+/i;
const BARE_BROADCAST_RE = /^@(here|channel|everyone)\b/i;

function normalizeStyle(style?: RichTextStyle): RichTextStyle | undefined {
  if (!style) return undefined;
  const out: RichTextStyle = {};
  if (style.bold) out.bold = true;
  if (style.italic) out.italic = true;
  if (style.strike) out.strike = true;
  if (style.code) out.code = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeStyles(
  base?: RichTextStyle,
  extra?: RichTextStyle,
): RichTextStyle | undefined {
  if (!base && !extra) return undefined;
  return normalizeStyle({ ...base, ...extra });
}

function stylesEqual(a?: RichTextStyle, b?: RichTextStyle): boolean {
  return (
    Boolean(a?.bold) === Boolean(b?.bold) &&
    Boolean(a?.italic) === Boolean(b?.italic) &&
    Boolean(a?.strike) === Boolean(b?.strike) &&
    Boolean(a?.code) === Boolean(b?.code)
  );
}

function isAsciiAlnum(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_ALNUM_RE.test(ch);
}

function isAsciiWord(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_WORD_RE.test(ch);
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_DIGIT_RE.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE_RE.test(ch);
}

function extractFileBasename(rawTarget: string): string {
  const withoutScheme = rawTarget.replace(/^file:\/\//i, "");
  const clean = withoutScheme.replace(/\/+$/, "");
  const slashIdx = clean.lastIndexOf("/");
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  if (!base) return "local-file";
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function pushText(
  out: RichTextInlineElement[],
  text: string,
  style?: RichTextStyle,
): void {
  if (!text) return;
  const normalized = normalizeStyle(style);
  const prev = out[out.length - 1];
  if (prev && prev.type === "text" && stylesEqual(prev.style, normalized)) {
    prev.text += text;
    return;
  }
  out.push(
    normalized
      ? { type: "text", text, style: normalized }
      : { type: "text", text },
  );
}

export function mergeAdjacentTextElements(
  elements: RichTextInlineElement[],
): RichTextInlineElement[] {
  const out: RichTextInlineElement[] = [];
  for (const el of elements) {
    if (el.type === "text") {
      pushText(out, el.text, el.style);
    } else {
      out.push(el);
    }
  }
  return out;
}

/** 解析反引号行内代码片段，支持任意长度反引号定界符。 */
function matchCodeSpan(
  input: string,
  start: number,
): { code: string; end: number } | undefined {
  let tickLen = 0;
  while (input[start + tickLen] === "`") tickLen += 1;
  if (tickLen === 0) return undefined;

  let i = start + tickLen;
  while (i < input.length) {
    if (input[i] === "`") {
      let run = 0;
      while (input[i + run] === "`") run += 1;
      if (run === tickLen) {
        let code = input.slice(start + tickLen, i);
        // CommonMark 规则：首尾均为单个空格且不全为空格时去掉首尾各一个空格。
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim().length > 0
        ) {
          code = code.slice(1, -1);
        }
        return { code, end: i + run };
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return undefined;
}

/** 解析 `[label](target)` 或 `![alt](target)`，支持 URL 内平衡括号与可选标题。 */
function matchMarkdownLink(
  input: string,
  start: number,
): { isImage: boolean; label: string; target: string; end: number } | undefined {
  const isImage = input[start] === "!" && input[start + 1] === "[";
  const bracketStart = isImage ? start + 1 : start;
  if (input[bracketStart] !== "[") return undefined;

  let i = bracketStart + 1;
  let bracketDepth = 1;
  while (i < input.length && bracketDepth > 0) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const span = matchCodeSpan(input, i);
      if (span) {
        i = span.end;
        continue;
      }
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    i += 1;
  }
  if (bracketDepth !== 0) return undefined;

  const labelEnd = i - 1;
  if (input[i] !== "(") return undefined;

  const targetStart = i + 1;
  let j = targetStart;
  while (j < input.length && isWhitespace(input[j])) j += 1;

  let target = "";
  if (input[j] === "<") {
    const closeAngle = input.indexOf(">", j + 1);
    if (closeAngle < 0) return undefined;
    target = input.slice(j + 1, closeAngle).trim();
    j = closeAngle + 1;
    while (j < input.length && isWhitespace(input[j])) j += 1;
    if (input[j] === '"' || input[j] === "'") {
      const quote = input[j];
      j += 1;
      while (j < input.length && input[j] !== quote) {
        if (input[j] === "\\" && j + 1 < input.length) j += 2;
        else j += 1;
      }
      if (input[j] !== quote) return undefined;
      j += 1;
      while (j < input.length && isWhitespace(input[j])) j += 1;
    }
    if (input[j] !== ")") return undefined;
    return {
      isImage,
      label: input.slice(bracketStart + 1, labelEnd),
      target,
      end: j + 1,
    };
  }

  let parenDepth = 0;
  const rawStart = j;
  while (j < input.length) {
    const ch = input[j];
    if (ch === "\\" && j + 1 < input.length) {
      j += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      j += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      j += 1;
      continue;
    }
    if (isWhitespace(ch)) break;
    j += 1;
  }
  target = input.slice(rawStart, j).trim();
  while (j < input.length && isWhitespace(input[j])) j += 1;
  // 可选 Markdown 链接标题："title" 或 'title'
  if (input[j] === '"' || input[j] === "'") {
    const quote = input[j];
    j += 1;
    while (j < input.length && input[j] !== quote) {
      if (input[j] === "\\" && j + 1 < input.length) j += 2;
      else j += 1;
    }
    if (input[j] !== quote) return undefined;
    j += 1;
    while (j < input.length && isWhitespace(input[j])) j += 1;
  }
  if (input[j] !== ")" || !target) return undefined;

  return {
    isImage,
    label: input.slice(bracketStart + 1, labelEnd),
    target,
    end: j + 1,
  };
}

/** 扫描裸 http(s) URL，严格在中文字符与全角标点前截断，并保留平衡 ASCII 括号。 */
function matchBareUrl(
  input: string,
  start: number,
): { url: string; end: number } | undefined {
  if (!URL_HOST_START_RE.test(input.slice(start))) return undefined;

  let end = start;
  while (end < input.length && URL_CHAR_RE.test(input[end]!)) {
    // 遇到 Markdown 强调定界符（** 或 ~~）立即停止，避免吞入紧贴 URL 的样式标记。
    if (
      (input[end] === "*" && input[end + 1] === "*") ||
      (input[end] === "~" && input[end + 1] === "~")
    ) {
      break;
    }
    end += 1;
  }

  let url = input.slice(start, end);
  // 逐步剥离尾部句末标点、强调星号与不配对的闭合括号，避免吞入外层标点。
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (
      last === "." ||
      last === "," ||
      last === ";" ||
      last === ":" ||
      last === "!" ||
      last === "?" ||
      last === "'" ||
      last === '"' ||
      last === "*" ||
      last === "~"
    ) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]" || last === "}") {
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (const ch of url) {
        if (ch === open) opens += 1;
        else if (ch === last) closes += 1;
      }
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }

  if (!URL_HOST_START_RE.test(url)) return undefined;
  return { url, end: start + url.length };
}

/** 查找与指定强调定界符配对的闭合位置，跳过代码、转义、链接与 Slack 原生尖括号令牌。 */
function findClosingDelimiter(
  input: string,
  start: number,
  delimiter: string,
  requireAsciiBoundary: boolean,
): number {
  const len = delimiter.length;
  let i = start;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const span = matchCodeSpan(input, i);
      if (span) {
        i = span.end;
        continue;
      }
    }
    if (ch === "<") {
      const closeAngle = input.indexOf(">", i + 1);
      if (closeAngle > i && !input.slice(i, closeAngle).includes("\n")) {
        i = closeAngle + 1;
        continue;
      }
    }
    if (ch === "[" || (ch === "!" && input[i + 1] === "[")) {
      const link = matchMarkdownLink(input, i);
      if (link) {
        i = link.end;
        continue;
      }
    }

    if (input.startsWith(delimiter, i)) {
      const prev = input[i - 1];
      const next = input[i + len];
      const hasContent = i > start;
      const notPrecededBySpace = !isWhitespace(prev);
      const boundaryOk = !requireAsciiBoundary || !isAsciiWord(next);

      // `**粗体含 *斜体***`：遇到 3 个连续 `*` 且内层存在未闭合单 `*` 时，把第一个 `*` 留给内层斜体。
      if (delimiter === "**" && input[i + 2] === "*" && hasContent) {
        const innerSlice = input.slice(start, i);
        let singleStars = 0;
        for (let k = 0; k < innerSlice.length; k += 1) {
          if (innerSlice[k] === "\\" && k + 1 < innerSlice.length) {
            k += 1;
            continue;
          }
          if (innerSlice[k] === "`") {
            const code = matchCodeSpan(innerSlice, k);
            if (code) {
              k = code.end - 1;
              continue;
            }
          }
          if (innerSlice[k] === "*") singleStars += 1;
        }
        if (singleStars % 2 === 1 && !isWhitespace(input[i])) {
          return i + 1;
        }
      }

      // 单星号闭合不能吃掉双星号的开头（保留给内层 **...**）。
      if (delimiter === "*" && input[i + 1] === "*") {
        const innerEnd = findClosingDelimiter(input, i + 2, "**", false);
        if (innerEnd >= 0) {
          i = innerEnd + 2;
          continue;
        }
      }
      if (delimiter === "_" && input[i + 1] === "_") {
        const innerEnd = findClosingDelimiter(input, i + 2, "__", true);
        if (innerEnd >= 0) {
          i = innerEnd + 2;
          continue;
        }
      }

      if (hasContent && notPrecededBySpace && boundaryOk) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

interface DelimiterSpec {
  marker: string;
  style: RichTextStyle;
  alreadyActive: (outer?: RichTextStyle) => boolean;
  requireAsciiBoundary: boolean;
  skipDigitDigit: boolean;
}

const DELIMITERS: readonly DelimiterSpec[] = [
  {
    marker: "***",
    style: { bold: true, italic: true },
    alreadyActive: (s) => Boolean(s?.bold && s?.italic),
    requireAsciiBoundary: false,
    skipDigitDigit: false,
  },
  {
    marker: "**",
    style: { bold: true },
    alreadyActive: (s) => Boolean(s?.bold),
    requireAsciiBoundary: false,
    skipDigitDigit: false,
  },
  {
    marker: "~~",
    style: { strike: true },
    alreadyActive: (s) => Boolean(s?.strike),
    requireAsciiBoundary: false,
    skipDigitDigit: false,
  },
  {
    marker: "__",
    style: { bold: true },
    alreadyActive: (s) => Boolean(s?.bold),
    requireAsciiBoundary: true,
    skipDigitDigit: false,
  },
  {
    marker: "*",
    style: { italic: true },
    alreadyActive: (s) => Boolean(s?.italic),
    requireAsciiBoundary: false,
    skipDigitDigit: true,
  },
  {
    marker: "_",
    style: { italic: true },
    alreadyActive: (s) => Boolean(s?.italic),
    requireAsciiBoundary: true,
    skipDigitDigit: false,
  },
];

/** 将 Markdown 链接标签解包为可读文本与附带样式（如 `[**PR #1**](url)` 或 ``[`a.ts`](url)``）。 */
function extractLinkLabelAndStyle(
  rawLabel: string,
  outerStyle: RichTextStyle | undefined,
  ctx: InlineParseContext,
): { text: string; style?: RichTextStyle } {
  const trimmed = rawLabel.trim();
  if (!trimmed) return { text: "", style: normalizeStyle(outerStyle) };

  const parsed = parseInlineElements(trimmed, outerStyle, ctx);
  if (parsed.length === 1 && parsed[0]!.type === "text") {
    return {
      text: parsed[0]!.text,
      style: normalizeStyle(parsed[0]!.style),
    };
  }

  // 混合标签收敛为纯可读文本，同时在全部元素共享同一内联样式时保留样式。
  let plain = "";
  let sharedStyle: RichTextStyle | undefined = parsed[0]?.type === "text" ? parsed[0].style : undefined;
  let allSameStyle = parsed.length > 0 && parsed[0]!.type === "text";

  for (const el of parsed) {
    if (el.type === "text") {
      plain += el.text;
      if (!stylesEqual(el.style, sharedStyle)) allSameStyle = false;
    } else if (el.type === "link") {
      plain += el.text ?? el.url;
      allSameStyle = false;
    } else if (el.type === "emoji") {
      plain += `:${el.name}:`;
      allSameStyle = false;
    } else if (el.type === "user") {
      plain += `<@${el.user_id}>`;
      allSameStyle = false;
    } else if (el.type === "channel") {
      plain += `<#${el.channel_id}>`;
      allSameStyle = false;
    } else if (el.type === "usergroup") {
      plain += `<!subteam^${el.usergroup_id}>`;
      allSameStyle = false;
    } else if (el.type === "broadcast") {
      plain += `@${el.range}`;
      allSameStyle = false;
    }
  }

  return {
    text: plain.trim(),
    style: normalizeStyle(allSameStyle ? sharedStyle : outerStyle),
  };
}

export function parseInlineElements(
  input: string,
  outerStyle: RichTextStyle | undefined,
  ctx: InlineParseContext,
): RichTextInlineElement[] {
  const out: RichTextInlineElement[] = [];
  const style = normalizeStyle(outerStyle);
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    // 1. 反斜杠转义
    if (ch === "\\" && i + 1 < input.length && ESCAPABLE_RE.test(input[i + 1]!)) {
      pushText(out, input[i + 1]!, style);
      i += 2;
      continue;
    }

    // 2. 行内代码（最高优先级保护，内部不做任何格式、链接、mention 转换）
    if (ch === "`") {
      const span = matchCodeSpan(input, i);
      if (span) {
        if (span.code.length > 0) {
          pushText(out, span.code, mergeStyles(style, { code: true }));
        }
        i = span.end;
        continue;
      }
    }

    // 3. Slack 原生尖括号令牌（mention / channel / subteam / broadcast / mrkdwn link）
    if (ch === "<") {
      const slice = input.slice(i);

      const userMatch = USER_MENTION_RE.exec(slice);
      if (userMatch) {
        out.push(
          style
            ? { type: "user", user_id: userMatch[1]!, style }
            : { type: "user", user_id: userMatch[1]! },
        );
        i += userMatch[0].length;
        continue;
      }

      const channelMatch = CHANNEL_MENTION_RE.exec(slice);
      if (channelMatch) {
        out.push(
          style
            ? { type: "channel", channel_id: channelMatch[1]!, style }
            : { type: "channel", channel_id: channelMatch[1]! },
        );
        i += channelMatch[0].length;
        continue;
      }

      const subteamMatch = SUBTEAM_MENTION_RE.exec(slice);
      if (subteamMatch) {
        const groupId = subteamMatch[1]!;
        const label = subteamMatch[2];
        if (ctx.allowUsergroupMention) {
          out.push(
            style
              ? { type: "usergroup", usergroup_id: groupId, style }
              : { type: "usergroup", usergroup_id: groupId },
          );
        } else {
          ctx.suppressedUsergroups.add(groupId);
          ctx.warnings.add(`usergroup_suppressed:${groupId}`);
          pushText(out, label ? label : `@subteam(${groupId})`, style);
        }
        i += subteamMatch[0].length;
        continue;
      }

      const broadcastAngle = BROADCAST_ANGLE_RE.exec(slice);
      if (broadcastAngle) {
        const range = broadcastAngle[1]! as "here" | "channel" | "everyone";
        if (ctx.allowBroadcast) {
          out.push(
            style
              ? { type: "broadcast", range, style }
              : { type: "broadcast", range },
          );
        } else {
          ctx.suppressedBroadcasts.add(range);
          ctx.warnings.add(`broadcast_suppressed:${range}`);
          pushText(out, `@${range}`, style);
        }
        i += broadcastAngle[0].length;
        continue;
      }

      const slackLink = SLACK_LINK_RE.exec(slice);
      if (slackLink) {
        const url = slackLink[1]!;
        const label = slackLink[2];
        out.push({
          type: "link",
          url,
          ...(label && label !== url ? { text: label } : {}),
          ...(style ? { style } : {}),
        });
        i += slackLink[0].length;
        continue;
      }

      const slackFileLink = SLACK_FILE_LINK_RE.exec(slice);
      if (slackFileLink) {
        ctx.warnings.add("file_link_stripped");
        const label = slackFileLink[2] || extractFileBasename(slackFileLink[1]!);
        pushText(out, label, style);
        i += slackFileLink[0].length;
        continue;
      }
    }

    // 4. 标准 Markdown 链接 / 图片（含 file:// 与本地路径清洗）
    if (ch === "[" || (ch === "!" && input[i + 1] === "[")) {
      const link = matchMarkdownLink(input, i);
      if (link) {
        if (SAFE_LINK_SCHEME_RE.test(link.target)) {
          const { text, style: linkStyle } = extractLinkLabelAndStyle(
            link.label,
            style,
            ctx,
          );
          out.push({
            type: "link",
            url: link.target,
            ...(text && text !== link.target ? { text } : {}),
            ...(linkStyle ? { style: linkStyle } : {}),
          });
        } else if (
          FILE_LINK_SCHEME_RE.test(link.target) ||
          LOCAL_ABS_PATH_RE.test(link.target)
        ) {
          ctx.warnings.add("file_link_stripped");
          const fallbackLabel =
            link.label.trim() || extractFileBasename(link.target);
          const rendered = parseInlineElements(fallbackLabel, style, ctx);
          for (const el of rendered) {
            if (el.type === "text") pushText(out, el.text, el.style);
            else out.push(el);
          }
        } else {
          ctx.warnings.add("non_http_link_downgraded");
          const fallbackLabel = link.label.trim() || link.target;
          const rendered = parseInlineElements(fallbackLabel, style, ctx);
          for (const el of rendered) {
            if (el.type === "text") pushText(out, el.text, el.style);
            else out.push(el);
          }
        }
        i = link.end;
        continue;
      }
    }

    // 5. CJK 感知强调定界符（** / * / ~~ / *** / __ / _）
    if (ch === "*" || ch === "~" || ch === "_") {
      let matched = false;
      for (const spec of DELIMITERS) {
        if (!input.startsWith(spec.marker, i)) continue;
        if (spec.alreadyActive(style)) continue;

        const prev = input[i - 1];
        const next = input[i + spec.marker.length];
        if (!next || isWhitespace(next)) continue;
        if (spec.requireAsciiBoundary && isAsciiWord(prev)) continue;
        // 避免将 `2*3*4` 这类算式误判为斜体。
        if (spec.skipDigitDigit && isAsciiDigit(prev) && isAsciiDigit(next)) continue;

        const closeIdx = findClosingDelimiter(
          input,
          i + spec.marker.length,
          spec.marker,
          spec.requireAsciiBoundary,
        );
        if (closeIdx < 0) continue;

        const innerText = input.slice(i + spec.marker.length, closeIdx);
        const innerElements = parseInlineElements(
          innerText,
          mergeStyles(style, spec.style),
          ctx,
        );
        for (const el of innerElements) {
          if (el.type === "text") pushText(out, el.text, el.style);
          else out.push(el);
        }
        i = closeIdx + spec.marker.length;
        matched = true;
        break;
      }
      if (matched) continue;
    }

    // 6. 裸 file:// 路径清洗
    if ((ch === "f" || ch === "F") && FILE_LINK_SCHEME_RE.test(input.slice(i))) {
      const fileMatch = BARE_FILE_URL_RE.exec(input.slice(i));
      if (fileMatch) {
        ctx.warnings.add("file_link_stripped");
        pushText(out, extractFileBasename(fileMatch[0]), style);
        i += fileMatch[0].length;
        continue;
      }
    }

    // 7. CJK 感知裸 http(s) URL（绝不吞尾中文标点/汉字，也不需要硬插空格）
    if ((ch === "h" || ch === "H") && (input.slice(i, i + 7).toLowerCase() === "http://" || input.slice(i, i + 8).toLowerCase() === "https://")) {
      const bare = matchBareUrl(input, i);
      if (bare) {
        out.push({
          type: "link",
          url: bare.url,
          ...(style ? { style } : {}),
        });
        i = bare.end;
        continue;
      }
    }

    // 8. 裸广播通知门禁（@here / @channel / @everyone）
    if (ch === "@") {
      const prev = input[i - 1];
      if (!isAsciiAlnum(prev) && prev !== "." && prev !== "_" && prev !== "-") {
        const broadcastMatch = BARE_BROADCAST_RE.exec(input.slice(i));
        if (broadcastMatch) {
          const next = input[i + broadcastMatch[0].length];
          if (!isAsciiAlnum(next) && next !== "_" && next !== "-" && next !== ".") {
            const range = broadcastMatch[1]!.toLowerCase() as
              | "here"
              | "channel"
              | "everyone";
            if (ctx.allowBroadcast) {
              out.push(
                style
                  ? { type: "broadcast", range, style }
                  : { type: "broadcast", range },
              );
            } else {
              ctx.suppressedBroadcasts.add(range);
              ctx.warnings.add(`broadcast_suppressed:${range}`);
              pushText(out, broadcastMatch[0], style);
            }
            i += broadcastMatch[0].length;
            continue;
          }
        }
      }
    }

    // 9. Slack Emoji shortcode（:name:，不附带 style 以防 Slack invalid_blocks）
    if (ch === ":") {
      const prev = input[i - 1];
      if (!isAsciiAlnum(prev)) {
        const emojiMatch = EMOJI_TOKEN_RE.exec(input.slice(i));
        if (emojiMatch) {
          const next = input[i + emojiMatch[0].length];
          if (!isAsciiAlnum(next)) {
            out.push({ type: "emoji", name: emojiMatch[1]! });
            i += emojiMatch[0].length;
            continue;
          }
        }
      }
    }

    // 10. 普通字符
    pushText(out, ch, style);
    i += 1;
  }

  return mergeAdjacentTextElements(out);
}

export function compileInlineToRichText(
  input: string,
  options: InlineCompileOptions = {},
  initialStyle?: RichTextStyle,
): InlineCompileResult {
  const ctx: InlineParseContext = {
    allowBroadcast: Boolean(options.allowBroadcast),
    allowUsergroupMention: Boolean(options.allowUsergroupMention),
    warnings: new Set(),
    suppressedBroadcasts: new Set(),
    suppressedUsergroups: new Set(),
  };
  const elements = parseInlineElements(input, initialStyle, ctx);
  return {
    elements,
    warnings: [...ctx.warnings],
    suppressedBroadcasts: [...ctx.suppressedBroadcasts],
    suppressedUsergroups: [...ctx.suppressedUsergroups],
  };
}
