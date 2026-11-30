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

/** 提取 Slack 转发消息与附件卡片中的补充正文，补齐 event.text 未包含的引用内容。 */
export function extractSupplementalText(
  raw: Record<string, unknown>,
  baseText: string,
): string {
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
  return extras.length ? `${baseText}\n${extras.join("\n")}`.trim() : baseText;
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
      typeof updated.text !== "string"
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
    effectiveEvent.text as string,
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
