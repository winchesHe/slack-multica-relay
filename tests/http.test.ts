import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SlackThreadEvent } from "../src/thread-router.js";
import { acceptSlack, consumeQueue } from "../src/http.js";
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
