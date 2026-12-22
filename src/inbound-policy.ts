import {
  CONVERSATIONAL_SUBTYPES,
  findTargetMention,
  isSupportedMessage,
  type MentionMatch,
  type SlackMessageEvent,
} from "./mentions.js";

export type TriggerSource = "edit_mention";

export interface InboundNormalizationConfig {
  targetUserIds: ReadonlySet<string>;
  targetSubteamIds: ReadonlySet<string>;
  allowEditMentionWake: boolean;
}

export type InboundNormalizationResult =
  | {
      status: "matched";
      event: {
        channel: unknown;
        ts: unknown;
        thread_ts: unknown;
        user: unknown;
        text: string;
        files?: unknown;
      };
      mention: MentionMatch;
      trigger?: TriggerSource;
    }
  | {
      status: "ignored";
      reason?: "relay_progress" | "relay_reply" | "not_addressed";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasTrailingSignedContextBlock(
  raw: Record<string, unknown>,
  pattern: RegExp,
): boolean {
  const blocks = raw.blocks;
  if (!Array.isArray(blocks) || blocks.length < 2 || !blocks.every(isRecord)) {
    return false;
  }
  const last = blocks.at(-1)!;
  if (
    last.type !== "context" ||
    typeof last.block_id !== "string" ||
    !pattern.test(last.block_id)
  ) {
    return false;
  }
  // 确认末尾至少有一组正文 block，避免非预期结构误判。
  return blocks.some((block) => block.type !== "context");
}

/** 识别 Relay 进度卡片，避免自触发。 */
export function isRelayProgressMessage(raw: Record<string, unknown>): boolean {
  return hasTrailingSignedContextBlock(
    raw,
    /^relay-progress-[a-f0-9]{64}$/u,
  );
}

/** 识别由 scripts/slack-reply.py 发出的带签名回复卡片，防止 User Token 回复形成自触发循环。 */
export function isRelayDeliveryMessage(raw: Record<string, unknown>): boolean {
  return hasTrailingSignedContextBlock(
    raw,
    /^relay-delivery-[a-f0-9]{64}$/u,
  );
}

const CODE_FENCE_RE = /```[\s\S]*?```/gu;
const INLINE_CODE_RE = /`[^`\n]+`/gu;
const USER_MENTION_RE = /<@([A-Z0-9]+)(?:\|[^>]+)?>/gu;
const SUBTEAM_MENTION_RE = /<!subteam\^([A-Z0-9]+)(?:\|[^>]+)?>/gu;

function collectMentionTokens(text: string): Set<string> {
  const cleaned = text.replace(CODE_FENCE_RE, "").replace(INLINE_CODE_RE, "");
  const tokens = new Set<string>();
  for (const m of cleaned.matchAll(USER_MENTION_RE)) tokens.add(`u:${m[1]}`);
  for (const m of cleaned.matchAll(SUBTEAM_MENTION_RE)) tokens.add(`s:${m[1]}`);
  return tokens;
}

export function hasExtraBlockMentions(baseText: string, blockText: string): boolean {
  if (!blockText) return false;
  const baseMentions = collectMentionTokens(baseText);
  for (const token of collectMentionTokens(blockText)) {
    if (!baseMentions.has(token)) return true;
  }
  return false;
}

function renderRichTextInline(el: unknown, includeCode: boolean): string {
  if (!isRecord(el)) return "";
  const type = el.type;
  if (type === "text") {
    const style = isRecord(el.style) ? el.style : undefined;
    if (!includeCode && style?.code === true) return "";
    return typeof el.text === "string" ? el.text : "";
  }
  if (type === "user" && typeof el.user_id === "string" && el.user_id) {
    return `<@${el.user_id}>`;
  }
  if (type === "usergroup" && typeof el.usergroup_id === "string" && el.usergroup_id) {
    return `<!subteam^${el.usergroup_id}>`;
  }
  if (type === "channel" && typeof el.channel_id === "string" && el.channel_id) {
    return `<#${el.channel_id}>`;
  }
  if (type === "broadcast" && typeof el.range === "string" && el.range) {
    return `<!${el.range}>`;
  }
  if (type === "link" && typeof el.url === "string" && el.url) {
    return typeof el.text === "string" && el.text && el.text !== el.url
      ? `<${el.url}|${el.text}>`
      : `<${el.url}>`;
  }
  if (type === "message_mention") {
    return typeof el.url === "string" && el.url
      ? el.url
      : typeof el.text === "string"
        ? el.text
        : "";
  }
  if (type === "emoji" && typeof el.name === "string" && el.name) {
    return `:${el.name}:`;
  }
  return "";
}

function renderRichTextNode(node: unknown, includeCode: boolean): string {
  if (!isRecord(node)) return "";
  const type = node.type;
  const elements = Array.isArray(node.elements) ? node.elements : [];
  if (type === "rich_text_preformatted") {
    if (!includeCode) return "";
    const body = elements.map((el) => renderRichTextInline(el, true)).join("");
    return body ? `\`\`\`\n${body}\n\`\`\`` : "";
  }
  if (type === "rich_text_section" || type === "rich_text_quote") {
    const body = elements.map((el) => renderRichTextInline(el, includeCode)).join("");
    return type === "rich_text_quote" && body
      ? body.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n")
      : body;
  }
  if (type === "rich_text_list") {
    const ordered = node.style === "ordered";
    return elements
      .map((child, idx) => {
        const line = renderRichTextNode(child, includeCode);
        if (!line) return "";
        return `${ordered ? `${idx + 1}.` : "-"} ${line}`;
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** 从 Slack 正文块（section/markdown/rich_text）提取文本，跳过 context 页脚避免误触发。 */
export function extractBlocksText(
  raw: Record<string, unknown>,
  options: { includeCode?: boolean } = {},
): string {
  const blocks = raw.blocks;
  if (!Array.isArray(blocks)) return "";
  const includeCode = options.includeCode === true;
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "section") {
      if (isRecord(block.text) && typeof block.text.text === "string" && block.text.text.trim()) {
        parts.push(block.text.text.trim());
      }
      if (Array.isArray(block.fields)) {
        for (const field of block.fields) {
          if (isRecord(field) && typeof field.text === "string" && field.text.trim()) {
            parts.push(field.text.trim());
          }
        }
      }
    } else if (block.type === "markdown" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (block.type === "rich_text" && Array.isArray(block.elements)) {
      const rendered = block.elements
        .map((el) => renderRichTextNode(el, includeCode))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (rendered) parts.push(rendered);
    }
  }
  return parts.join("\n\n").trim();
}

/** 提取 Slack blocks（仅在顶层 text 为空或缺少 mention 时替换）及转发/附件卡片中的补充正文。 */
export function extractSupplementalText(
  raw: Record<string, unknown>,
  baseText: string,
): string {
  const blockText = extractBlocksText(raw, { includeCode: false });
  const effectiveBase =
    blockText && (!baseText.trim() || hasExtraBlockMentions(baseText, blockText))
      ? blockText
      : baseText;
  const extras: string[] = [];
  if (Array.isArray(raw.attachments)) {
    for (const item of raw.attachments) {
      if (!isRecord(item)) continue;
      const pieces: string[] = [];
      if (typeof item.title === "string" && item.title.trim()) {
        pieces.push(item.title.trim());
      }
      const body =
        typeof item.text === "string" && item.text.trim()
          ? item.text.trim()
          : (item.is_share === true || !effectiveBase.trim()) &&
              typeof item.fallback === "string" &&
              item.fallback.trim()
            ? item.fallback.trim()
            : "";
      if (body && !pieces.includes(body)) {
        pieces.push(body);
      }
      const shared = pieces.join("\n").trim();
      if (!shared || effectiveBase.includes(shared)) continue;
      const quoted = shared
        .slice(0, 4096)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      extras.push(quoted);
      if (extras.length >= 3) break;
    }
  }
  return extras.length ? `${effectiveBase}\n${extras.join("\n")}`.trim() : effectiveBase;
}

/** 统一规范化 Slack 入站事件：过滤自发消息、支持普通/app_mention/编辑补 @ 唤醒与附件正文提取。 */
export function normalizeInboundSlackEvent(
  rawEvent: Record<string, unknown>,
  config: InboundNormalizationConfig,
): InboundNormalizationResult {
  if (isRelayProgressMessage(rawEvent)) {
    return { status: "ignored", reason: "relay_progress" };
  }
  if (isRelayDeliveryMessage(rawEvent)) {
    return { status: "ignored", reason: "relay_reply" };
  }

  let effectiveEvent: Record<string, unknown> = rawEvent;
  let trigger: TriggerSource | undefined;

  if (rawEvent.type === "message" && rawEvent.subtype === "message_changed") {
    if (!config.allowEditMentionWake) {
      return { status: "ignored" };
    }
    const updated = rawEvent.message;
    const previous = rawEvent.previous_message;
    if (
      !isRecord(updated) ||
      !isRecord(updated.edited) ||
      typeof rawEvent.channel !== "string" ||
      typeof updated.ts !== "string" ||
      (typeof updated.text !== "string" && !Array.isArray(updated.blocks))
    ) {
      return { status: "ignored" };
    }
    if (isRelayProgressMessage(updated)) {
      return { status: "ignored", reason: "relay_progress" };
    }
    if (isRelayDeliveryMessage(updated)) {
      return { status: "ignored", reason: "relay_reply" };
    }
    const innerSubtype =
      typeof updated.subtype === "string" ? updated.subtype : "";
    if (!CONVERSATIONAL_SUBTYPES.has(innerSubtype)) {
      return { status: "ignored" };
    }
    const prevRawText =
      isRecord(previous) && typeof previous.text === "string"
        ? previous.text
        : "";
    const prevText = isRecord(previous)
      ? extractSupplementalText(previous, prevRawText)
      : prevRawText;
    // 编辑前已包含目标 mention 说明原消息本应已处理，不再因二次编辑重复唤醒。
    if (
      findTargetMention(
        prevText,
        config.targetUserIds,
        config.targetSubteamIds,
      )
    ) {
      return { status: "ignored" };
    }
    effectiveEvent = {
      ...updated,
      type: "message",
      channel: rawEvent.channel,
    };
    trigger = "edit_mention";
  } else if (!isSupportedMessage(rawEvent as SlackMessageEvent)) {
    return { status: "ignored" };
  }

  const text = extractSupplementalText(
    effectiveEvent,
    typeof effectiveEvent.text === "string" ? effectiveEvent.text : "",
  );
  const mention = findTargetMention(
    text,
    config.targetUserIds,
    config.targetSubteamIds,
  );
  if (!mention) {
    return { status: "ignored", reason: "not_addressed" };
  }

  return {
    status: "matched",
    event: {
      channel: effectiveEvent.channel,
      ts: effectiveEvent.ts,
      thread_ts: effectiveEvent.thread_ts ?? effectiveEvent.ts,
      user: effectiveEvent.user,
      text,
      ...(effectiveEvent.files !== undefined
        ? { files: effectiveEvent.files }
        : {}),
    },
    mention,
    ...(trigger ? { trigger } : {}),
  };
}
