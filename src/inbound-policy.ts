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

/** 自有机器回复标记单一真源，供出站去重与入站防回声共用。 */
export const OWN_REPLY_MARKERS = [
  ":xiaowin-beam_1:",
  ":xiaowin-fly_1:",
  ":xiaowin-bug_1:",
  ":xiaowin-red_1:",
  ":agent_mdi_robot_outline_muted:",
  "win's bot",
  ":agent_multica_muted:",
] as const;

const XIAOWIN_DELIVERY_BLOCK_ID_RE = /^xiaowin-delivery-[A-Za-z0-9_-]+$/u;
const OWN_DELIVERY_METADATA_EVENT_TYPE_RE =
  /^(?:xiaowin|relay)_(?:machine_)?(?:delivery|reply|progress)$/u;
// 匹配 Relay / 小 win 标准统计脚标（含纯文本降级与 mrkdwn 形式），避免误伤普通对话。
const OWN_DURATION_FOOTER_RE =
  /(?:耗时|:agent_time:)\s*(?:\d+(?:\.\d+)?\s*(?:小时|分钟|分|秒|ms|h|m|s)\s*)+·\s*小\s*win(?=\s*(?:·|:|$|\r?\n))/iu;
// 匹配无耗时纯文本降级脚标行（行首 "小 win · ..." 且同行含任务编号与链接）。
const OWN_ISSUE_FOOTER_LINE_RE =
  /(?:^|\r?\n)\s*小\s*win\s*·[^\r\n]*\b[A-Z][A-Z0-9]+-\d+\s+https?:\/\//u;

export interface OwnMachineReplyCandidate {
  text?: unknown;
  blocks?: unknown;
  metadata?: unknown;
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

/** 识别 xiaowin-gateway 代发回执的签名 context 块，防止经转发入口回流。 */
export function isXiaowinDeliveryMessage(raw: Record<string, unknown>): boolean {
  const blocks = raw.blocks;
  if (!Array.isArray(blocks)) return false;
  return blocks.some(
    (block) =>
      isRecord(block) &&
      block.type === "context" &&
      typeof block.block_id === "string" &&
      XIAOWIN_DELIVERY_BLOCK_ID_RE.test(block.block_id),
  );
}

/** 识别 Slack message metadata 中的自有机器投递标记。 */
export function isOwnMachineDeliveryMetadata(
  raw: Record<string, unknown>,
): "relay_progress" | "relay_reply" | undefined {
  if (!isRecord(raw.metadata) || typeof raw.metadata.event_type !== "string") {
    return undefined;
  }
  const eventType = raw.metadata.event_type.trim();
  if (!OWN_DELIVERY_METADATA_EVENT_TYPE_RE.test(eventType)) {
    return undefined;
  }
  return eventType.endsWith("_progress") ? "relay_progress" : "relay_reply";
}

const CODE_FENCE_RE = /```[\s\S]*?```/gu;
const INLINE_CODE_RE = /`[^`\n]+`/gu;

function stripCodeSpans(text: string): string {
  return text.replace(CODE_FENCE_RE, " ").replace(INLINE_CODE_RE, " ");
}

/** 在剥离代码块后的正文上检查自有机器回复标记或 Relay / 小 win 标准脚标。 */
export function hasOwnMachineReplyText(text: string): boolean {
  if (!text) return false;
  const visible = stripCodeSpans(text);
  if (OWN_REPLY_MARKERS.some((marker) => visible.includes(marker))) {
    return true;
  }
  return OWN_DURATION_FOOTER_RE.test(visible) || OWN_ISSUE_FOOTER_LINE_RE.test(visible);
}

function hasOwnContextFooterBlock(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "context" || !Array.isArray(block.elements)) {
      continue;
    }
    for (const el of block.elements) {
      if (isRecord(el) && typeof el.text === "string" && hasOwnMachineReplyText(el.text)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 统一防回声检测（供 /api/slack/forward 等内部转发入口使用）：
 * 按 blocks 签名块/页脚块 -> metadata 自有投递事件 -> 去代码块纯文本标记与脚标逐层拦截。
 */
export function detectOwnMachineReply(
  candidate: OwnMachineReplyCandidate,
): "relay_progress" | "relay_reply" | undefined {
  const raw: Record<string, unknown> = {
    ...(candidate.blocks !== undefined ? { blocks: candidate.blocks } : {}),
    ...(candidate.metadata !== undefined ? { metadata: candidate.metadata } : {}),
  };
  if (isRelayProgressMessage(raw)) return "relay_progress";
  if (isRelayDeliveryMessage(raw) || isXiaowinDeliveryMessage(raw)) {
    return "relay_reply";
  }
  const metadataReason = isOwnMachineDeliveryMetadata(raw);
  if (metadataReason) return metadataReason;
  if (hasOwnContextFooterBlock(candidate.blocks)) return "relay_reply";
  if (typeof candidate.text === "string" && hasOwnMachineReplyText(candidate.text)) {
    return "relay_reply";
  }
  return undefined;
}

function findTargetMentionInBlocks(
  raw: Record<string, unknown>,
  targetUserIds: ReadonlySet<string>,
  targetSubteamIds: ReadonlySet<string>,
): MentionMatch | undefined {
  const blocks = raw.blocks;
  if (!Array.isArray(blocks)) return undefined;

  const checkText = (text: unknown): MentionMatch | undefined =>
    typeof text === "string"
      ? findTargetMention(stripCodeSpans(text), targetUserIds, targetSubteamIds)
      : undefined;

  const walkRich = (nodes: unknown): MentionMatch | undefined => {
    if (!Array.isArray(nodes)) return undefined;
    for (const node of nodes) {
      if (!isRecord(node)) continue;
      if (node.type === "rich_text_preformatted") continue;
      if (node.type === "user" && typeof node.user_id === "string") {
        if (targetUserIds.has(node.user_id)) return { type: "user", id: node.user_id };
      } else if (node.type === "usergroup" && typeof node.usergroup_id === "string") {
        if (targetSubteamIds.has(node.usergroup_id)) return { type: "subteam", id: node.usergroup_id };
      } else if (node.type === "text") {
        const style = isRecord(node.style) ? node.style : undefined;
        if (style?.code === true) continue;
        const match = checkText(node.text);
        if (match) return match;
      } else if (Array.isArray(node.elements)) {
        const match = walkRich(node.elements);
        if (match) return match;
      }
    }
    return undefined;
  };

  for (const block of blocks) {
    if (!isRecord(block)) continue;
    // 跳过 context 页脚，避免签名/元数据误触发。
    if (block.type === "section") {
      const fromMain = isRecord(block.text) ? checkText(block.text.text) : undefined;
      if (fromMain) return fromMain;
      if (Array.isArray(block.fields)) {
        for (const field of block.fields) {
          const fromField = isRecord(field) ? checkText(field.text) : undefined;
          if (fromField) return fromField;
        }
      }
    } else if (block.type === "markdown") {
      const match = checkText(block.text);
      if (match) return match;
    } else if (block.type === "rich_text") {
      const match = walkRich(block.elements);
      if (match) return match;
    }
  }
  return undefined;
}

export interface ExtractedBlocksText {
  text: string;
  incomplete: boolean;
}

function renderRichTextInline(el: unknown): { text: string; incomplete: boolean } {
  if (!isRecord(el)) return { text: "", incomplete: false };
  const type = el.type;
  if (type === "text") {
    const raw = typeof el.text === "string" ? el.text : "";
    const style = isRecord(el.style) ? el.style : undefined;
    return {
      text: raw && style?.code === true ? `\`${raw}\`` : raw,
      incomplete: false,
    };
  }
  if (type === "user" && typeof el.user_id === "string" && el.user_id) {
    return { text: `<@${el.user_id}>`, incomplete: false };
  }
  if (type === "usergroup" && typeof el.usergroup_id === "string" && el.usergroup_id) {
    return { text: `<!subteam^${el.usergroup_id}>`, incomplete: false };
  }
  if (type === "channel" && typeof el.channel_id === "string" && el.channel_id) {
    return { text: `<#${el.channel_id}>`, incomplete: false };
  }
  if (type === "broadcast" && typeof el.range === "string" && el.range) {
    return { text: `<!${el.range}>`, incomplete: false };
  }
  if (type === "link" && typeof el.url === "string" && el.url) {
    return {
      text:
        typeof el.text === "string" && el.text && el.text !== el.url
          ? `<${el.url}|${el.text}>`
          : `<${el.url}>`,
      incomplete: false,
    };
  }
  if (type === "message_mention") {
    return {
      text:
        typeof el.url === "string" && el.url
          ? el.url
          : typeof el.text === "string"
            ? el.text
            : "",
      incomplete: false,
    };
  }
  if (type === "emoji" && typeof el.name === "string" && el.name) {
    return { text: `:${el.name}:`, incomplete: false };
  }
  if (type === "color") {
    return { text: typeof el.value === "string" ? el.value : "", incomplete: false };
  }
  if (type === "date") {
    return {
      text:
        typeof el.fallback === "string"
          ? el.fallback
          : typeof el.text === "string"
            ? el.text
            : "",
      incomplete: false,
    };
  }
  return { text: "", incomplete: true };
}

function renderRichTextNode(node: unknown): { text: string; incomplete: boolean } {
  if (!isRecord(node)) return { text: "", incomplete: false };
  const type = node.type;
  const elements = Array.isArray(node.elements) ? node.elements : [];
  if (type === "rich_text_preformatted") {
    let body = "";
    let incomplete = false;
    for (const el of elements) {
      const rendered = renderRichTextInline(el);
      body += rendered.text;
      if (rendered.incomplete) incomplete = true;
    }
    return { text: body ? `\`\`\`\n${body}\n\`\`\`` : "", incomplete };
  }
  if (type === "rich_text_section" || type === "rich_text_quote") {
    let body = "";
    let incomplete = false;
    for (const el of elements) {
      const rendered = renderRichTextInline(el);
      body += rendered.text;
      if (rendered.incomplete) incomplete = true;
    }
    return {
      text:
        type === "rich_text_quote" && body
          ? body
              .split("\n")
              .map((line) => (line ? `> ${line}` : ">"))
              .join("\n")
          : body,
      incomplete,
    };
  }
  if (type === "rich_text_list") {
    const ordered = node.style === "ordered";
    let incomplete = false;
    const lines: string[] = [];
    elements.forEach((child, idx) => {
      const rendered = renderRichTextNode(child);
      if (rendered.incomplete) incomplete = true;
      if (rendered.text) {
        lines.push(`${ordered ? `${idx + 1}.` : "-"} ${rendered.text}`);
      }
    });
    return { text: lines.join("\n"), incomplete };
  }
  return { text: "", incomplete: true };
}

/** 从 Slack 正文块（header/section/markdown/rich_text）提取正文并保留代码，跳过 context 页脚。 */
export function extractBlocksText(raw: Record<string, unknown>): ExtractedBlocksText {
  const blocks = raw.blocks;
  if (!Array.isArray(blocks)) return { text: "", incomplete: false };
  const parts: string[] = [];
  let incomplete = false;
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "context" || block.type === "divider") {
      continue;
    }
    if (block.type === "header") {
      if (isRecord(block.text) && typeof block.text.text === "string" && block.text.text.trim()) {
        parts.push(block.text.text.trim());
      }
    } else if (block.type === "section") {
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
      const lines: string[] = [];
      for (const el of block.elements) {
        const rendered = renderRichTextNode(el);
        if (rendered.incomplete) incomplete = true;
        if (rendered.text) lines.push(rendered.text);
      }
      const joined = lines.join("\n").trim();
      if (joined) parts.push(joined);
    } else if (
      block.type !== "actions" &&
      block.type !== "image" &&
      block.type !== "video" &&
      block.type !== "file"
    ) {
      incomplete = true;
    }
  }
  return { text: parts.join("\n\n").trim(), incomplete };
}

export function mergeUniqueText(primary: string, fallback: string): string {
  const a = primary.trim();
  const b = fallback.trim();
  if (!a) return b;
  if (!b) return a;
  const normA = a.replace(/\s+/gu, " ");
  const normB = b.replace(/\s+/gu, " ");
  if (normA.includes(normB)) return a;
  if (normB.includes(normA)) return b;
  return `${a}\n${b}`;
}

export function resolveMessageText(raw: Record<string, unknown>, baseText: string): string {
  const parsedBlocks = extractBlocksText(raw);
  if (!parsedBlocks.text) return baseText;
  return parsedBlocks.incomplete
    ? mergeUniqueText(parsedBlocks.text, baseText)
    : parsedBlocks.text;
}

function extractAttachmentExtras(raw: Record<string, unknown>, baseText: string): string[] {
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
          : (item.is_share === true || !baseText.trim()) &&
              typeof item.fallback === "string" &&
              item.fallback.trim()
            ? item.fallback.trim()
            : "";
      if (body && !pieces.includes(body)) {
        pieces.push(body);
      }
      const shared = pieces.join("\n").trim();
      if (!shared || baseText.includes(shared)) continue;
      const quoted = shared
        .slice(0, 4096)
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      extras.push(quoted);
      if (extras.length >= 3) break;
    }
  }
  return extras;
}

/** 提取消息正文：以 blocks 为准（不完整时补上顶层 text），再追加转发/附件卡片补充内容。 */
export function extractSupplementalText(
  raw: Record<string, unknown>,
  baseText: string,
): string {
  const effectiveBase = resolveMessageText(raw, baseText);
  const extras = extractAttachmentExtras(raw, effectiveBase);
  return extras.length ? `${effectiveBase}\n${extras.join("\n")}`.trim() : effectiveBase;
}

/** 从顶层 text（含 attachments）与非代码 blocks 中取并集查找目标 mention。 */
function findTargetMentionInEvent(
  raw: Record<string, unknown>,
  config: Pick<InboundNormalizationConfig, "targetUserIds" | "targetSubteamIds">,
): MentionMatch | undefined {
  const baseText = typeof raw.text === "string" ? raw.text : "";
  const attachExtras = extractAttachmentExtras(raw, baseText);
  const textWithAttachments = attachExtras.length
    ? `${baseText}\n${attachExtras.join("\n")}`.trim()
    : baseText;
  return (
    findTargetMention(textWithAttachments, config.targetUserIds, config.targetSubteamIds) ??
    findTargetMentionInBlocks(raw, config.targetUserIds, config.targetSubteamIds)
  );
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
    // 编辑前已包含目标 mention 说明原消息本应已处理，不再因二次编辑重复唤醒。
    if (isRecord(previous) && findTargetMentionInEvent(previous, config)) {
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

  const mention = findTargetMentionInEvent(effectiveEvent, config);
  if (!mention) {
    return { status: "ignored", reason: "not_addressed" };
  }

  const text = extractSupplementalText(
    effectiveEvent,
    typeof effectiveEvent.text === "string" ? effectiveEvent.text : "",
  );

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
