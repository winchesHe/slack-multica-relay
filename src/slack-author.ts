import { createHash } from "node:crypto";

const SLACK_USERS_INFO_URL = "https://slack.com/api/users.info";
export const SLACK_AUTHOR_LOOKUP_BUDGET_MS = 700;
export const SLACK_AUTHOR_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_AUTHOR_CACHE_ENTRIES = 512;

interface AuthorCacheEntry {
  isBot: boolean;
  expiresAt: number;
}

// 按 fetchImpl 隔离进程内短缓存：生产环境复用全局 fetch 命中缓存，测试 mock 天然隔离。
const authorCaches = new WeakMap<typeof fetch, Map<string, AuthorCacheEntry>>();

function authorCacheKey(token: string, userId: string): string {
  const tokenHash = createHash("sha256").update(token).digest("hex").slice(0, 16);
  return `${tokenHash}:${userId}`;
}

function getAuthorCache(fetchImpl: typeof fetch): Map<string, AuthorCacheEntry> {
  let cache = authorCaches.get(fetchImpl);
  if (!cache) {
    cache = new Map();
    authorCaches.set(fetchImpl, cache);
  }
  return cache;
}

export class SlackAuthorLookupError extends Error {
  constructor(readonly code: "request_failed" | "http_error" | "invalid_response") {
    super(code);
    this.name = "SlackAuthorLookupError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// 按作者身份判断，真人使用 User Token 发消息也可能带 bot_id/app_id 等来源标记。
export async function lookupSlackAuthor(
  userId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  budgetMs = SLACK_AUTHOR_LOOKUP_BUDGET_MS,
): Promise<{ id: string; isBot: boolean }> {
  const cache = getAuthorCache(fetchImpl);
  const key = authorCacheKey(token, userId);
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) {
    return { id: userId, isBot: cached.isBot };
  }
  if (cached) cache.delete(key);

  let response: Response;
  try {
    response = await fetchImpl(`${SLACK_USERS_INFO_URL}?user=${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(1, Math.min(SLACK_AUTHOR_LOOKUP_BUDGET_MS, budgetMs))),
    });
  } catch {
    throw new SlackAuthorLookupError("request_failed");
  }
  if (!response.ok) throw new SlackAuthorLookupError("http_error");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new SlackAuthorLookupError("invalid_response");
  }
  if (
    !record(body) || body.ok !== true || !record(body.user) ||
    body.user.id !== userId || typeof body.user.is_bot !== "boolean"
  ) {
    throw new SlackAuthorLookupError("invalid_response");
  }
  if (cache.size >= MAX_AUTHOR_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, {
    isBot: body.user.is_bot,
    expiresAt: Date.now() + SLACK_AUTHOR_CACHE_TTL_MS,
  });
  return { id: userId, isBot: body.user.is_bot };
}
