import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadOutputReplyConfig } from "../src/output-reply-config.js";
import {
  buildOutputReplyFooter,
  parseOutputDirectives,
  summarizeRunLogStats,
} from "../src/output-reply-directives.js";
import {
  acceptMulticaEvent,
  processOutputReply,
  verifyMulticaHookSignature,
} from "../src/output-reply.js";
import { validateSlackBlocks, type SlackBlock } from "../src/slack-rich-text.js";
import { formatTaskDescription } from "../src/task-presentation.js";
import { digest, type SlackThreadEvent } from "../src/thread-router.js";
import { MemoryThreadStore } from "../src/thread-store.js";

const SECRET = `whsec_${"ab".repeat(32)}`;
const INSTALL_ID = "44353b2a-7501-41d8-a980-154754aa708d";
const WORKSPACE_ID = "1b6d114a-8407-4ba8-adea-d31209caabe5";
const PROJECT_ID = "16a6ffd5-7d32-4a04-a0a8-b7a3acca0df6";
const AGENT_ID = "424ff38a-c928-4346-9b77-f6c704d91236";
const ISSUE_ID = "01a23600-794e-7cfd-8672-666645e425e8";
const TASK_ID = "01a23600-796c-71ee-9b93-d51ed8937a7b";

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    SLACK_SIGNING_SECRET: "slack-signing-secret",
    SLACK_TEAM_ID: "T011CF3CMJN",
    SLACK_TARGET_USER_IDS: "U06GM8PAFEX",
    SLACK_ALLOWED_CHANNEL_IDS: "C0B0DSCRBKM",
    SLACK_USER_TOKEN: "xoxp-user-token",
    SLACK_REACTION_NAME: "lark_onesecond",
    MULTICA_API_BASE_URL: "https://multica.devops.moego.dev",
    MULTICA_API_TOKEN: "mc-api-token",
    MULTICA_WORKSPACE_ID: WORKSPACE_ID,
    MULTICA_PROJECT_ID: PROJECT_ID,
    MULTICA_ASSIGNEE_TYPE: "agent",
    MULTICA_ASSIGNEE_ID: AGENT_ID,
    KV_REST_API_URL: "https://kv.example.com",
    KV_REST_API_TOKEN: "kv-token",
    QSTASH_TOKEN: "qstash-token",
    QSTASH_CURRENT_SIGNING_KEY: "sig-curr",
    QSTASH_NEXT_SIGNING_KEY: "sig-next",
    RELAY_CONSUMER_URL: "https://relay.example.com/api/queue/consume",
    OUTPUT_REPLY_ENABLED: "true",
    MULTICA_PLUGIN_INSTALLATION_ID: INSTALL_ID,
    MULTICA_PLUGIN_SIGNING_SECRET: SECRET,
    MULTICA_WORKSPACE_SLUG: "grm",
    ...overrides,
  };
}

function makeSignedRequest(
  payload: unknown,
  secret = SECRET,
  timestampSec = Math.floor(Date.now() / 1000),
  installationId = INSTALL_ID,
): Request {
  const raw = JSON.stringify(payload);
  const sig =
    "v1=" +
    createHmac("sha256", Buffer.from(secret.slice(6), "hex"))
      .update(`${timestampSec}.${raw}`)
      .digest("hex");
  return new Request("https://relay.example.com/api/multica/events", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-multica-timestamp": String(timestampSec),
      "x-multica-plugin-installation": installationId,
      "x-multica-signature": sig,
    },
    body: raw,
  });
}

function buildScopedIssueDescription(event: SlackThreadEvent): {
  description: string;
  threadStateKey: string;
} {
  const scope = digest(`${WORKSPACE_ID}:${PROJECT_ID}:${AGENT_ID}`);
  const threadHash = digest(`${event.teamId}:${event.channelId}:${event.threadTs}`);
  const marker = `<!-- relay-thread:${scope}:${threadHash} -->`;
  return {
    description: formatTaskDescription(event, marker, false),
    threadStateKey: `relay:${scope}:thread:${threadHash}`,
  };
}

const sampleEvent: SlackThreadEvent = {
  teamId: "T011CF3CMJN",
  channelId: "C0B0DSCRBKM",
  messageTs: "1796200000.100000",
  threadTs: "1796200000.100000",
  senderUserId: "U06GM8PAFEX",
  text: "<@U06GM8PAFEX> 帮我看下 PR #132 状态",
  mention: { type: "user", id: "U06GM8PAFEX" },
};

describe("output-reply directives & footer builder", () => {
  it("parses silent, already-sent, note, PR, branch directives (with optional summaries), strips unknown slack comments, and auto-extracts body GitHub PRs", () => {
    const raw = [
      "排查完成：**已修复（分支规则）**导致的问题，示例 `<!-- slack-footer:note 行内代码不剥离 -->`，PR：[relay#132](https://github.com/winchesHe/slack-multica-relay/pull/132)、[moego#3597](https://github.com/MoeGolibrary/moego/pull/3597) 和 [cfg#118](https://github.com/MoeGolibrary/moego-multica-config/pull/118)",
      "```html",
      "<!-- slack-reply:silent -->",
      "https://github.com/ignore/in-code/pull/999",
      "```",
      "<!-- slack-footer:note 审完 3 个 PR 并确认分支规则 -->",
      "<!-- slack-footer:off -->",
      "<!-- slack-footer:pr winchesHe/slack-multica-relay#132:feat/output-as-reply | 新建 PR，补齐单测 -->",
      "<!-- slack-footer:pr MoeGolibrary/moego#3597 | 已 Approve，锁序一致 -->",
      "<!-- slack-footer:branch winchesHe/slack-multica-relay:feat/output-as-reply -->",
      "<!-- slack-footer:branch winchesHe/other:chore/extra | 推送修复提交 -->",
    ].join("\n");

    const parsed = parseOutputDirectives(raw);
    expect(parsed.mode).toBe("reply");
    expect(parsed.note).toBe("审完 3 个 PR 并确认分支规则");
    expect(parsed.bodyMarkdown).toContain("`<!-- slack-footer:note 行内代码不剥离 -->`");
    expect(parsed.bodyMarkdown).toContain("<!-- slack-reply:silent -->");
    expect(parsed.bodyMarkdown).not.toContain("slack-footer:pr");
    expect(parsed.bodyMarkdown).not.toContain("审完 3 个 PR 并确认分支规则");
    expect(parsed.bodyMarkdown).not.toContain("slack-footer:off");
    expect(parsed.prs).toEqual([
      {
        repository: "winchesHe/slack-multica-relay",
        number: 132,
        branch: "feat/output-as-reply",
        summary: "新建 PR，补齐单测",
        url: "https://github.com/winchesHe/slack-multica-relay/pull/132",
      },
      {
        repository: "MoeGolibrary/moego",
        number: 3597,
        summary: "已 Approve，锁序一致",
        url: "https://github.com/MoeGolibrary/moego/pull/3597",
      },
      {
        repository: "MoeGolibrary/moego-multica-config",
        number: 118,
        url: "https://github.com/MoeGolibrary/moego-multica-config/pull/118",
      },
    ]);
    // 同 repo 同 branch 已被 PR 去重，保留独立分支与动作简述
    expect(parsed.branches).toEqual([
      { repository: "winchesHe/other", branch: "chore/extra", summary: "推送修复提交" },
    ]);

    const silent = parseOutputDirectives("内部记录：已静默\n<!-- slack-reply:silent -->");
    expect(silent.mode).toBe("silent");
  });

  it("builds xiaowin footer with daytime/night animation, plain note, Multica link, and GitHub PRs with optional action summary", () => {
    const builtDay = buildOutputReplyFooter({
      durationSeconds: 95,
      hasModel: true,
      note: "审完 4 个 PR 全部 Approve",
      issueIdentifier: "GRM-2360",
      issueUrl: `https://multica.devops.moego.dev/grm/issues/${ISSUE_ID}`,
      prs: [
        {
          repository: "winchesHe/slack-multica-relay",
          number: 132,
          branch: "feat/output-as-reply",
          summary: "新建 PR，补齐单测",
          url: "https://github.com/winchesHe/slack-multica-relay/pull/132",
        },
        {
          repository: "MoeGolibrary/moego",
          number: 3597,
          summary: "已 Approve",
          url: "https://github.com/MoeGolibrary/moego/pull/3597",
        },
      ],
      branches: [
        {
          repository: "winchesHe/other",
          branch: "chore/extra",
          summary: "推送修复提交",
        },
      ],
      now: new Date("2026-12-27T11:00:00+08:00"),
      randomIndex: () => 2,
    });

    expect(builtDay.contextBlocks).toHaveLength(4);
    expect(builtDay.contextBlocks[0]!.elements[0]!.text).toBe(
      `:agent_time: 1分35秒 · 小 win :xiaowin-bug_1::xiaowin-bug_2::xiaowin-bug_3::xiaowin-bug_4: · 审完 4 个 PR 全部 Approve · :agent_multica_muted: <https://multica.devops.moego.dev/grm/issues/${ISSUE_ID}|GRM-2360>`,
    );
    expect(builtDay.contextBlocks[1]!.elements[0]!.text).toBe(
      ":agent_mdi_github: slack-multica-relay · `feat/output-as-reply` · <https://github.com/winchesHe/slack-multica-relay/pull/132|PR #132> · 新建 PR，补齐单测",
    );
    expect(builtDay.contextBlocks[2]!.elements[0]!.text).toBe(
      ":agent_mdi_github: moego · <https://github.com/MoeGolibrary/moego/pull/3597|PR #3597> · 已 Approve",
    );
    expect(builtDay.contextBlocks[3]!.elements[0]!.text).toBe(
      ":agent_mdi_github: other · `chore/extra` · 推送修复提交",
    );
    expect(builtDay.fallbackLines[0]).toBe(
      `耗时 1分35秒 · 小 win · 审完 4 个 PR 全部 Approve · GRM-2360 https://multica.devops.moego.dev/grm/issues/${ISSUE_ID}`,
    );

    const builtNight = buildOutputReplyFooter({
      durationSeconds: 12,
      hasModel: true,
      now: new Date("2026-12-27T02:15:00+08:00"),
      randomIndex: () => 0,
    });
    expect(builtNight.contextBlocks[0]!.elements[0]!.text).toBe(
      ":agent_time: 12秒 · 小 win :xiaowin-red_1::xiaowin-red_2::xiaowin-red_3::xiaowin-red_4:",
    );
  });

  it("summarizes tool count, loaded skills, and manual slack send detection from run messages", () => {
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const messages = [
      {
        seq: 1,
        task_id: TASK_ID,
        issue_id: ISSUE_ID,
        type: "tool_use",
        tool: "read_file",
        input: { Path: "/Users/me/.agents/skills/multica-slack-intent/SKILL.md" },
      },
      {
        seq: 2,
        task_id: TASK_ID,
        issue_id: ISSUE_ID,
        type: "tool_result",
        tool: "read_file",
        output: "---\nname: multica-slack-intent\n---\nbody",
      },
      {
        seq: 3,
        task_id: TASK_ID,
        issue_id: ISSUE_ID,
        type: "tool_use",
        tool: "run_command",
        input: { CommandLine: "python3 send_reply.py --issue x --channel C1 --thread-ts 1.1 --body hi" },
      },
      {
        seq: 4,
        task_id: TASK_ID,
        issue_id: ISSUE_ID,
        type: "tool_result",
        tool: "run_command",
        output: JSON.stringify({ status: "sent", ts: "1796200010.000001" }),
      },
    ];
    const stats = summarizeRunLogStats(messages, ref);
    expect(stats).toEqual({ tools: 2, skills: 1, alreadySentViaTool: true });
  });
});

describe("acceptMulticaEvent webhook admission", () => {
  it("returns 404 when OUTPUT_REPLY_ENABLED is false, 401 on invalid HMAC, and 200 immediately on valid event", async () => {
    const disabledResp = await acceptMulticaEvent(
      makeSignedRequest({}),
      baseEnv({ OUTPUT_REPLY_ENABLED: "false" }),
    );
    expect(disabledResp.status).toBe(404);

    const badSigResp = await acceptMulticaEvent(
      makeSignedRequest({}, `whsec_${"00".repeat(32)}`),
      baseEnv(),
    );
    expect(badSigResp.status).toBe(401);

    const cfg = loadOutputReplyConfig(baseEnv());
    const expiredReq = makeSignedRequest({}, SECRET, Math.floor(Date.now() / 1000) - 600);
    expect(
      verifyMulticaHookSignature(await expiredReq.clone().text(), expiredReq.headers, cfg),
    ).toBe(false);

    const scheduled: Promise<unknown>[] = [];
    let backgroundStarted = false;
    const fakeFetch: typeof fetch = async () => {
      backgroundStarted = true;
      return Response.json({ result: "OK" });
    };

    const validReq = makeSignedRequest({
      version: 1,
      installation_id: INSTALL_ID,
      workspace_id: WORKSPACE_ID,
      hook_key: "slack-run-footer",
      trigger: "event",
      event_type: "task.completed",
      issue_id: ISSUE_ID,
      input: { task_id: TASK_ID, issue_id: ISSUE_ID, agent_id: AGENT_ID },
    });

    const resp = await acceptMulticaEvent(validReq, baseEnv(), fakeFetch, (p) => {
      scheduled.push(p);
    });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ action: "accepted" });
    expect(scheduled).toHaveLength(1);
    await scheduled[0];
    expect(backgroundStarted).toBe(true);
  });

  it("ignores unrelated agents and unsupported event types", async () => {
    const scheduled: Promise<unknown>[] = [];
    const req = makeSignedRequest({
      version: 1,
      installation_id: INSTALL_ID,
      workspace_id: WORKSPACE_ID,
      hook_key: "slack-run-footer",
      trigger: "event",
      event_type: "task.completed",
      issue_id: ISSUE_ID,
      input: {
        task_id: TASK_ID,
        issue_id: ISSUE_ID,
        agent_id: "9a37a9db-0951-46e1-9f37-90081da01d8f",
      },
    });
    const resp = await acceptMulticaEvent(req, baseEnv(), fetch, (p) => scheduled.push(p));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ action: "ignored" });
    expect(scheduled).toHaveLength(0);
  });
});

describe("processOutputReply delivery, dedup, silent, failure cleanup & fallback", () => {
  function createMockHarness(overrides: {
    runStatus?: string;
    output?: string;
    extraRuns?: unknown[];
    runMessages?: unknown[];
    threadReplies?: unknown[];
    slackPostHandler?: (body: Record<string, unknown>, callIndex: number) => Record<string, unknown>;
  } = {}) {
    const { description, threadStateKey } = buildScopedIssueDescription(sampleEvent);
    const store = new MemoryThreadStore();
    const postedBodies: Record<string, unknown>[] = [];
    const removedReactions: Record<string, unknown>[] = [];
    let postIndex = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith(`/api/issues/${ISSUE_ID}`)) {
        return Response.json({
          id: ISSUE_ID,
          identifier: "GRM-2360",
          project_id: PROJECT_ID,
          workspace_id: WORKSPACE_ID,
          assignee_type: "agent",
          assignee_id: AGENT_ID,
          description,
        });
      }
      if (url.endsWith(`/api/issues/${ISSUE_ID}/task-runs`)) {
        return Response.json([
          {
            id: TASK_ID,
            issue_id: ISSUE_ID,
            workspace_id: WORKSPACE_ID,
            agent_id: AGENT_ID,
            status: overrides.runStatus ?? "completed",
            started_at: "2026-12-02T09:05:31Z",
            completed_at: "2026-12-02T09:05:46Z",
            usage: [{ model: "gemini-4-neon-medium" }],
            result: {
              output:
                overrides.output ??
                "结论：**缺人工 Approve（分支规则）**导致未合入，PR：https://github.com/winchesHe/slack-multica-relay/pull/132） :gude:\n<!-- slack-footer:pr winchesHe/slack-multica-relay#132:feat/output-as-reply -->",
            },
          },
          ...(overrides.extraRuns ?? []),
        ]);
      }
      if (url.endsWith(`/api/tasks/${TASK_ID}/messages`)) {
        return Response.json(
          overrides.runMessages ?? [
            {
              seq: 1,
              task_id: TASK_ID,
              issue_id: ISSUE_ID,
              type: "tool_use",
              tool: "read_file",
              input: { Path: "/skills/multica-slack-intent/SKILL.md" },
            },
            {
              seq: 2,
              task_id: TASK_ID,
              issue_id: ISSUE_ID,
              type: "tool_result",
              tool: "read_file",
              output: "---\nname: multica-slack-intent\n---\nok",
            },
          ],
        );
      }
      if (url.includes("slack.com/api/auth.test")) {
        return Response.json({ ok: true, user_id: "U06GM8PAFEX" });
      }
      if (url.includes("slack.com/api/conversations.replies")) {
        return Response.json({
          ok: true,
          messages: overrides.threadReplies ?? [
            { ts: sampleEvent.threadTs, user: "U06GM8PAFEX", text: sampleEvent.text },
          ],
        });
      }
      if (url.includes("slack.com/api/chat.postMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const idx = postIndex++;
        if (overrides.slackPostHandler) {
          return Response.json(overrides.slackPostHandler(body, idx));
        }
        return Response.json({ ok: true, ts: `1796200050.00000${idx + 1}` });
      }
      if (url.includes("slack.com/api/reactions.remove")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        removedReactions.push(body);
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    return {
      config: loadOutputReplyConfig(baseEnv()),
      store,
      threadStateKey,
      fetchImpl,
      postedBodies,
      removedReactions,
    };
  }

  it("compiles CJK Markdown to rich_text + Footer, posts once, clears trigger reactions, and deduplicates retries", async () => {
    const h = createMockHarness();
    await h.store.set(
      h.threadStateKey,
      JSON.stringify({
        version: 2,
        rootMessageKey: `T011CF3CMJN:${sampleEvent.channelId}:${sampleEvent.messageTs}`,
        issueId: ISSUE_ID,
        creating: false,
        lastMessageTs: sampleEvent.messageTs,
        reactionMessages: [sampleEvent.messageTs, "1796200002.200000"],
      }),
      3600,
    );

    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const first = await processOutputReply(ref, "task.completed", h.config, h.store, h.fetchImpl, {
      randomIndex: () => 0,
    });
    expect(first).toEqual({
      action: "replied",
      messageTs: "1796200050.000001",
      chunkCount: 1,
      degradedToPlainText: false,
      reactionsCleared: 2,
    });

    expect(h.postedBodies).toHaveLength(1);
    const posted = h.postedBodies[0]!;
    expect(posted.channel).toBe("C0B0DSCRBKM");
    expect(posted.thread_ts).toBe(sampleEvent.threadTs);
    expect(posted.parse).toBe("none");
    expect(posted.link_names).toBe(false);
    const blocks = posted.blocks as SlackBlock[];
    expect(validateSlackBlocks(blocks).valid).toBe(true);
    expect(blocks[0]!.type).toBe("rich_text");
    expect(blocks[1]!.type).toBe("context");
    expect(blocks[2]!.type).toBe("context");
    expect(JSON.stringify(blocks[0])).not.toContain("slack-footer:pr");
    expect(h.removedReactions).toEqual([
      { channel: "C0B0DSCRBKM", timestamp: sampleEvent.messageTs, name: "lark_onesecond" },
      { channel: "C0B0DSCRBKM", timestamp: "1796200002.200000", name: "lark_onesecond" },
    ]);

    // 重复回调按 taskId 幂等，不再重发
    const second = await processOutputReply(ref, "task.completed", h.config, h.store, h.fetchImpl);
    expect(second).toEqual({ action: "duplicate" });
    expect(h.postedBodies).toHaveLength(1);
  });

  it("handles silent directive without posting to Slack while still clearing reactions", async () => {
    const h = createMockHarness({
      output: "经 multica-slack-intent 判定无需回复。\n<!-- slack-reply:silent -->",
    });
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const res = await processOutputReply(ref, "task.completed", h.config, h.store, h.fetchImpl);
    expect(res).toEqual({ action: "silent_cleaned", reactionsCleared: 1 });
    expect(h.postedBodies).toHaveLength(0);
    expect(h.removedReactions).toHaveLength(1);
  });

  it("skips posting if agent already replied via send_reply.py or thread already has own footer reply, but does NOT confuse mid-run human owner chat", async () => {
    // 1. 已有 send_reply.py 发送记录 → 跳过不重发
    const hTool = createMockHarness({
      runMessages: [
        {
          seq: 1,
          task_id: TASK_ID,
          issue_id: ISSUE_ID,
          type: "tool_use",
          tool: "run_command",
          input: { CommandLine: "python3 send_reply.py --issue a --channel C1 --thread-ts 1.1 --body ok" },
        },
        {
          seq: 2,
          task_id: TASK_ID,
          issue_id: ISSUE_ID,
          type: "tool_result",
          tool: "run_command",
          output: '{"status":"sent"}',
        },
      ],
    });
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const resTool = await processOutputReply(ref, "task.completed", hTool.config, hTool.store, hTool.fetchImpl);
    expect(resTool).toEqual({ action: "skipped_already_replied", reactionsCleared: 1 });
    expect(hTool.postedBodies).toHaveLength(0);

    // 2. owner 本人在运行中途发了一条普通追问（无 Footer 标记）→ 绝不误判为已回复，正常发出
    const hOwnerChat = createMockHarness({
      threadReplies: [
        { ts: sampleEvent.threadTs, user: "U06GM8PAFEX", text: sampleEvent.text },
        {
          ts: String(Date.parse("2026-12-02T09:05:35Z") / 1000) + ".000000",
          user: "U06GM8PAFEX",
          text: "对了顺便看看分支名",
        },
      ],
    });
    const resOwner = await processOutputReply(ref, "task.completed", hOwnerChat.config, hOwnerChat.store, hOwnerChat.fetchImpl);
    expect(resOwner.action).toBe("replied");
    expect(hOwnerChat.postedBodies).toHaveLength(1);

    // 3. 线程中已有带 win's bot Footer 的同身份回复 → 跳过不重发
    const hFooterExists = createMockHarness({
      threadReplies: [
        { ts: sampleEvent.threadTs, user: "U06GM8PAFEX", text: sampleEvent.text },
        {
          ts: String(Date.parse("2026-12-02T09:05:40Z") / 1000) + ".000000",
          user: "U06GM8PAFEX",
          text: "已回复\n\n耗时 9秒 · win's bot",
        },
      ],
    });
    const resFooter = await processOutputReply(ref, "task.completed", hFooterExists.config, hFooterExists.store, hFooterExists.fetchImpl);
    expect(resFooter).toEqual({ action: "skipped_already_replied", reactionsCleared: 1 });
    expect(hFooterExists.postedBodies).toHaveLength(0);
  });

  it("clears reactions on task.failed when idle, and keeps reactions if another run is still active", async () => {
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };

    const hIdle = createMockHarness({ runStatus: "failed" });
    const resIdle = await processOutputReply(ref, "task.failed", hIdle.config, hIdle.store, hIdle.fetchImpl);
    expect(resIdle).toEqual({ action: "failed_cleaned", reactionsCleared: 1 });
    expect(hIdle.postedBodies).toHaveLength(0);
    expect(hIdle.removedReactions).toHaveLength(1);

    const hBusy = createMockHarness({
      runStatus: "failed",
      extraRuns: [
        {
          id: "01a23600-796c-71ee-9b93-d51ed8937a99",
          issue_id: ISSUE_ID,
          workspace_id: WORKSPACE_ID,
          agent_id: AGENT_ID,
          status: "running",
        },
      ],
    });
    const resBusy = await processOutputReply(ref, "task.failed", hBusy.config, hBusy.store, hBusy.fetchImpl);
    expect(resBusy).toEqual({ action: "failed_cleaned", reactionsCleared: 0 });
    expect(hBusy.removedReactions).toHaveLength(0);
  });

  it("auto-degrades to plain text fallback when Slack returns invalid_blocks", async () => {
    const h = createMockHarness({
      output: "请 @channel 看 [http.ts](file:///Users/me/http.ts) 与 [PR #132](https://github.com/winchesHe/slack-multica-relay/pull/132)",
      slackPostHandler: (_body, idx) => {
        if (idx === 0) return { ok: false, error: "invalid_blocks" };
        return { ok: true, ts: "1796200050.000099" };
      },
    });
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const res = await processOutputReply(ref, "task.completed", h.config, h.store, h.fetchImpl);
    expect(res.action).toBe("replied");
    expect(res.degradedToPlainText).toBe(true);
    expect(res.messageTs).toBe("1796200050.000099");
    expect(h.postedBodies).toHaveLength(2);
    // 第二次降级发送不带 blocks，且广播已中和、file:// 已清洗、保留小 win Footer
    expect(h.postedBodies[1]!.blocks).toBeUndefined();
    expect(String(h.postedBodies[1]!.text)).toContain("@\u200Bchannel");
    expect(String(h.postedBodies[1]!.text)).not.toContain("file://");
    expect(String(h.postedBodies[1]!.text)).toContain("小 win");
  });

  it("releases attempt lock when run is not terminal yet so retry can succeed", async () => {
    const h = createMockHarness({ runStatus: "running" });
    const ref = { version: 1 as const, issueId: ISSUE_ID, taskId: TASK_ID };
    const res = await processOutputReply(ref, "task.completed", h.config, h.store, h.fetchImpl);
    expect(res).toEqual({ action: "skipped_not_terminal" });
    expect(h.postedBodies).toHaveLength(0);

    // 后续终态可读后重新处理，不再被旧锁卡死
    const hReady = createMockHarness({ runStatus: "completed" });
    const res2 = await processOutputReply(ref, "task.completed", hReady.config, h.store, hReady.fetchImpl);
    expect(res2.action).toBe("replied");
  });
});
