import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlackThreadEvent } from "../src/thread-router.js";
import { acceptForwardedSlack, acceptSlack, consumeQueue } from "../src/http.js";
import { signForwardPayload } from "../src/signature.js";
import { env, fixture, reply } from "./fixtures/extra-routes.js";
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = vi.fn().mockResolvedValue(true); } }));
afterEach(() => vi.restoreAllMocks());
function request(event: SlackThreadEvent = reply) {
  return new Request(env.RELAY_CONSUMER_URL, { method: "POST", body: JSON.stringify(event) });
}
describe("消费端 A2 路由与重试", () => {
  it("真实消费链路选择次级 Issue，并对探测与写请求应用有界 signal", async () => {
    const f = fixture(); f.issues.push(f.bound);
    const response = await consumeQueue(request(), env, f.fetcher);
    expect(await response.json()).toMatchObject({ action: "comment_persisted", routeId: "dorea", issueId: "lab-issue" });
    expect(f.calls.filter((call) => call.workspace).every((call) => call.workspace === "lab" && !!call.signal)).toBe(true);
  });
  it.each(["5xx", "timeout", "network", "redis"])("探测 %s 返回可重试 503，绝不触碰主路由", async (kind) => {
    const f = fixture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher: typeof fetch = async (input, init) => {
      if ((kind === "redis" && String(input) === env.KV_REST_API_URL) || String(input).includes("/search?")) {
        if (kind === "5xx" || kind === "redis") return Response.json({}, { status: 503 });
        throw kind === "timeout" ? new DOMException("test", "TimeoutError") : new TypeError("network");
      }
      return f.fetcher(input, init);
    };
    const response = await consumeQueue(request(), env, fetcher);
    expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ retryable: true });
    expect(f.calls.some((call) => call.workspace === "grm")).toBe(false);
    expect(f.issues).toHaveLength(0);
  });
  it("次级配置不放宽 Slack 频道与取消发送者准入", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await consumeQueue(request(), { ...env, SLACK_BLOCKED_CHANNEL_IDS: reply.channelId }, fetcher);
    expect(await response.json()).toMatchObject({ action: "ignored", reason: "policy_changed" });
    const cancel = await consumeQueue(request({ ...reply, senderUserId: "U2", text: "<@U1> cancel", operation: "cancel" }), env, fetcher);
    expect(await cancel.json()).toMatchObject({ action: "ignored", reason: "cancel_not_allowed" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

function signedSlackRequest(payload: unknown): Request {
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", env.SLACK_SIGNING_SECRET).update(`v0:${ts}:${raw}`).digest("hex")}`;
  return new Request("https://relay.test/api/slack/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    body: raw,
  });
}

describe("入站与消费端 mention 并集语义", () => {
  it("目标只在 text、blocks 只 @ 别人时仍经 acceptSlack 入队并在 consumeQueue 派发", async () => {
    const f = fixture();
    f.issues.push(f.bound);
    const queued: SlackThreadEvent[] = [];
    const queueEnv = { ...env, QSTASH_URL: "https://qstash.test" };
    const ingressFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U1", is_bot: false } });
      }
      if (url.startsWith("https://qstash.test/v2/publish/")) {
        queued.push(JSON.parse(String(init?.body)) as SlackThreadEvent);
        return Response.json({ messageId: "msg_1" });
      }
      throw new Error(`unexpected ingress fetch: ${url}`);
    };

    const accepted = await acceptSlack(
      signedSlackRequest({
        type: "event_callback",
        team_id: "T1",
        event: {
          type: "message",
          channel: reply.channelId,
          ts: reply.messageTs,
          thread_ts: reply.threadTs,
          user: "U1",
          text: "<@U1> 请看",
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: "<@U9> 请看" } },
          ],
        },
      }),
      queueEnv,
      ingressFetch,
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ action: "accepted", queueMessageId: "msg_1" });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      mention: { type: "user", id: "U1" },
      text: "<@U9> 请看",
      operation: "dispatch",
    });

    const consumed = await consumeQueue(request(queued[0]!), env, f.fetcher);
    expect(await consumed.json()).toMatchObject({
      action: "comment_persisted",
      routeId: "dorea",
      issueId: "lab-issue",
    });
  });

  it("目标只在 text 时：blocks 仅写 cancel 识别为取消，blocks 含他人 @ 时不误判为取消", async () => {
    const queued: SlackThreadEvent[] = [];
    const queueEnv = { ...env, QSTASH_URL: "https://qstash.test" };
    const ingressFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U1", is_bot: false } });
      }
      if (url.startsWith("https://qstash.test/v2/publish/")) {
        queued.push(JSON.parse(String(init?.body)) as SlackThreadEvent);
        return Response.json({ messageId: `msg_${queued.length}` });
      }
      throw new Error(`unexpected ingress fetch: ${url}`);
    };

    const resCancel = await acceptSlack(
      signedSlackRequest({
        type: "event_callback",
        team_id: "T1",
        event: {
          type: "message",
          channel: reply.channelId,
          ts: "103.000001",
          thread_ts: reply.threadTs,
          user: "U1",
          text: "<@U1> cancel",
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "cancel" } }],
        },
      }),
      queueEnv,
      ingressFetch,
    );
    expect(await resCancel.json()).toMatchObject({ action: "accepted" });
    expect(queued[0]?.operation).toBe("cancel");

    const resOther = await acceptSlack(
      signedSlackRequest({
        type: "event_callback",
        team_id: "T1",
        event: {
          type: "message",
          channel: reply.channelId,
          ts: "104.000001",
          thread_ts: reply.threadTs,
          user: "U1",
          text: "<@U1> cancel",
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "<@U9> cancel" } }],
        },
      }),
      queueEnv,
      ingressFetch,
    );
    expect(await resOther.json()).toMatchObject({ action: "accepted" });
    expect(queued[1]?.operation).toBe("dispatch");
  });
});

const FORWARD_SECRET = "xiaowin-forward-secret";
const FORWARD_TARGET_ID = "U0CMW74KAV8";

const forwardEnv: NodeJS.ProcessEnv = {
  ...env,
  QSTASH_URL: "https://qstash.test",
  XIAOWIN_RELAY_FORWARD_SECRET: FORWARD_SECRET,
  SLACK_FORWARDED_TARGET_USER_IDS: FORWARD_TARGET_ID,
};

function signedForwardRequest(
  payload: unknown,
  options?: { secret?: string; timestamp?: string; signature?: string; rawBody?: string },
): Request {
  const raw = options?.rawBody ?? JSON.stringify(payload);
  const ts = options?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const sig =
    options?.signature ??
    signForwardPayload(raw, ts, options?.secret ?? FORWARD_SECRET);
  return new Request("https://relay.test/api/slack/forward", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-xiaowin-timestamp": ts,
      "x-xiaowin-signature": sig,
    },
    body: raw,
  });
}

describe("内部转发入口 /api/slack/forward 与分流语义", () => {
  it("未配转发密钥或目标用户 ID 时返回 404", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const payload: SlackThreadEvent = {
      ...reply,
      senderUserId: "U2",
      text: "小 win 帮我查一下",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };

    const noSecret = await acceptForwardedSlack(
      signedForwardRequest(payload),
      { ...env, SLACK_FORWARDED_TARGET_USER_IDS: FORWARD_TARGET_ID },
      fetcher,
    );
    expect(noSecret.status).toBe(404);
    expect(await noSecret.json()).toEqual({ error: "forward_not_enabled" });

    const noTargets = await acceptForwardedSlack(
      signedForwardRequest(payload),
      { ...env, XIAOWIN_RELAY_FORWARD_SECRET: FORWARD_SECRET },
      fetcher,
    );
    expect(noTargets.status).toBe(404);
    expect(await noTargets.json()).toEqual({ error: "forward_not_enabled" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("错误签名与过期时间戳返回 401", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>();
    const payload: SlackThreadEvent = {
      ...reply,
      senderUserId: "U2",
      text: "小 win 帮我查一下",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };

    const badSig = await acceptForwardedSlack(
      signedForwardRequest(payload, { secret: "wrong-secret" }),
      forwardEnv,
      fetcher,
    );
    expect(badSig.status).toBe(401);
    expect(await badSig.json()).toEqual({ error: "invalid_forward_signature" });

    const staleTs = String(Math.floor(Date.now() / 1000) - 301);
    const expired = await acceptForwardedSlack(
      signedForwardRequest(payload, { timestamp: staleTs }),
      forwardEnv,
      fetcher,
    );
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "invalid_forward_signature" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("合法转发纯文字小 win 入队，且同消息与 /api/slack/events 共享完全一致的去重 ID", async () => {
    const published: Array<{ dedupId: string | null; flowKey: string | null; body: SlackThreadEvent }> = [];
    const ingressFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U2", is_bot: false } });
      }
      if (url.startsWith("https://qstash.test/v2/publish/")) {
        const headers = new Headers(init?.headers);
        published.push({
          dedupId: headers.get("Upstash-Deduplication-Id"),
          flowKey: headers.get("Upstash-Flow-Control-Key"),
          body: JSON.parse(String(init?.body)) as SlackThreadEvent,
        });
        return Response.json({ messageId: `msg_${published.length}` });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const forwardPayload: SlackThreadEvent = {
      teamId: "T1",
      channelId: reply.channelId,
      messageTs: "105.000001",
      threadTs: reply.threadTs,
      senderUserId: "U2",
      text: "小 win 帮我看看这条告警",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };
    const forwardedRes = await acceptForwardedSlack(
      signedForwardRequest(forwardPayload),
      forwardEnv,
      ingressFetch,
    );
    expect(forwardedRes.status).toBe(200);
    expect(await forwardedRes.json()).toEqual({
      action: "accepted",
      queueMessageId: "msg_1",
    });

    const eventsRes = await acceptSlack(
      signedSlackRequest({
        type: "event_callback",
        team_id: "T1",
        event: {
          type: "message",
          channel: reply.channelId,
          ts: "105.000001",
          thread_ts: reply.threadTs,
          user: "U2",
          text: `<@U1> <@${FORWARD_TARGET_ID}> 帮我看看这条告警`,
        },
      }),
      forwardEnv,
      ingressFetch,
    );
    expect(eventsRes.status).toBe(200);
    expect(await eventsRes.json()).toEqual({
      action: "accepted",
      queueMessageId: "msg_2",
    });

    expect(published).toHaveLength(2);
    expect(published[0]!.dedupId).toBeTruthy();
    expect(published[0]!.dedupId).toBe(published[1]!.dedupId);
    expect(published[0]!.flowKey).toBe(published[1]!.flowKey);
    expect(published[0]!.body).toMatchObject({
      text: "小 win 帮我看看这条告警",
      mention: { type: "user", id: FORWARD_TARGET_ID },
      operation: "dispatch",
    });
  });

  it("Bot author 被拦为 bot_author，频道或发送者黑名单被拦为 not_allowed", async () => {
    const payload: SlackThreadEvent = {
      ...reply,
      senderUserId: "U2",
      text: "小 win 检查",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };

    const botFetch: typeof fetch = async (input) => {
      if (String(input).includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U2", is_bot: true } });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    };
    const botRes = await acceptForwardedSlack(
      signedForwardRequest(payload),
      forwardEnv,
      botFetch,
    );
    expect(botRes.status).toBe(200);
    expect(await botRes.json()).toEqual({ action: "ignored", reason: "bot_author" });

    const noopFetch = vi.fn<typeof fetch>();
    const blockedChannel = await acceptForwardedSlack(
      signedForwardRequest(payload),
      { ...forwardEnv, SLACK_BLOCKED_CHANNEL_IDS: reply.channelId },
      noopFetch,
    );
    expect(await blockedChannel.json()).toEqual({ action: "ignored", reason: "not_allowed" });

    const blockedSender = await acceptForwardedSlack(
      signedForwardRequest(payload),
      { ...forwardEnv, SLACK_BLOCKED_SENDER_IDS: "U2" },
      noopFetch,
    );
    expect(await blockedSender.json()).toEqual({ action: "ignored", reason: "not_allowed" });
    expect(noopFetch).not.toHaveBeenCalled();
  });

  it("/api/slack/events 忽略仅配置在 SLACK_FORWARDED_TARGET_USER_IDS 的目标（零双响）", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const response = await acceptSlack(
      signedSlackRequest({
        type: "event_callback",
        team_id: "T1",
        event: {
          type: "message",
          channel: reply.channelId,
          ts: "106.000001",
          thread_ts: reply.threadTs,
          user: "U1",
          text: `<@${FORWARD_TARGET_ID}> 帮我看下`,
        },
      }),
      forwardEnv,
      fetcher,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      action: "ignored",
      reason: "not_addressed",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("consumeQueue 放行 forwardedTargetUserIds 的纯文字转发事件，不被 policy_changed 丢弃", async () => {
    const f = fixture();
    f.issues.push(f.bound);
    const forwardedEvent: SlackThreadEvent = {
      ...reply,
      messageTs: "107.000001",
      senderUserId: "U2",
      text: "小 win 继续推进方案 A",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };

    const consumed = await consumeQueue(
      request(forwardedEvent),
      forwardEnv,
      f.fetcher,
    );
    expect(consumed.status).toBe(200);
    expect(await consumed.json()).toMatchObject({
      action: "comment_persisted",
      routeId: "dorea",
      issueId: "lab-issue",
    });

    const removedTarget = await consumeQueue(
      request(forwardedEvent),
      env,
      vi.fn<typeof fetch>(),
    );
    expect(await removedTarget.json()).toEqual({
      action: "ignored",
      reason: "policy_changed",
    });
  });

  it("转发入口正确校验取消命令权限、非 POST / 非法载荷与作者查询失败", async () => {
    const noopFetch = vi.fn<typeof fetch>();
    expect(
      (await acceptForwardedSlack(new Request("https://relay.test/api/slack/forward"), forwardEnv, noopFetch)).status,
    ).toBe(405);

    const badJson = await acceptForwardedSlack(
      signedForwardRequest(null, { rawBody: "{" }),
      forwardEnv,
      noopFetch,
    );
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "invalid_json" });

    const badEvent = await acceptForwardedSlack(
      signedForwardRequest({ teamId: "T1" }),
      forwardEnv,
      noopFetch,
    );
    expect(badEvent.status).toBe(400);
    expect(await badEvent.json()).toEqual({ error: "invalid_event" });

    const nonControllerCancel = await acceptForwardedSlack(
      signedForwardRequest({
        ...reply,
        senderUserId: "U2",
        text: `<@${FORWARD_TARGET_ID}> cancel`,
        mention: { type: "user", id: FORWARD_TARGET_ID },
      }),
      forwardEnv,
      noopFetch,
    );
    expect(await nonControllerCancel.json()).toEqual({
      action: "ignored",
      reason: "cancel_not_allowed",
    });
    expect(noopFetch).not.toHaveBeenCalled();

    const queued: SlackThreadEvent[] = [];
    const controllerFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U1", is_bot: false } });
      }
      if (url.startsWith("https://qstash.test/v2/publish/")) {
        queued.push(JSON.parse(String(init?.body)) as SlackThreadEvent);
        return Response.json({ messageId: "msg_cancel" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    const controllerCancel = await acceptForwardedSlack(
      signedForwardRequest({
        ...reply,
        senderUserId: "U1",
        text: `<@${FORWARD_TARGET_ID}> cancel`,
        mention: { type: "user", id: FORWARD_TARGET_ID },
      }),
      forwardEnv,
      controllerFetch,
    );
    expect(await controllerCancel.json()).toEqual({
      action: "accepted",
      queueMessageId: "msg_cancel",
    });
    expect(queued[0]?.operation).toBe("cancel");

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failedAuthor = await acceptForwardedSlack(
      signedForwardRequest({
        ...reply,
        senderUserId: "U2",
        text: "小 win 查日志",
        mention: { type: "user", id: FORWARD_TARGET_ID },
      }),
      forwardEnv,
      async () => Response.json({ ok: false, error: "internal_error" }),
    );
    expect(failedAuthor.status).toBe(503);
    expect(await failedAuthor.json()).toEqual({
      error: "author_unavailable",
      retryable: true,
    });
  });

  it("零盲信防回声：拦截 blocks 签名块、metadata 投递标记与纯文本自有标记/脚标，且绝不触发上游查询或入队", async () => {
    const noopFetch = vi.fn<typeof fetch>();
    const hex64 = "a".repeat(64);
    const base: SlackThreadEvent = {
      ...reply,
      messageTs: "108.000001",
      senderUserId: "U1",
      text: "小 win 排查完成",
      mention: { type: "user", id: FORWARD_TARGET_ID },
    };

    // (a) 带 blocks 签名块（relay-progress / relay-delivery / xiaowin-delivery-*）
    const progressRes = await acceptForwardedSlack(
      signedForwardRequest({
        ...base,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "处理中..." } },
          { type: "context", block_id: `relay-progress-${hex64}`, elements: [] },
        ],
      }),
      forwardEnv,
      noopFetch,
    );
    expect(progressRes.status).toBe(200);
    expect(await progressRes.json()).toEqual({ action: "ignored", reason: "relay_progress" });

    for (const blocks of [
      [
        { type: "section", text: { type: "mrkdwn", text: "已处理完成" } },
        { type: "context", block_id: `relay-delivery-${hex64}`, elements: [] },
      ],
      [
        { type: "markdown", text: "小 win 已完成代发" },
        { type: "context", block_id: "xiaowin-delivery-msg_9f8a7b", elements: [] },
      ],
      [
        { type: "markdown", text: "正文不含标记" },
        {
          type: "context",
          elements: [
            { type: "mrkdwn", text: ":agent_time: 1分55秒 · 小 win :xiaowin-beam_1:" },
          ],
        },
      ],
    ]) {
      const res = await acceptForwardedSlack(
        signedForwardRequest({ ...base, blocks }),
        forwardEnv,
        noopFetch,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ action: "ignored", reason: "relay_reply" });
    }

    // (b) 带 metadata 自有机器投递事件
    const metadataRes = await acceptForwardedSlack(
      signedForwardRequest({
        ...base,
        metadata: {
          event_type: "xiaowin_machine_delivery",
          event_payload: { source: "xiaowin-gateway" },
        },
      }),
      forwardEnv,
      noopFetch,
    );
    expect(metadataRes.status).toBe(200);
    expect(await metadataRes.json()).toEqual({ action: "ignored", reason: "relay_reply" });

    // (c) 不带 blocks/metadata 的纯文本转发：命中 OWN_REPLY_MARKERS 或标准脚标
    for (const text of [
      "排查完成，请查看 :xiaowin-beam_1:",
      "已完成 :xiaowin-fly_1: :agent_multica_muted:",
      "收到，由 win's bot 代发",
      "排查完成，已修复。\n\n耗时 1分55秒 · 小 win · 查清账单空项并核完 PR · GRM-2297 https://multica.devops.moego.dev/grm/issues/1",
      "结论已更新\n耗时 12秒 · 小 win",
    ]) {
      const res = await acceptForwardedSlack(
        signedForwardRequest({ ...base, text }),
        forwardEnv,
        noopFetch,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ action: "ignored", reason: "relay_reply" });
    }

    // 非法类型的 blocks / metadata 返回 400 invalid_event
    const badBlocks = await acceptForwardedSlack(
      signedForwardRequest({ ...base, blocks: "not-an-array" }),
      forwardEnv,
      noopFetch,
    );
    expect(badBlocks.status).toBe(400);
    expect(await badBlocks.json()).toEqual({ error: "invalid_event" });

    const badMeta = await acceptForwardedSlack(
      signedForwardRequest({ ...base, metadata: ["not-an-object"] }),
      forwardEnv,
      noopFetch,
    );
    expect(badMeta.status).toBe(400);
    expect(await badMeta.json()).toEqual({ error: "invalid_event" });

    expect(noopFetch).not.toHaveBeenCalled();
  });

  it("零误杀：普通同事唤起小 win 或在代码块中讨论标记/脚标正常放行，且不向队列透传 blocks/metadata", async () => {
    const queued: Record<string, unknown>[] = [];
    const ingressFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("users.info")) {
        return Response.json({ ok: true, user: { id: "U2", is_bot: false } });
      }
      if (url.startsWith("https://qstash.test/v2/publish/")) {
        queued.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ messageId: `msg_${queued.length}` });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const cases: Array<Record<string, unknown>> = [
      {
        ...reply,
        messageTs: "109.000001",
        senderUserId: "U2",
        text: "小 win 帮我查一下这个报错为什么耗时 1分55秒",
        mention: { type: "user", id: FORWARD_TARGET_ID },
      },
      {
        ...reply,
        messageTs: "109.000002",
        senderUserId: "U2",
        text: "小 win 看下 `:xiaowin-beam_1:` 和 `耗时 1分55秒 · 小 win ·` 怎么防回声",
        mention: { type: "user", id: FORWARD_TARGET_ID },
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "小 win 看下 " },
                  { type: "text", text: ":xiaowin-beam_1:", style: { code: true } },
                ],
              },
            ],
          },
        ],
        metadata: { event_type: "human_discussion" },
      },
      {
        ...reply,
        messageTs: "109.000003",
        senderUserId: "U2",
        text: "小 win 帮我分析这段回复日志：\n```\n已完成\n耗时 1分55秒 · 小 win · 查清账单\n:xiaowin-beam_1:\n```",
        mention: { type: "user", id: FORWARD_TARGET_ID },
        blocks: null,
        metadata: null,
      },
    ];

    for (const payload of cases) {
      const res = await acceptForwardedSlack(
        signedForwardRequest(payload),
        forwardEnv,
        ingressFetch,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ action: "accepted" });
    }

    expect(queued).toHaveLength(3);
    for (const item of queued) {
      expect(item).not.toHaveProperty("blocks");
      expect(item).not.toHaveProperty("metadata");
    }
  });
});
