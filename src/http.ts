import { Buffer } from 'node:buffer';
import { Receiver } from "@upstash/qstash";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { verifyForwardSignature, verifySlackSignature } from "./signature.js";
import {
  findTargetMention,
  isCancelCommand,
  canCancelTask,
  type MentionMatch,
} from "./mentions.js";
import {
  detectOwnMachineReply,
  normalizeInboundSlackEvent,
} from "./inbound-policy.js";
import {
  routeSlackThreadEventWithExtraRoutes,
  digest,
  threadKey,
  messageKey,
  type SlackThreadEvent,
} from "./thread-router.js";
import { UpstashThreadStore } from "./thread-store.js";
import { compactEvent } from "./task-presentation.js";
import { lookupSlackAuthor, SlackAuthorLookupError } from "./slack-author.js";

export const ADMISSION_BUDGET_MS = 2750;
export const QUEUE_PUBLISH_BUDGET_MS = 2000;

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}
export async function readBody(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 256 * 1024) throw new Error("body_too_large");
      parts.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function isTargetMention(
  mention: MentionMatch,
  targetUserIds: ReadonlySet<string>,
  targetSubteamIds: ReadonlySet<string>,
): boolean {
  return mention.type === "user"
    ? targetUserIds.has(mention.id)
    : targetSubteamIds.has(mention.id);
}
function admittedBasePolicy(
  event: SlackThreadEvent,
  config: RelayConfig,
): boolean {
  return (
    event.teamId === config.teamId &&
    (event.trigger !== "edit_mention" || config.allowEditMentionWake) &&
    (config.allowAllChannels ||
      config.allowedChannelIds.has(event.channelId)) &&
    !config.blockedChannelIds.has(event.channelId) &&
    (config.allowAllSenders ||
      config.allowedSenderIds.has(event.senderUserId)) &&
    !config.blockedSenderIds.has(event.senderUserId)
  );
}
function admitted(
  event: SlackThreadEvent,
  config: RelayConfig,
  targetUserIds: ReadonlySet<string> = config.targetUserIds,
): boolean {
  return (
    admittedBasePolicy(event, config) &&
    (isTargetMention(event.mention, targetUserIds, config.targetSubteamIds) ||
      !!findTargetMention(event.text, targetUserIds, config.targetSubteamIds))
  );
}
function admittedForwarded(
  event: SlackThreadEvent,
  config: RelayConfig,
): boolean {
  return (
    admittedBasePolicy(event, config) &&
    event.mention.type === "user" &&
    config.forwardedTargetUserIds.has(event.mention.id)
  );
}
function parsedEvent(value: unknown): SlackThreadEvent {
  if (
    !record(value) ||
    ["teamId", "channelId", "senderUserId"].some(
      (k) =>
        typeof value[k] !== "string" ||
        !/^[A-Z][A-Z0-9]+$/u.test(value[k] as string),
    ) ||
    ["messageTs", "threadTs"].some(
      (k) =>
        typeof value[k] !== "string" || !/^\d+\.\d{1,6}$/u.test(value[k] as string),
    ) ||
    typeof value.text !== "string" ||
    (value.operation !== undefined &&
      value.operation !== "dispatch" &&
      value.operation !== "cancel") ||
    (value.trigger !== undefined && value.trigger !== "edit_mention") ||
    (value.blocks !== undefined &&
      value.blocks !== null &&
      !Array.isArray(value.blocks)) ||
    (value.metadata !== undefined &&
      value.metadata !== null &&
      !record(value.metadata)) ||
    !record(value.mention) ||
    !["user", "subteam"].includes(String(value.mention.type)) ||
    typeof value.mention.id !== "string"
  )
    throw new Error("invalid_event");
  return value as unknown as SlackThreadEvent;
}
function reason(error: unknown): string {
  if (
    error instanceof Error &&
    ["TimeoutError", "AbortError"].includes(error.name)
  )
    return "timeout";
  const codes = [
    "body_too_large",
    "invalid_event",
    "thread_lock_busy",
    "extra_route_mapping_missing",
    "ambiguous_issue_create",
    "ambiguous_comment_create",
    "invalid_thread_state",
    "ambiguous_issue_mapping",
    "invalid_issue_scope",
    "relay_payload_too_large",
    "task_presentation_too_large",
    "comment_lookup_limit",
    "multica_http_error",
    "invalid_multica_response",
    "invalid_comment_cursor",
    "cancellation_pending",
    "cancellation_run_missing",
    "cancellation_new_run",
    "reaction_cleanup_failed",
  ];
  return error instanceof Error && codes.includes(error.message)
    ? error.message
    : "upstream_failed";
}
const permanentConsumerErrors = new Set([
  "invalid_event",
  "invalid_thread_state",
  "ambiguous_issue_mapping",
  "invalid_issue_scope",
  "relay_payload_too_large",
  "task_presentation_too_large",
  "comment_lookup_limit",
]);
export function consumerFailure(code: string): Response {
  if (permanentConsumerErrors.has(code))
    return json({ action: "rejected", error: code, retryable: false });
  return json({ error: code, retryable: true }, 503);
}
async function enqueueValidatedEvent(
  payload: SlackThreadEvent,
  config: RelayConfig,
  fetchImpl: typeof fetch,
  start: number,
): Promise<Response> {
  const authorBudgetMs = ADMISSION_BUDGET_MS - (Date.now() - start);
  if (authorBudgetMs <= 0)
    return json({ error: "author_unavailable", retryable: true }, 503);
  try {
    const author = await lookupSlackAuthor(
      payload.senderUserId,
      config.slackReactionToken,
      fetchImpl,
      authorBudgetMs,
    );
    if (author.isBot) return json({ action: "ignored", reason: "bot_author" });
  } catch (error) {
    console.warn("relay_author", {
      eventId: digest(messageKey(payload)),
      reason: error instanceof SlackAuthorLookupError ? error.code : "request_failed",
      durationMs: Date.now() - start,
    });
    return json({ error: "author_unavailable", retryable: true }, 503);
  }
  // 作者查询与发布共用入站预算，避免独立超时累加超过 Slack 确认窗口。
  const remainingBudgetMs = ADMISSION_BUDGET_MS - (Date.now() - start);
  if (remainingBudgetMs <= 0)
    return json({ error: "queue_unavailable", retryable: true }, 503);
  const dedupSuffix = payload.trigger === "edit_mention" ? ":edit" : "";
  const delaySeconds =
    payload.operation === "dispatch" ? config.dispatchDelaySeconds : 0;
  try {
    const response = await fetchImpl(
      config.queueUrl + "/v2/publish/" + config.consumerUrl,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.queueToken}`,
          "content-type": "application/json",
          "Upstash-Deduplication-Id": digest(
            config.consumerUrl + ":" + messageKey(payload) + dedupSuffix,
          ),
          "Upstash-Retries": "3",
          "Upstash-Timeout": "50s",
          "Upstash-Flow-Control-Key": digest(
            config.consumerUrl + ":" + threadKey(payload),
          ),
          "Upstash-Flow-Control-Value": "parallelism=1",
          ...(delaySeconds > 0 ? { "Upstash-Delay": `${delaySeconds}s` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.min(QUEUE_PUBLISH_BUDGET_MS, remainingBudgetMs)),
      },
    );
    if (!response.ok) throw new Error("queue_publish_failed");
    const queued: unknown = await response.json();
    if (!record(queued) || typeof queued.messageId !== "string")
      throw new Error("invalid_queue_response");
    console.info("relay_admission", {
      eventId: digest(messageKey(payload)),
      queueMessageId: queued.messageId,
      durationMs: Date.now() - start,
    });
    return json({ action: "accepted", queueMessageId: queued.messageId });
  } catch (error) {
    console.warn("relay_admission", {
      eventId: digest(messageKey(payload)),
      reason: reason(error),
      durationMs: Date.now() - start,
    });
    return json({ error: "queue_unavailable", retryable: true }, 503);
  }
}

export async function acceptSlack(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const start = Date.now();
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  if (
    !verifySlackSignature(
      raw,
      request.headers.get("x-slack-request-timestamp") ?? undefined,
      request.headers.get("x-slack-signature") ?? undefined,
      config.signingSecret,
    )
  ) {
    console.warn("relay_admission", {
      reason: "invalid_slack_signature",
      hasTimestamp: request.headers.has("x-slack-request-timestamp"),
      hasSignature: request.headers.has("x-slack-signature"),
      contentType: request.headers.get("content-type") ?? "missing",
      bodyBytes: Buffer.byteLength(raw),
    });
    return json({ error: "invalid_slack_signature" }, 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!record(body)) return json({ error: "invalid_envelope" }, 400);
  if (body.type === "url_verification" && typeof body.challenge === "string")
    return json({ challenge: body.challenge });
  if (body.type !== "event_callback" || !record(body.event))
    return json({ action: "ignored" });
  const normalized = normalizeInboundSlackEvent(body.event, config);
  if (normalized.status === "ignored")
    return json({
      action: "ignored",
      ...(normalized.reason ? { reason: normalized.reason } : {}),
    });
  let payload: SlackThreadEvent;
  try {
    payload = parsedEvent({
      teamId: body.team_id,
      channelId: normalized.event.channel,
      messageTs: normalized.event.ts,
      threadTs: normalized.event.thread_ts,
      senderUserId: normalized.event.user,
      text: normalized.event.text,
      mention: normalized.mention,
      ...(normalized.trigger ? { trigger: normalized.trigger } : {}),
      ...(normalized.event.files ? { files: normalized.event.files } : {}),
    });
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  payload = compactEvent(payload);
  if (!admitted(payload, config))
    return json({ action: "ignored", reason: "not_allowed" });
  payload.operation = isCancelCommand(
    payload.text,
    config.targetUserIds,
    config.targetSubteamIds,
    config.cancelKeywords,
    isTargetMention(payload.mention, config.targetUserIds, config.targetSubteamIds),
  )
    ? "cancel"
    : "dispatch";
  if (
    payload.operation === "cancel" &&
    !canCancelTask(payload.senderUserId, config.controlUserIds)
  )
    return json({ action: "ignored", reason: "cancel_not_allowed" });
  return enqueueValidatedEvent(payload, config, fetchImpl, start);
}

export async function acceptForwardedSlack(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const start = Date.now();
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  if (!config.forwardSecret || config.forwardedTargetUserIds.size === 0)
    return json({ error: "forward_not_enabled" }, 404);
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  if (
    !verifyForwardSignature(
      raw,
      request.headers.get("x-xiaowin-timestamp") ?? undefined,
      request.headers.get("x-xiaowin-signature") ?? undefined,
      config.forwardSecret,
    )
  ) {
    console.warn("relay_forward_admission", {
      reason: "invalid_forward_signature",
      hasTimestamp: request.headers.has("x-xiaowin-timestamp"),
      hasSignature: request.headers.has("x-xiaowin-signature"),
      bodyBytes: Buffer.byteLength(raw),
    });
    return json({ error: "invalid_forward_signature" }, 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  let payload: SlackThreadEvent;
  try {
    payload = parsedEvent(body);
  } catch {
    return json({ error: "invalid_event" }, 400);
  }
  const ownReplyReason = detectOwnMachineReply(payload);
  if (ownReplyReason) {
    return json({ action: "ignored", reason: ownReplyReason });
  }
  payload = compactEvent(payload);
  if (!admittedForwarded(payload, config))
    return json({ action: "ignored", reason: "not_allowed" });
  payload.operation = isCancelCommand(
    payload.text,
    config.forwardedTargetUserIds,
    new Set(),
    config.cancelKeywords,
    true,
  )
    ? "cancel"
    : "dispatch";
  if (
    payload.operation === "cancel" &&
    !canCancelTask(payload.senderUserId, config.controlUserIds)
  )
    return json({ action: "ignored", reason: "cancel_not_allowed" });
  return enqueueValidatedEvent(payload, config, fetchImpl, start);
}
export async function consumeQueue(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST")
    return json({ error: "method_not_allowed" }, 405);
  let config: RelayConfig;
  try {
    config = loadRelayConfig(env);
  } catch {
    return json({ error: "relay_not_configured" }, 500);
  }
  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }
  try {
    const valid = await new Receiver({
      currentSigningKey: config.queueCurrentSigningKey,
      nextSigningKey: config.queueNextSigningKey,
      devMode: false,
    }).verify({
      body: raw,
      signature: request.headers.get("upstash-signature") ?? "",
      url: config.consumerUrl,
    });
    if (!valid) return json({ error: "invalid_queue_signature" }, 401);
  } catch {
    return json({ error: "invalid_queue_signature" }, 401);
  }
  let event: SlackThreadEvent;
  try {
    event = parsedEvent(JSON.parse(raw));
  } catch {
    return consumerFailure("invalid_event");
  }
  const allTargetUserIds = new Set([
    ...config.targetUserIds,
    ...config.forwardedTargetUserIds,
  ]);
  if (!admitted(event, config, allTargetUserIds))
    return json({ action: "ignored", reason: "policy_changed" });
  // 新消息保留入队时的指令分类，配置变更不能把排队中的取消变成启动任务。
  event.operation ??= isCancelCommand(
    event.text,
    allTargetUserIds,
    config.targetSubteamIds,
    config.cancelKeywords,
    isTargetMention(event.mention, allTargetUserIds, config.targetSubteamIds),
  )
    ? "cancel"
    : "dispatch";
  if (
    event.operation === "cancel" &&
    !canCancelTask(event.senderUserId, config.controlUserIds)
  )
    return json({ action: "ignored", reason: "cancel_not_allowed" });
  const start = Date.now(),
    deadline = AbortSignal.timeout(45000);
  const boundedFetch: typeof fetch = (input, init = {}) => {
    deadline.throwIfAborted();
    return fetchImpl(input, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
  };
  try {
    const result = await routeSlackThreadEventWithExtraRoutes(
      event,
      {
        ...config,
        store: new UpstashThreadStore(
          config.kvRestApiUrl,
          config.kvRestApiToken,
          boundedFetch,
        ),
      },
      boundedFetch,
    );
    console.info("relay_dispatch", {
      ...result,
      eventId: digest(messageKey(event)),
      durationMs: Date.now() - start,
    });
    return json(result);
  } catch (error) {
    const code = reason(error);
    console.warn("relay_dispatch", {
      eventId: digest(messageKey(event)),
      reason: code,
      durationMs: Date.now() - start,
    });
    // Acknowledged rejection stops retries for input that cannot fit unchanged.
    return consumerFailure(code);
  }
}
