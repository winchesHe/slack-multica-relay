import { Buffer } from "node:buffer";
import { extractBlocksText, hasExtraBlockMentions } from "./inbound-policy.js";
import type { SlackThreadEvent } from "./thread-router.js";

const SLACK_REPLIES_URL = "https://slack.com/api/conversations.replies";
const SLACK_USERS_INFO_URL = "https://slack.com/api/users.info";
const PAGE_LIMIT = 200;
const MAX_PAGES = 5;
const MAX_MESSAGES = 12;
const MAX_USER_LOOKUPS = 6;
const MAX_MESSAGE_TEXT_BYTES = 900;
// 预留给 Multica issue get JSON 外壳与事件 payload，确保整份 description 落入 ~7.5KB 内避免首轮截断。
const MAX_TOTAL_BYTES = 4_200;
const PREFETCH_TIMEOUT_MS = 3_000;
const MIN_PAGE_TIMEOUT_MS = 300;

export interface SlackThreadContextFile {
  id: string;
  name: string;
  mime?: string;
}

export interface SlackThreadContextMessage {
  ts: string;
  user?: string;
  userName?: string;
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
      reachedTail: boolean;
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
  if (maxBytes <= 3) return { value: "", clipped: true };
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

function normalizeMessage(
  raw: unknown,
  maxTextBytes = MAX_MESSAGE_TEXT_BYTES,
): { msg: SlackThreadContextMessage; clipped: boolean } | null {
  if (!isObject(raw) || typeof raw.ts !== "string" || !raw.ts) return null;
  const baseText = typeof raw.text === "string" ? raw.text : "";
  const blockText = extractBlocksText(raw, { includeCode: true });
  const blockNoCode = blockText ? extractBlocksText(raw, { includeCode: false }) : "";
  const rawText =
    blockText &&
    (!baseText.trim() ||
      hasExtraBlockMentions(baseText, blockNoCode) ||
      blockText.length > baseText.length + 32)
      ? blockText
      : baseText;
  const { value: text, clipped } = clipUtf8(rawText, maxTextBytes);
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

function extractNextCursor(body: Record<string, unknown>): string {
  const meta = body.response_metadata;
  if (!isObject(meta)) return "";
  return typeof meta.next_cursor === "string" ? meta.next_cursor.trim() : "";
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

  const deadline = Date.now() + PREFETCH_TIMEOUT_MS;
  const rawByTs = new Map<string, Record<string, unknown>>();
  const orderedRaw: Record<string, unknown>[] = [];
  let rootRaw: Record<string, unknown> | undefined;
  let cursor = "";
  let reachedTail = true;

  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const remainingMs = deadline - Date.now();
      if (page > 0 && remainingMs < MIN_PAGE_TIMEOUT_MS) {
        reachedTail = false;
        break;
      }
      const params = new URLSearchParams({
        channel: event.channelId,
        ts: event.threadTs,
        limit: String(PAGE_LIMIT),
      });
      if (cursor) params.set("cursor", cursor);

      const url = new URL(SLACK_REPLIES_URL);
      url.search = params.toString();

      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(Math.max(MIN_PAGE_TIMEOUT_MS, remainingMs)),
      });
      if (!response.ok) {
        if (page > 0 && orderedRaw.length > 0) {
          reachedTail = false;
          break;
        }
        return { status: "unavailable", reason: `http_${response.status}` };
      }
      const body = (await response.json()) as unknown;
      if (!isObject(body)) {
        if (page > 0 && orderedRaw.length > 0) {
          reachedTail = false;
          break;
        }
        return { status: "unavailable", reason: "invalid_response" };
      }
      if (body.ok !== true) {
        if (page > 0 && orderedRaw.length > 0) {
          reachedTail = false;
          break;
        }
        const errCode = typeof body.error === "string" ? body.error : "slack_error";
        return { status: "unavailable", reason: errCode };
      }

      const pageMessages = Array.isArray(body.messages) ? body.messages : [];
      for (const item of pageMessages) {
        if (!isObject(item) || typeof item.ts !== "string" || !item.ts) continue;
        if (!rootRaw && item.ts === event.threadTs) rootRaw = item;
        if (!rawByTs.has(item.ts)) {
          rawByTs.set(item.ts, item);
          orderedRaw.push(item);
        }
      }
      if (!rootRaw && orderedRaw.length > 0) rootRaw = orderedRaw[0];

      const hasMore = body.has_more === true;
      const nextCursor = extractNextCursor(body);
      if (!hasMore || !nextCursor) {
        reachedTail = true;
        break;
      }
      if (page === MAX_PAGES - 1) {
        reachedTail = false;
        break;
      }
      cursor = nextCursor;
    }
  } catch (error) {
    if (orderedRaw.length > 0) {
      reachedTail = false;
    } else {
      const reason =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "network_error";
      return { status: "unavailable", reason };
    }
  }

  const replyCount =
    rootRaw && typeof rootRaw.reply_count === "number" && Number.isFinite(rootRaw.reply_count) && rootRaw.reply_count >= 0
      ? Math.floor(rootRaw.reply_count) + 1
      : 0;
  const totalCount = Math.max(orderedRaw.length, replyCount);

  if (orderedRaw.length === 0) {
    return {
      status: "available",
      messages: [],
      totalCount,
      truncated: !reachedTail,
      reachedTail,
    };
  }

  let truncated = !reachedTail;
  const rootItem = rootRaw ?? orderedRaw[0];
  const nonRootItems = orderedRaw.filter((item) => item.ts !== rootItem.ts);

  // 先保留 root，再从最新消息倒序分配字节预算，避免长线程把最近消息截掉。
  const normalizedRoot = normalizeMessage(rootItem);
  const messages: SlackThreadContextMessage[] = [];
  let usedBytes = 0;

  if (normalizedRoot) {
    if (normalizedRoot.clipped) truncated = true;
    const rootBytes = Buffer.byteLength(JSON.stringify(normalizedRoot.msg));
    if (rootBytes <= MAX_TOTAL_BYTES) {
      messages.push(normalizedRoot.msg);
      usedBytes += rootBytes;
    } else {
      const fallbackRoot = normalizeMessage(rootItem, Math.max(200, MAX_TOTAL_BYTES - 300));
      if (fallbackRoot) {
        messages.push(fallbackRoot.msg);
        usedBytes += Buffer.byteLength(JSON.stringify(fallbackRoot.msg));
        truncated = true;
      }
    }
  }

  const maxRecent = Math.max(0, MAX_MESSAGES - messages.length);
  const recentReversed: SlackThreadContextMessage[] = [];

  for (let i = nonRootItems.length - 1; i >= 0; i--) {
    if (recentReversed.length >= maxRecent) {
      truncated = true;
      break;
    }
    const normalized = normalizeMessage(nonRootItems[i]);
    if (!normalized) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(normalized.msg));
    if (usedBytes + itemBytes > MAX_TOTAL_BYTES) {
      const remaining = MAX_TOTAL_BYTES - usedBytes - 120;
      if (recentReversed.length === 0 && remaining > 120) {
        const clipped = normalizeMessage(nonRootItems[i], remaining);
        if (clipped) {
          recentReversed.push(clipped.msg);
          usedBytes += Buffer.byteLength(JSON.stringify(clipped.msg));
        }
      }
      truncated = true;
      break;
    }
    if (normalized.clipped) truncated = true;
    recentReversed.push(normalized.msg);
    usedBytes += itemBytes;
  }

  if (messages.length + recentReversed.length < totalCount) {
    truncated = true;
  }

  messages.push(...recentReversed.reverse());

  // 剩余超时预算充足时并发反查少量唯一用户显示名，省去 Agent 额外调 slack.py 解析人名。
  const uniqueUsers = Array.from(
    new Set(messages.map((m) => m.user).filter((u): u is string => typeof u === "string" && u.length > 0)),
  ).slice(0, MAX_USER_LOOKUPS);
  const lookupRemaining = deadline - Date.now();
  if (uniqueUsers.length > 0 && lookupRemaining > 400) {
    const userNames = await resolveUserDisplayNames(
      token,
      uniqueUsers,
      Math.min(1200, Math.max(MIN_PAGE_TIMEOUT_MS, lookupRemaining)),
      fetchImpl,
    );
    for (const msg of messages) {
      if (msg.user && userNames.has(msg.user)) {
        msg.userName = userNames.get(msg.user);
      }
    }
  }

  return {
    status: "available",
    messages,
    totalCount,
    truncated,
    reachedTail,
  };
}

async function resolveUserDisplayNames(
  token: string,
  userIds: string[],
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const results = await Promise.allSettled(
    userIds.map(async (userId) => {
      const url = new URL(SLACK_USERS_INFO_URL);
      url.search = new URLSearchParams({ user: userId }).toString();
      const response = await fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as unknown;
      if (!isObject(body) || body.ok !== true || !isObject(body.user)) return null;
      const userObj = body.user;
      const profile = isObject(userObj.profile) ? userObj.profile : undefined;
      const candidates = [
        profile?.display_name,
        profile?.real_name,
        userObj.real_name,
        userObj.name,
      ];
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim()) {
          return [userId, candidate.trim()] as const;
        }
      }
      return null;
    }),
  );
  for (const res of results) {
    if (res.status === "fulfilled" && res.value) {
      names.set(res.value[0], res.value[1]);
    }
  }
  return names;
}
