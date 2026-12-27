import { compareTimestamp } from "./cancellation.js";
import {
  buildPlainTextFallbackChunks,
  compileMarkdownToSlack,
  isSlackBlocksRejectedError,
  validateSlackBlocks,
  type CompileOptions,
} from "./slack-rich-text.js";

const SLACK_API_BASE = "https://slack.com/api/";
const OWN_REPLY_MARKERS = [
  ":xiaowin-beam_1:",
  ":xiaowin-fly_1:",
  ":xiaowin-bug_1:",
  ":xiaowin-red_1:",
  ":agent_mdi_robot_outline_muted:",
  "win's bot",
  ":agent_multica_muted:",
];

export class OutputReplySlackError extends Error {
  constructor(
    readonly code: string,
    readonly slackError?: string,
  ) {
    super(code);
    this.name = "OutputReplySlackError";
  }
}

export interface SlackPostResult {
  postedTs: string[];
  degradedToPlainText: boolean;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function callSlackApi(
  token: string,
  method: string,
  params: Record<string, unknown>,
  fetchImpl: typeof fetch,
  timeoutMs = 8_000,
): Promise<Record<string, unknown>> {
  const isGet = method === "conversations.replies";
  const url = new URL(SLACK_API_BASE + method);
  if (isGet) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }
  const response = await fetchImpl(url.toString(), {
    method: isGet ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=utf-8",
    },
    ...(isGet ? {} : { body: JSON.stringify(params) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new OutputReplySlackError("output_reply_slack_http_error");
  }
  const body: unknown = await response.json();
  if (!isRecord(body)) {
    throw new OutputReplySlackError("output_reply_slack_invalid_response");
  }
  return body;
}

export async function lookupSlackReplyUserId(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const body = await callSlackApi(token, "auth.test", {}, fetchImpl, 4_000);
    if (body.ok === true && typeof body.user_id === "string" && body.user_id) {
      return body.user_id;
    }
  } catch {
    // 非阻断：auth.test 失败仅跳过线程侧作者匹配，仍由 run-messages 与 KV 幂等保护。
  }
  return undefined;
}

function messageHasOwnFooterMarker(msg: Record<string, unknown>): boolean {
  const text = typeof msg.text === "string" ? msg.text : "";
  if (OWN_REPLY_MARKERS.some((marker) => text.includes(marker))) return true;
  if (Array.isArray(msg.blocks)) {
    const serialized = JSON.stringify(msg.blocks);
    if (OWN_REPLY_MARKERS.some((marker) => serialized.includes(marker))) {
      return true;
    }
  }
  return false;
}

/**
 * 检查目标线程中在本轮开始之后是否已有带 win's bot Footer 标记的同身份回复。
 * 故意要求命中 Footer 标记且 ts 严格晚于触发消息，避免把真人 owner 在运行中插话误判为“已回复”。
 */
export async function hasRecentOwnFooterReplyInThread(
  readToken: string,
  channelId: string,
  threadTs: string,
  runStartedAtMs: number | undefined,
  latestTriggerTs: string | undefined,
  ownUserId: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!runStartedAtMs || !Number.isFinite(runStartedAtMs)) return false;
  try {
    const oldestSec = Math.max(0, Math.floor((runStartedAtMs - 1_000) / 1000));
    let cursor: string | undefined;
    for (let page = 0; page < 4; page += 1) {
      const body = await callSlackApi(
        readToken,
        "conversations.replies",
        {
          channel: channelId,
          ts: threadTs,
          oldest: String(oldestSec),
          limit: 50,
          ...(cursor ? { cursor } : {}),
        },
        fetchImpl,
        5_000,
      );
      if (body.ok !== true || !Array.isArray(body.messages)) return false;
      for (const rawMsg of body.messages) {
        if (!isRecord(rawMsg) || typeof rawMsg.ts !== "string") continue;
        if (rawMsg.ts === threadTs) continue;
        if (latestTriggerTs && compareTimestamp(rawMsg.ts, latestTriggerTs) <= 0) {
          continue;
        }
        const msgMs = Number(rawMsg.ts) * 1000;
        if (!Number.isFinite(msgMs) || msgMs < runStartedAtMs) continue;
        const sameActor =
          !ownUserId ||
          rawMsg.user === ownUserId ||
          typeof rawMsg.bot_id === "string";
        if (sameActor && messageHasOwnFooterMarker(rawMsg)) {
          return true;
        }
      }
      const nextCursor =
        isRecord(body.response_metadata) &&
        typeof body.response_metadata.next_cursor === "string" &&
        body.response_metadata.next_cursor.trim()
          ? body.response_metadata.next_cursor.trim()
          : undefined;
      if (!nextCursor) break;
      cursor = nextCursor;
    }
  } catch {
    return false;
  }
  return false;
}

/** 将 Markdown 编译为 Slack rich_text 发送到指定 thread，遇到 invalid_blocks 自动降级纯文本。 */
export async function postCompiledReplyToSlack(
  replyToken: string,
  channelId: string,
  threadTs: string,
  bodyMarkdown: string,
  compileOptions: CompileOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackPostResult> {
  const compiled = compileMarkdownToSlack(bodyMarkdown, compileOptions);
  const warnings = [...compiled.warnings];
  const postedTs: string[] = [];

  const allLocalValid = compiled.chunks.every(
    (chunk) => validateSlackBlocks(chunk.blocks).valid,
  );

  if (allLocalValid) {
    let rejectedBeforeAnyPost = false;
    for (let idx = 0; idx < compiled.chunks.length; idx += 1) {
      const chunk = compiled.chunks[idx]!;
      const body = await callSlackApi(
        replyToken,
        "chat.postMessage",
        {
          channel: channelId,
          thread_ts: threadTs,
          text: chunk.fallbackText,
          blocks: chunk.blocks,
          parse: "none",
          link_names: false,
          unfurl_links: false,
          unfurl_media: false,
        },
        fetchImpl,
      );
      if (body.ok === true && typeof body.ts === "string") {
        postedTs.push(body.ts);
        continue;
      }
      const errCode = typeof body.error === "string" ? body.error : "unknown_error";
      if (idx === 0 && isSlackBlocksRejectedError(errCode)) {
        warnings.push(`blocks_rejected_degraded:${errCode}`);
        rejectedBeforeAnyPost = true;
        break;
      }
      // 中途后续分块被拒时仅对剩余内容降级纯文本，绝不重发已成功的分块。
      if (idx > 0 && isSlackBlocksRejectedError(errCode)) {
        warnings.push(`chunk_blocks_rejected_degraded:${errCode}`);
        const degradedBody = await callSlackApi(
          replyToken,
          "chat.postMessage",
          {
            channel: channelId,
            thread_ts: threadTs,
            text: chunk.fallbackText,
            parse: "none",
            link_names: false,
            unfurl_links: false,
            unfurl_media: false,
          },
          fetchImpl,
        );
        if (degradedBody.ok === true && typeof degradedBody.ts === "string") {
          postedTs.push(degradedBody.ts);
          continue;
        }
      }
      throw new OutputReplySlackError("output_reply_slack_post_failed", errCode);
    }

    if (!rejectedBeforeAnyPost) {
      return { postedTs, degradedToPlainText: false, warnings };
    }
  } else {
    warnings.push("local_blocks_validation_degraded");
  }

  // 自动降级：纯文本安全分块（保留中和广播、file:// 清洗与 Footer 文本），不附带 blocks。
  const fallbackChunks = buildPlainTextFallbackChunks(bodyMarkdown, compileOptions);
  for (const chunk of fallbackChunks) {
    const body = await callSlackApi(
      replyToken,
      "chat.postMessage",
      {
        channel: channelId,
        thread_ts: threadTs,
        text: chunk.text,
        parse: "none",
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      },
      fetchImpl,
    );
    if (body.ok !== true || typeof body.ts !== "string") {
      const errCode = typeof body.error === "string" ? body.error : "unknown_error";
      throw new OutputReplySlackError("output_reply_slack_post_failed", errCode);
    }
    postedTs.push(body.ts);
  }

  return { postedTs, degradedToPlainText: true, warnings };
}

/** 尽力清理触发消息上的指定启动表情（如 lark_onesecond），no_reaction / message_not_found 视为已清理。 */
export async function clearTriggerMessageReactions(
  reactionToken: string,
  reactionName: string,
  channelId: string,
  messageTsList: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ cleared: string[]; failed: string[] }> {
  const unique = [...new Set(messageTsList.filter((ts) => /^\d+\.\d{1,6}$/u.test(ts)))];
  const cleared: string[] = [];
  const failed: string[] = [];

  for (const timestamp of unique) {
    try {
      const body = await callSlackApi(
        reactionToken,
        "reactions.remove",
        {
          channel: channelId,
          timestamp,
          name: reactionName,
        },
        fetchImpl,
        4_000,
      );
      if (
        body.ok === true ||
        body.error === "no_reaction" ||
        body.error === "message_not_found"
      ) {
        cleared.push(timestamp);
      } else {
        failed.push(timestamp);
      }
    } catch {
      failed.push(timestamp);
    }
  }

  return { cleared, failed };
}
