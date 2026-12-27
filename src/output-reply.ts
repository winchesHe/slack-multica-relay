import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { json, readBody } from "./http.js";
import {
  assignee,
  isActiveRun,
  threadScopeId,
  type IssueRun,
} from "./multica-api.js";
import {
  loadOutputReplyConfig,
  type OutputReplyConfig,
} from "./output-reply-config.js";
import {
  buildOutputReplyFooter,
  computeDurationSeconds,
  parseOutputDirectives,
  summarizeRunLogStats,
  type RunLogStats,
  type RunRef,
} from "./output-reply-directives.js";
import {
  clearTriggerMessageReactions,
  hasRecentOwnFooterReplyInThread,
  lookupSlackReplyUserId,
  postCompiledReplyToSlack,
} from "./output-reply-slack.js";
import { readTaskMessage } from "./task-presentation.js";
import {
  digest,
  STATE_TTL_SECONDS,
  type ThreadState,
} from "./thread-router.js";
import { UpstashThreadStore, type ThreadStore } from "./thread-store.js";

export type MulticaTaskEventType = "task.completed" | "task.failed";
export type BackgroundScheduler = (task: Promise<unknown>) => void;

export interface OutputReplyProcessResult {
  action:
    | "replied"
    | "duplicate"
    | "silent_cleaned"
    | "failed_cleaned"
    | "cancelled_skipped"
    | "skipped_already_replied"
    | "skipped_already_sent_directive"
    | "skipped_empty_output"
    | "skipped_not_terminal";
  messageTs?: string;
  chunkCount?: number;
  degradedToPlainText?: boolean;
  reactionsCleared?: number;
  warnings?: string[];
}

interface ExtendedRun extends IssueRun {
  started_at?: string | null;
  completed_at?: string | null;
  usage?: unknown;
  result?: {
    output?: unknown;
    pr_url?: unknown;
  } | null;
}

interface ScopedIssue {
  id: string;
  identifier?: string | null;
  project_id?: string | null;
  workspace_id?: string | null;
  assignee_type?: string | null;
  assignee_id?: string | null;
  description?: string | null;
}

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function matchesTargetAgent(config: OutputReplyConfig, agentId: unknown): boolean {
  if (typeof agentId !== "string" || !agentId) return false;
  const target = assignee(config);
  if (target.type === "agent" && agentId === target.id) return true;
  if (config.multicaLegacyAgentId && agentId === config.multicaLegacyAgentId) {
    return true;
  }
  if (config.multicaAllowedAssigneeIds?.includes(agentId)) return true;
  return false;
}

function ownsScopedIssue(config: OutputReplyConfig, issue: ScopedIssue): boolean {
  if (
    issue.workspace_id !== config.multicaWorkspaceId ||
    issue.project_id !== config.multicaProjectId
  ) {
    return false;
  }
  const target = assignee(config);
  if (issue.assignee_type === target.type && issue.assignee_id === target.id) {
    return true;
  }
  if (
    target.type === "squad" &&
    config.multicaLegacyAgentId &&
    config.multicaThreadScopeId === config.multicaLegacyAgentId &&
    issue.assignee_type === "agent" &&
    issue.assignee_id === config.multicaLegacyAgentId
  ) {
    return true;
  }
  if (
    issue.assignee_type === "agent" &&
    typeof issue.assignee_id === "string" &&
    config.multicaAllowedAssigneeIds?.includes(issue.assignee_id)
  ) {
    return true;
  }
  return false;
}

function outputReplyScope(config: OutputReplyConfig): string {
  return digest(
    `${config.multicaWorkspaceId}:${config.multicaProjectId}:${threadScopeId(config)}`,
  );
}

export function outputReplyKey(config: OutputReplyConfig, ref: RunRef): string {
  return `relay:${outputReplyScope(config)}:output_reply:${ref.taskId}`;
}

export function verifyMulticaHookSignature(
  raw: string,
  headers: Headers,
  config: OutputReplyConfig,
  now = Date.now(),
): boolean {
  const ts = headers.get("x-multica-timestamp") ?? "";
  if (
    !/^\d+$/u.test(ts) ||
    Math.abs(now / 1000 - Number(ts)) > 300 ||
    headers.get("x-multica-plugin-installation") !== config.pluginInstallationId
  ) {
    return false;
  }
  const expected =
    "v1=" +
    createHmac(
      "sha256",
      Buffer.from(config.pluginSigningSecret.slice(6), "hex"),
    )
      .update(`${ts}.${raw}`)
      .digest("hex");
  return safeEqual(headers.get("x-multica-signature") ?? "", expected);
}

async function readScopedIssueAndRuns(
  config: OutputReplyConfig,
  ref: RunRef,
  fetchImpl: typeof fetch,
) {
  const get = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(config.multicaApiBaseUrl + path, {
      headers: {
        authorization: `Bearer ${config.multicaApiToken}`,
        "x-workspace-id": config.multicaWorkspaceId,
      },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error("output_reply_multica_unavailable");
    return response.json();
  };

  const [issueRaw, runsRaw] = await Promise.all([
    get(`/api/issues/${encodeURIComponent(ref.issueId)}`),
    get(`/api/issues/${encodeURIComponent(ref.issueId)}/task-runs`),
  ]);

  if (!isRecord(issueRaw) || !Array.isArray(runsRaw)) {
    throw new Error("output_reply_scope_mismatch");
  }
  const issue = issueRaw as unknown as ScopedIssue;
  if (
    issue.id !== ref.issueId ||
    !ownsScopedIssue(config, issue) ||
    typeof issue.description !== "string"
  ) {
    throw new Error("output_reply_scope_mismatch");
  }

  const runs = runsRaw.filter(isRecord) as unknown as ExtendedRun[];
  const matchedRuns = runs.filter((r) => r.id === ref.taskId);
  const run = matchedRuns[0];
  if (
    matchedRuns.length !== 1 ||
    !run ||
    run.issue_id !== ref.issueId ||
    run.workspace_id !== config.multicaWorkspaceId ||
    !matchesTargetAgent(config, run.agent_id) ||
    typeof run.status !== "string"
  ) {
    throw new Error("output_reply_scope_mismatch");
  }

  const event = readTaskMessage(issue.description);
  const scope = outputReplyScope(config);
  const threadHash = digest(`${event.teamId}:${event.channelId}:${event.threadTs}`);
  if (
    !issue.description.startsWith(`<!-- relay-thread:${scope}:${threadHash} -->\n`) ||
    event.teamId !== config.teamId ||
    (!config.allowAllChannels && !config.allowedChannelIds.has(event.channelId)) ||
    config.blockedChannelIds.has(event.channelId)
  ) {
    throw new Error("output_reply_scope_mismatch");
  }

  return { issue, run, runs, event, threadStateKey: `relay:${scope}:thread:${threadHash}` };
}

async function readRunLogStats(
  config: OutputReplyConfig,
  ref: RunRef,
  fetchImpl: typeof fetch,
): Promise<RunLogStats> {
  try {
    const response = await fetchImpl(
      `${config.multicaApiBaseUrl}/api/tasks/${encodeURIComponent(ref.taskId)}/messages`,
      {
        headers: {
          authorization: `Bearer ${config.multicaApiToken}`,
          "x-workspace-id": config.multicaWorkspaceId,
        },
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok || !response.body) {
      return { alreadySentViaTool: false };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 4 * 1024 * 1024) {
        await reader.cancel().catch(() => {});
        return { alreadySentViaTool: false };
      }
      chunks.push(value);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return summarizeRunLogStats(parsed, ref);
  } catch {
    return { alreadySentViaTool: false };
  }
}

function parseOptionalThreadState(raw: string | null): ThreadState | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as ThreadState | null;
    if (parsed && parsed.version === 2) return parsed;
  } catch {
    // 忽略损坏的辅助缓存，继续按 issue.description 中可信事件兜底。
  }
  return undefined;
}

export async function processOutputReply(
  ref: RunRef,
  eventType: MulticaTaskEventType,
  config: OutputReplyConfig,
  store: ThreadStore,
  fetchImpl: typeof fetch = fetch,
  options: { randomIndex?: (length: number) => number; now?: Date } = {},
): Promise<OutputReplyProcessResult> {
  const key = outputReplyKey(config, ref);
  const doneRaw = await store.get(key + ":done");
  if (doneRaw) return { action: "duplicate" };

  const attemptOwner = randomUUID();
  const claimed = await store.setIfAbsent(
    key + ":attempt",
    attemptOwner,
    STATE_TTL_SECONDS,
  );
  if (!claimed) return { action: "duplicate" };

  const { issue, run, runs, event, threadStateKey } =
    await readScopedIssueAndRuns(config, ref, fetchImpl);
  const threadState = parseOptionalThreadState(await store.get(threadStateKey));

  const hasOtherActiveRun = runs.some(
    (candidate) => candidate.id !== ref.taskId && isActiveRun(candidate),
  );
  const reactionTargets = [
    ...(threadState?.reactionMessages ?? []),
    event.messageTs,
  ];
  const cleanupReactionsIfIdle = async (): Promise<number> => {
    if (hasOtherActiveRun || !config.slackReactionToken || !config.slackReactionName) {
      return 0;
    }
    const cleaned = await clearTriggerMessageReactions(
      config.slackReactionToken,
      config.slackReactionName,
      event.channelId,
      reactionTargets,
      fetchImpl,
    );
    return cleaned.cleared.length;
  };

  const isThreadCancelling = Boolean(
    threadState?.cancellation && threadState.cancellation.phase !== "done",
  );
  if (run.status === "cancelled" || isThreadCancelling) {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "cancelled_skipped",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  if (eventType === "task.failed" || run.status === "failed") {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "failed_cleaned",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  if (run.status !== "completed") {
    // 终态尚未可读时释放单次锁，允许后续回调接力；进入发送阶段后永不释放，保证至多发一次。
    await store.releaseIfOwner(key + ":attempt", attemptOwner);
    return { action: "skipped_not_terminal" };
  }

  const rawOutput =
    isRecord(run.result) && typeof run.result.output === "string"
      ? run.result.output
      : "";
  const extraPrUrl =
    isRecord(run.result) && typeof run.result.pr_url === "string"
      ? run.result.pr_url
      : undefined;

  const directives = parseOutputDirectives(rawOutput, extraPrUrl);

  if (directives.mode === "silent") {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "silent_cleaned",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  if (directives.mode === "already_sent") {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "skipped_already_sent_directive",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  if (!directives.bodyMarkdown) {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "skipped_empty_output",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  const runStartedAtMs =
    run.started_at && Number.isFinite(Date.parse(run.started_at))
      ? Date.parse(run.started_at)
      : undefined;
  const latestTriggerTs = threadState?.lastMessageTs ?? event.messageTs;

  // 并发拉取运行日志统计与 Slack 身份，减少后台总耗时。
  const [logStats, ownUserId] = await Promise.all([
    readRunLogStats(config, ref, fetchImpl),
    lookupSlackReplyUserId(config.slackReplyToken, fetchImpl),
  ]);

  if (logStats.alreadySentViaTool) {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "skipped_already_replied",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  const alreadyRepliedInThread = await hasRecentOwnFooterReplyInThread(
    config.slackReplyReadToken,
    event.channelId,
    event.threadTs,
    runStartedAtMs,
    latestTriggerTs,
    ownUserId,
    fetchImpl,
  );
  if (alreadyRepliedInThread) {
    const reactionsCleared = await cleanupReactionsIfIdle();
    const res: OutputReplyProcessResult = {
      action: "skipped_already_replied",
      reactionsCleared,
    };
    await store.set(key + ":done", JSON.stringify(res), STATE_TTL_SECONDS);
    return res;
  }

  const issueIdentifier =
    typeof issue.identifier === "string" && issue.identifier.trim()
      ? issue.identifier.trim()
      : undefined;
  const issueUrl =
    issueIdentifier && config.multicaWorkspaceSlug
      ? `${config.multicaAppUrl}/${config.multicaWorkspaceSlug}/issues/${ref.issueId}`
      : undefined;

  const footer = buildOutputReplyFooter({
    durationSeconds: computeDurationSeconds(run.started_at, run.completed_at),
    hasModel: true,
    note: directives.note,
    issueIdentifier,
    issueUrl,
    prs: directives.prs,
    branches: directives.branches,
    now: options.now,
    randomIndex: options.randomIndex,
  });

  const posted = await postCompiledReplyToSlack(
    config.slackReplyToken,
    event.channelId,
    event.threadTs,
    directives.bodyMarkdown,
    {
      footerBlocks: footer.contextBlocks,
      footerFallbackLines: footer.fallbackLines,
    },
    fetchImpl,
  );

  const reactionsCleared = await cleanupReactionsIfIdle();
  const result: OutputReplyProcessResult = {
    action: "replied",
    messageTs: posted.postedTs[0],
    chunkCount: posted.postedTs.length,
    degradedToPlainText: posted.degradedToPlainText,
    reactionsCleared,
    ...(posted.warnings.length > 0 ? { warnings: posted.warnings } : {}),
  };
  await store.set(key + ":done", JSON.stringify(result), STATE_TTL_SECONDS);
  return result;
}

export async function acceptMulticaEvent(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  scheduleBackground: BackgroundScheduler = waitUntil,
): Promise<Response> {
  const startedAt = Date.now();
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  let config: OutputReplyConfig;
  try {
    config = loadOutputReplyConfig(env);
  } catch (error) {
    const disabled =
      error instanceof Error && error.message === "output_reply_disabled";
    return json(
      { error: disabled ? "output_reply_disabled" : "output_reply_not_configured" },
      disabled ? 404 : 500,
    );
  }

  let raw: string;
  try {
    raw = await readBody(request);
  } catch {
    return json({ error: "body_too_large" }, 413);
  }

  if (!verifyMulticaHookSignature(raw, request.headers, config)) {
    return json({ error: "invalid_multica_signature" }, 401);
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_multica_event" }, 400);
  }

  if (
    !isRecord(body) ||
    body.version !== 1 ||
    body.installation_id !== config.pluginInstallationId ||
    body.workspace_id !== config.multicaWorkspaceId ||
    body.hook_key !== config.pluginHookKey ||
    body.trigger !== "event"
  ) {
    return json({ error: "invalid_multica_event" }, 400);
  }

  const eventType = String(body.event_type);
  if (eventType !== "task.completed" && eventType !== "task.failed") {
    return json({ action: "ignored" });
  }

  if (!isRecord(body.input) || !matchesTargetAgent(config, body.input.agent_id)) {
    return json({ action: "ignored" });
  }

  if (
    !isUuid(body.issue_id) ||
    !isUuid(body.input.task_id) ||
    body.input.issue_id !== body.issue_id
  ) {
    return json({ error: "invalid_multica_event" }, 400);
  }

  const ref: RunRef = {
    version: 1,
    issueId: body.issue_id,
    taskId: body.input.task_id,
  };

  // 所有外部网络调用都在 waitUntil 后台执行，Hook HTTP 请求立即返回 200。
  scheduleBackground(
    (async () => {
      const deadline = AbortSignal.timeout(45_000);
      const boundedFetch: typeof fetch = (input, init = {}) => {
        deadline.throwIfAborted();
        return fetchImpl(input, {
          ...init,
          signal: init.signal
            ? AbortSignal.any([deadline, init.signal])
            : deadline,
        });
      };
      const store = new UpstashThreadStore(
        config.kvRestApiUrl,
        config.kvRestApiToken,
        boundedFetch,
      );
      try {
        const result = await processOutputReply(
          ref,
          eventType,
          config,
          store,
          boundedFetch,
        );
        console.info("relay_output_reply_worker", {
          ...ref,
          eventType,
          ...result,
        });
      } catch (error) {
        const reason =
          error instanceof Error && /^output_reply_[a-z_]+$/u.test(error.message)
            ? error.message
            : "output_reply_unavailable";
        console.warn("relay_output_reply_worker", {
          ...ref,
          eventType,
          action: "failed",
          reason,
        });
      }
    })(),
  );

  console.info("relay_output_reply_http", {
    status: 200,
    eventType,
    durationMs: Date.now() - startedAt,
  });
  return json({ action: "accepted" });
}
