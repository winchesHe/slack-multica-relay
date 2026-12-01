import { Buffer } from "node:buffer";
import type { SlackThreadEvent } from "./thread-router.js";

const SLACK_REPLIES_URL = "https://slack.com/api/conversations.replies";
const MAX_MESSAGES = 15;
const MAX_MESSAGE_TEXT_BYTES = 1500;
const MAX_TOTAL_BYTES = 10 * 1024;
const PREFETCH_TIMEOUT_MS = 3_000;

export interface SlackThreadContextFile {
  id: string;
  name: string;
  mime?: string;
}

export interface SlackThreadContextMessage {
  ts: string;
  user?: string;
  botId?: string;
  text: string;
  files?: SlackThreadContextFile[];
}

export type SlackThreadContext =
  | {
      status: "available";
      messages: SlackThreadContextMessage[];
      totalCount: number;
      truncated: boolean;
    }
  | {
      status: "unavailable";
      reason: string;
    }
  | {
      status: "skipped";
      reason: "root_message" | "no_token";
    };

function clipUtf8(text: string, maxBytes: number): { value: string; clipped: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { value: text, clipped: false };
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return { value: out + "…", clipped: true };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeMessage(raw: unknown): { msg: SlackThreadContextMessage; clipped: boolean } | null {
  if (!isObject(raw) || typeof raw.ts !== "string" || !raw.ts) return null;
  const rawText = typeof raw.text === "string" ? raw.text : "";
  const { value: text, clipped } = clipUtf8(rawText, MAX_MESSAGE_TEXT_BYTES);
  const msg: SlackThreadContextMessage = { ts: raw.ts, text };
  if (typeof raw.user === "string" && raw.user) msg.user = raw.user;
  if (typeof raw.bot_id === "string" && raw.bot_id) msg.botId = raw.bot_id;
  if (Array.isArray(raw.files)) {
    const files = raw.files
      .filter(isObject)
      .filter((f) => typeof f.id === "string" && f.id)
      .slice(0, 5)
      .map((f) => {
        const mime =
          typeof f.mimetype === "string"
            ? f.mimetype
            : typeof f.mime === "string"
              ? f.mime
              : undefined;
        return {
          id: String(f.id),
          name: typeof f.name === "string" ? f.name : "",
          ...(mime ? { mime } : {}),
        };
      });
    if (files.length > 0) msg.files = files;
  }
  return { msg, clipped };
}

export async function fetchSlackThreadContext(
  token: string | undefined,
  event: Pick<SlackThreadEvent, "channelId" | "threadTs" | "messageTs">,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackThreadContext> {
  if (!token) return { status: "skipped", reason: "no_token" };
  if (event.messageTs === event.threadTs) {
    return { status: "skipped", reason: "root_message" };
  }

  const url = new URL(SLACK_REPLIES_URL);
  url.search = new URLSearchParams({
    channel: event.channelId,
    ts: event.threadTs,
    limit: "30",
  }).toString();

  try {
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(PREFETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { status: "unavailable", reason: `http_${response.status}` };
    }
    const body = (await response.json()) as unknown;
    if (!isObject(body)) {
      return { status: "unavailable", reason: "invalid_response" };
    }
    if (body.ok !== true) {
      const errCode = typeof body.error === "string" ? body.error : "slack_error";
      return { status: "unavailable", reason: errCode };
    }
    const rawList = Array.isArray(body.messages) ? body.messages : [];
    const totalCount = rawList.length;
    let truncated = body.has_more === true;

    // 始终保留 root 消息与最近消息，避免长线程丢失原始问题。
    let selectedRaw = rawList;
    if (rawList.length > MAX_MESSAGES) {
      selectedRaw = [rawList[0], ...rawList.slice(-(MAX_MESSAGES - 1))];
      truncated = true;
    }

    const messages: SlackThreadContextMessage[] = [];
    let usedBytes = 0;
    for (const item of selectedRaw) {
      const normalized = normalizeMessage(item);
      if (!normalized) continue;
      if (normalized.clipped) truncated = true;
      const itemBytes = Buffer.byteLength(JSON.stringify(normalized.msg));
      if (usedBytes + itemBytes > MAX_TOTAL_BYTES) {
        truncated = true;
        break;
      }
      messages.push(normalized.msg);
      usedBytes += itemBytes;
    }

    return {
      status: "available",
      messages,
      totalCount,
      truncated,
    };
  } catch (error) {
    const reason =
      error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
        ? "timeout"
        : "network_error";
    return { status: "unavailable", reason };
  }
}
