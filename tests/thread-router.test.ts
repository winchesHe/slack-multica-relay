import { afterEach, describe, expect, it, vi } from "vitest";
import {
  routeSlackThreadEvent,
  type SlackThreadEvent,
  type ThreadRouterConfig,
} from "../src/thread-router.js";
import { MemoryThreadStore } from "../src/thread-store.js";
const root: SlackThreadEvent = {
  teamId: "T1",
  channelId: "C1",
  messageTs: "100.000001",
  threadTs: "100.000001",
  senderUserId: "U2",
  text: "<@U1> test",
  mention: { type: "user", id: "U1" },
};
function fixture() {
  const issues: {
    id: string;
    title: string;
    description: string;
    project_id: string;
    assignee_type: string;
    assignee_id: string;
  }[] = [];
  const comments: { id: string; content: string }[] = [];
  let issuePosts = 0,
    agentGets = 0,
    commentPosts = 0,
    failIssue = false,
    failComment = false;
  const agentConfig = { model: "gpt-6-astra", service_tier: "priority" };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/api/agents/")) {
      agentGets++;
      return Response.json({
        id: decodeURIComponent(url.split("/").at(-1)!),
        workspace_id: "ws",
        ...agentConfig,
      });
    }
    if (url.includes("/api/issues/search?")) return Response.json({ issues });
    if (url.endsWith("/api/issues")) {
      issuePosts++;
      const data = JSON.parse(String(init?.body));
      const row = {
        id: "issue-" + issuePosts,
        title: data.title,
        description: data.description,
        project_id: "project",
        assignee_type: data.assignee_type,
        assignee_id: data.assignee_id,
      };
      issues.push(row);
      if (failIssue) throw new DOMException("lost response", "TimeoutError");
      return Response.json(row, { status: 201 });
    }
    if (url.includes("/comments")) {
      if (init?.method === "POST") {
        commentPosts++;
        const row = {
          id: "comment-" + commentPosts,
          content: JSON.parse(String(init.body)).content,
        };
        comments.push(row);
        if (failComment)
          throw new DOMException("lost response", "TimeoutError");
        return Response.json(row, { status: 201 });
      }
      return Response.json(comments);
    }
    const mapped = issues.find((row) => url.endsWith("/api/issues/" + row.id));
    if (mapped) return Response.json(mapped);
    throw new Error("unexpected endpoint");
  };
  const config: ThreadRouterConfig = {
    multicaApiBaseUrl: "https://multica.test",
    multicaApiToken: "test",
    multicaWorkspaceId: "ws",
    multicaProjectId: "project",
    multicaAgentId: "agent",
    store: new MemoryThreadStore(),
  };
  return {
    config,
    fetcher,
    issues,
    comments,
    agentConfig,
    get agentGets() {
      return agentGets;
    },
    get issuePosts() {
      return issuePosts;
    },
    get commentPosts() {
      return commentPosts;
    },
    loseIssueResponse() {
      failIssue = true;
    },
    loseCommentResponse() {
      failComment = true;
    },
  };
}
afterEach(() => vi.restoreAllMocks());
describe("direct Issue routing", () => {
  function payload(description: string) {
    return JSON.parse(description.match(/```json\n([\s\S]*?)\n```/)![1]!);
  }

  it.each([false, true])("reuses the event snapshot after a definite write rejection (followup=%s)", async (followup) => {
    const f = fixture();
    if (followup) await routeSlackThreadEvent(root, f.config, f.fetcher);
    const event = followup ? { ...root, messageTs: "102.000001", text: "<@U1> next" } : root;
    let reject = true;
    const fetcher: typeof fetch = async (input, init) => {
      if (reject && init?.method === "POST" && String(input).endsWith(followup ? "/comments" : "/api/issues")) {
        reject = false;
        return Response.json({}, { status: 429 });
      }
      return f.fetcher(input, init);
    };
    await expect(routeSlackThreadEvent(event, f.config, fetcher)).rejects.toThrow();
    f.agentConfig.model = "new-configuration";
    await routeSlackThreadEvent({ ...event, text: "changed retry input" }, f.config, fetcher);
    const saved = payload(followup ? f.comments[0]!.content : f.issues[0]!.description);
    expect(saved.eventPayload.text).toBe(event.text);
    expect(saved.replyContext.model).toBe("gpt-6-astra");
  });

  it("attaches a fresh configuration snapshot to each new message, not each duplicate", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    expect(payload(f.issues[0]!.description).replyContext).toMatchObject({
      type: "slack_reply_context",
      source: "agent_config",
      status: "available",
      agentId: "agent",
      model: "gpt-6-astra",
      serviceTier: "priority",
    });
    f.agentConfig.model = "gpt-5.6-sol";
    f.agentConfig.service_tier = "default";
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    const next = { ...root, messageTs: "102.000001" };
    await routeSlackThreadEvent(next, f.config, f.fetcher);
    await routeSlackThreadEvent(next, f.config, f.fetcher);
    expect(payload(f.comments[0]!.content)).toMatchObject({
      eventPayload: { messageTs: next.messageTs },
      replyContext: { model: "gpt-5.6-sol", serviceTier: "default" },
    });
    expect(payload(f.issues[0]!.description).replyContext.model).toBe("gpt-6-astra");
    expect(f.agentGets).toBe(2);
  });

  it("continues both initial and followup writes when Agent configuration times out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = fixture();
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).includes("/api/agents/"))
        throw new DOMException("timeout", "TimeoutError");
      return f.fetcher(input, init);
    };
    expect((await routeSlackThreadEvent(root, f.config, fetcher)).action).toBe("created");
    const next = { ...root, messageTs: "102.000001" };
    expect((await routeSlackThreadEvent(next, f.config, fetcher)).action).toBe("comment_persisted");
    for (const text of [f.issues[0]!.description, f.comments[0]!.content]) {
      expect(payload(text).replyContext).toMatchObject({
        status: "unavailable", model: null, serviceTier: null,
      });
      expect(payload(text).eventPayload.text).toBe(root.text);
    }
  });
  it("creates distinct issues for two simultaneous different Slack threads", async () => {
    const f = fixture();
    await Promise.all([
      routeSlackThreadEvent(root, f.config, f.fetcher),
      routeSlackThreadEvent(
        { ...root, messageTs: "101.000001", threadTs: "101.000001" },
        f.config,
        f.fetcher,
      ),
    ]);
    expect(f.issuePosts).toBe(2);
    expect(f.issues[0]!.title).not.toBe(f.issues[1]!.title);
  });
  it("one thread creates once and appends once per followup", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    expect(
      (await routeSlackThreadEvent(root, f.config, f.fetcher)).action,
    ).toBe("duplicate");
    const next = { ...root, messageTs: "102.000001" };
    await routeSlackThreadEvent(next, f.config, f.fetcher);
    await routeSlackThreadEvent(next, f.config, f.fetcher);
    expect(f.issuePosts).toBe(1);
    expect(f.agentGets).toBe(2);
    expect(f.commentPosts).toBe(1);
  });
  it("recovers a committed Issue after lost response without second POST", async () => {
    const f = fixture();
    f.loseIssueResponse();
    await expect(
      routeSlackThreadEvent(root, f.config, f.fetcher),
    ).rejects.toThrow();
    expect(
      (await routeSlackThreadEvent(root, f.config, f.fetcher)).issueId,
    ).toBe("issue-1");
    expect(f.issuePosts).toBe(1);
    expect(f.agentGets).toBe(1);
  });
  it("does not blindly replay an ambiguous unconfirmed Issue POST", async () => {
    const f = fixture();
    f.loseIssueResponse();
    await expect(
      routeSlackThreadEvent(root, f.config, f.fetcher),
    ).rejects.toThrow();
    f.issues.splice(0);
    await expect(
      routeSlackThreadEvent(root, f.config, f.fetcher),
    ).rejects.toThrow("ambiguous_issue_create");
    expect(f.issuePosts).toBe(1);
  });
  it("recovers a committed comment after lost response without duplicate followup", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    f.loseCommentResponse();
    const next = { ...root, messageTs: "102.000001" };
    await expect(
      routeSlackThreadEvent(next, f.config, f.fetcher),
    ).rejects.toThrow();
    await routeSlackThreadEvent(next, f.config, f.fetcher);
    expect(f.commentPosts).toBe(1);
    expect(f.agentGets).toBe(2);
  });
  it("recovers original root identity after KV mapping expires", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    f.config.store = new MemoryThreadStore();
    const result = await routeSlackThreadEvent(
      { ...root, messageTs: "102.000001" },
      f.config,
      f.fetcher,
    );
    expect(result.action).toBe("comment_persisted");
    expect(f.issuePosts).toBe(1);
    expect(f.commentPosts).toBe(1);
  });
  it("does not POST while another worker owns the lock", async () => {
    const f = fixture();
    f.config.store.setIfAbsent = async () => false;
    await expect(
      routeSlackThreadEvent(root, f.config, f.fetcher),
    ).rejects.toThrow("thread_lock_busy");
    expect(f.issuePosts).toBe(0);
    expect(f.agentGets).toBe(0);
  });
  it("recovers a legacy description after KV expiry without creating a second Issue", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    const row = f.issues[0]!;
    row.description =
      row.description.split("\n")[0] +
      "\n" +
      JSON.stringify({ eventPayload: root });
    f.config.store = new MemoryThreadStore();
    await routeSlackThreadEvent(
      { ...root, messageTs: "102.000001" },
      f.config,
      f.fetcher,
    );
    expect(f.issuePosts).toBe(1);
    expect(f.commentPosts).toBe(1);
  });
  it.each(["damaged", "mismatched"])(
    "does not recreate an Issue with %s recovery data",
    async (mode) => {
      const f = fixture();
      await routeSlackThreadEvent(root, f.config, f.fetcher);
      f.issues[0]!.description =
        mode === "damaged"
          ? f.issues[0]!.description.replace("<!-- /relay-payload -->", "")
          : f.issues[0]!.description.replace(
              '"channelId": "C1"',
              '"channelId": "C2"',
            );
      f.config.store = new MemoryThreadStore();
      await expect(
        routeSlackThreadEvent(root, f.config, f.fetcher),
      ).rejects.toThrow("invalid_thread_state");
      expect(f.issuePosts).toBe(1);
      expect(f.commentPosts).toBe(0);
    },
  );
  it("retains both requests when a rejected first create is overtaken by a followup", async () => {
    const f = fixture();
    let reject = true;
    const fetcher: typeof fetch = async (input, init) => {
      if (reject && String(input).endsWith("/api/issues")) {
        reject = false;
        return Response.json({ error: "rate_limited" }, { status: 429 });
      }
      return f.fetcher(input, init);
    };
    await expect(
      routeSlackThreadEvent(root, f.config, fetcher),
    ).rejects.toThrow();
    await routeSlackThreadEvent(
      { ...root, messageTs: "102.000001", text: "<@U1> B" },
      f.config,
      fetcher,
    );
    await routeSlackThreadEvent(root, f.config, fetcher);
    expect(f.issuePosts).toBe(1);
    expect(f.commentPosts).toBe(1);
    expect(payload(f.issues[0]!.description).eventPayload.text).toBe("<@U1> B");
    expect(payload(f.comments[0]!.content).eventPayload.text).toBe("<@U1> test");
  });
  it("does not adopt a different configured Agent scope", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    await routeSlackThreadEvent(
      root,
      { ...f.config, multicaAgentId: "another-agent" },
      f.fetcher,
    );
    expect(f.issuePosts).toBe(2);
  });
  it("does not recover an Issue assigned to another Agent", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    f.issues[0]!.assignee_id = "another-agent";
    f.config.store = new MemoryThreadStore();
    await expect(
      routeSlackThreadEvent(root, f.config, f.fetcher),
    ).rejects.toThrow("invalid_issue_scope");
    expect(f.issuePosts).toBe(1);
  });
});

describe("Team migration", () => {
  const team = { multicaAssigneeType: "squad" as const, multicaAssigneeId: "team", multicaThreadScopeId: "agent" };
  it("keeps root and followup deduplication after reassignment", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    f.issues[0]!.assignee_type = "squad";
    f.issues[0]!.assignee_id = "team";
    const config = { ...f.config, ...team };
    expect((await routeSlackThreadEvent(root, config, f.fetcher)).action).toBe("duplicate");
    const next = { ...root, messageTs: "102.000001" };
    await routeSlackThreadEvent(next, config, f.fetcher);
    await routeSlackThreadEvent(next, config, f.fetcher);
    expect(f.issuePosts).toBe(1);
    expect(f.commentPosts).toBe(1);
    config.store = new MemoryThreadStore();
    await routeSlackThreadEvent(next, config, f.fetcher);
    expect(f.issuePosts).toBe(1);
    expect(f.commentPosts).toBe(1);
  });
  it("accepts only explicitly configured legacy ownership during migration", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    const config = { ...f.config, ...team };
    await expect(routeSlackThreadEvent(root, config, f.fetcher)).rejects.toThrow("invalid_issue_scope");
    await routeSlackThreadEvent(root, { ...config, multicaLegacyAgentId: "agent" }, f.fetcher);
    expect(f.issuePosts).toBe(1);
  });
  it("preserves ambiguous create intent across target changes", async () => {
    const f = fixture();
    f.loseIssueResponse();
    await expect(routeSlackThreadEvent(root, f.config, f.fetcher)).rejects.toThrow();
    f.issues.splice(0);
    await expect(routeSlackThreadEvent(root, { ...f.config, ...team }, f.fetcher)).rejects.toThrow("ambiguous_issue_create");
    expect(f.issuePosts).toBe(1);
  });
  it("creates new tasks for the Team and isolates fresh Team scopes", async () => {
    const f = fixture();
    const config = { ...f.config, multicaAssigneeType: "squad" as const, multicaAssigneeId: "team" };
    await routeSlackThreadEvent(root, config, f.fetcher);
    expect(f.issues[0]).toMatchObject({ assignee_type: "squad", assignee_id: "team" });
    await routeSlackThreadEvent(root, { ...config, multicaAssigneeId: "another" }, f.fetcher);
    expect(f.issuePosts).toBe(2);
  });
});


describe("投递成功后的 reaction 诊断", () => {
  it("表情失败不影响建卡，并只记录允许的诊断字段", async () => {
    const f = fixture();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.config.slackReactionToken = "test-token";
    f.config.slackReactionName = "eyes";
    const fetcher: typeof fetch = (input, init) => String(input).endsWith("/reactions.add")
      ? Promise.resolve(Response.json({ ok: false, error: "missing_scope", detail: "private-response" }))
      : f.fetcher(input, init);
    expect((await routeSlackThreadEvent(root, f.config, fetcher)).action).toBe("created");
    expect(warning).toHaveBeenCalledWith("relay_reaction", {
      eventId: expect.any(String), reason: "reaction_failed", errorCode: "missing_scope", httpStatus: 200,
    });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private-response");
  });

  it("重复投递命中 duplicate 时跳过冗余 reactions.add 外呼", async () => {
    const f = fixture();
    let reactionCalls = 0;
    f.config.slackReactionToken = "test-token";
    f.config.slackReactionName = "eyes";
    const fetcher: typeof fetch = (input, init) => {
      if (String(input).endsWith("/reactions.add")) {
        reactionCalls++;
        return Promise.resolve(Response.json({ ok: true }));
      }
      return f.fetcher(input, init);
    };
    expect((await routeSlackThreadEvent(root, f.config, fetcher)).action).toBe("created");
    expect((await routeSlackThreadEvent(root, f.config, fetcher)).action).toBe("duplicate");
    expect(reactionCalls).toBe(1);
  });
});

describe("编辑补 @ 的消息去重边界", () => {
  it("edit_mention 跟帖使用独立 :edit marker，重复投递幂等去重", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);
    const editedReply = {
      ...root,
      messageTs: "102.000001",
      text: "<@U1> 编辑后补上 mention",
      trigger: "edit_mention" as const,
    };
    expect((await routeSlackThreadEvent(editedReply, f.config, f.fetcher)).action).toBe("comment_persisted");
    expect((await routeSlackThreadEvent(editedReply, f.config, f.fetcher)).action).toBe("duplicate");
    expect(f.commentPosts).toBe(1);
    expect(f.comments[0]!.content).toContain('"trigger": "edit_mention"');

    // KV 失效后依然通过 :edit marker 恢复去重，不重复发评论。
    f.config.store = new MemoryThreadStore();
    expect((await routeSlackThreadEvent(editedReply, f.config, f.fetcher)).action).toBe("comment_persisted");
    expect(f.commentPosts).toBe(1);
  });
});

describe("同线程追问原生 steer 机制", () => {
  it("存在 running 且 can_supplement=true 的活跃 Run 时携带 steer_task_ids，遇 422 降级为普通评论", async () => {
    const f = fixture();
    await routeSlackThreadEvent(root, f.config, f.fetcher);

    const postedBodies: Record<string, unknown>[] = [];
    let rejectFirstSteer = true;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/task-runs")) {
        return Response.json([
          {
            id: "run-active-1",
            issue_id: f.issues[0]!.id,
            workspace_id: "ws",
            agent_id: "agent",
            status: "running",
            can_supplement: true,
          },
        ]);
      }
      if (url.includes("/comments") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        postedBodies.push(body);
        if (rejectFirstSteer && Array.isArray(body.steer_task_ids)) {
          rejectFirstSteer = false;
          return Response.json({ error: "run_completed" }, { status: 422 });
        }
      }
      return f.fetcher(input, init);
    };

    // 第一次追问：命中 steer -> 422 降级普通评论
    const fu1 = { ...root, messageTs: "105.000001", text: "<@U1> 追问 Retell" };
    expect((await routeSlackThreadEvent(fu1, f.config, fetcher)).action).toBe("comment_persisted");
    expect(postedBodies[0]?.steer_task_ids).toEqual(["run-active-1"]);
    expect(postedBodies[1]?.steer_task_ids).toBeUndefined();

    // 第二次追问：steer 直接成功
    const fu2 = { ...root, messageTs: "106.000001", text: "<@U1> 再补一个问题" };
    expect((await routeSlackThreadEvent(fu2, f.config, fetcher)).action).toBe("comment_persisted");
    expect(postedBodies[2]?.steer_task_ids).toEqual(["run-active-1"]);
  });
});
