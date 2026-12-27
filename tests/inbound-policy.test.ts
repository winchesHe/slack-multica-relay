import { describe, expect, it } from "vitest";
import {
  CONVERSATIONAL_SUBTYPES,
  isSupportedMessage,
} from "../src/mentions.js";
import {
  detectOwnMachineReply,
  extractSupplementalText,
  hasOwnMachineReplyText,
  isOwnMachineDeliveryMetadata,
  isRelayDeliveryMessage,
  isRelayProgressMessage,
  isXiaowinDeliveryMessage,
  normalizeInboundSlackEvent,
  OWN_REPLY_MARKERS,
} from "../src/inbound-policy.js";

const HEX64 = "a".repeat(64);
const config = {
  targetUserIds: new Set(["U1"]),
  targetSubteamIds: new Set(["S1"]),
  allowEditMentionWake: true,
};

describe("isSupportedMessage 与 subtype 白名单", () => {
  it.each([
    { type: "message" },
    { type: "app_mention" },
    ...Array.from(CONVERSATIONAL_SUBTYPES).map((subtype) => ({
      type: "message",
      ...(subtype ? { subtype } : {}),
    })),
  ])("放行对话型消息 %j", (patch) => {
    expect(
      isSupportedMessage({
        channel: "C1",
        ts: "100.000001",
        text: "<@U1> hi",
        ...patch,
      }),
    ).toBe(true);
  });

  it.each([
    { type: "reaction_added" },
    { type: "message", subtype: "channel_join" },
    { type: "message", subtype: "channel_topic" },
    { type: "message", subtype: "pinned_item" },
    { type: "message", subtype: "message_changed" },
    { type: "message", subtype: "message_deleted" },
  ])("拦截非对话型事件 %j", (patch) => {
    expect(
      isSupportedMessage({
        channel: "C1",
        ts: "100.000001",
        text: "<@U1> joined",
        ...patch,
      }),
    ).toBe(false);
  });
});

describe("自身卡片识别（防自触发）", () => {
  it("识别 relay-delivery 与 relay-progress 末尾签名 context 块", () => {
    const delivery = {
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "<@U1> 已处理" } },
        {
          type: "context",
          block_id: `relay-delivery-${HEX64}`,
          elements: [{ type: "mrkdwn", text: "footer" }],
        },
      ],
    };
    const progress = {
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "处理中..." } },
        {
          type: "context",
          block_id: `relay-progress-${HEX64}`,
          elements: [{ type: "mrkdwn", text: "status" }],
        },
      ],
    };
    expect(isRelayDeliveryMessage(delivery)).toBe(true);
    expect(isRelayProgressMessage(delivery)).toBe(false);
    expect(isRelayProgressMessage(progress)).toBe(true);
    expect(isRelayDeliveryMessage(progress)).toBe(false);
  });

  it("普通消息、非 64 位 hex 或缺少正文 block 不误判", () => {
    for (const raw of [
      {},
      { blocks: [{ type: "context", block_id: `relay-delivery-${HEX64}` }] },
      {
        blocks: [
          { type: "context", elements: [] },
          { type: "context", block_id: `relay-delivery-${HEX64}` },
        ],
      },
      {
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "hi" } },
          { type: "context", block_id: "relay-delivery-short" },
        ],
      },
    ]) {
      expect(isRelayDeliveryMessage(raw)).toBe(false);
      expect(isRelayProgressMessage(raw)).toBe(false);
    }
  });
});

describe("extractSupplementalText", () => {
  it("提取转发与附件卡片中的标题和正文，且不重复拼接已有内容", () => {
    const text = extractSupplementalText(
      {
        attachments: [
          { title: "告警", text: "接口超时\n请 <@U1> 看下" },
          { text: "已有正文" },
          { is_share: true, fallback: "转发摘要" },
          { text: "第四条应被截断" },
          { text: "第五条应被截断" },
        ],
      },
      "已有正文",
    );
    expect(text).toBe(
      "已有正文\n> 告警\n> 接口超时\n> 请 <@U1> 看下\n> 转发摘要\n> 第四条应被截断",
    );
  });

  it("空正文时允许使用附件 fallback", () => {
    expect(
      extractSupplementalText({ attachments: [{ fallback: "卡片回退 <@U1>" }] }, ""),
    ).toBe("> 卡片回退 <@U1>");
  });

  it("顶层 text 缺少 blocks 中的 mention 时采用 blocks 正文", () => {
    const result = normalizeInboundSlackEvent(
      {
        type: "message",
        channel: "C1",
        ts: "1797912332.365989",
        user: "U2",
        bot_id: "B0BCMQ07ZFZ",
        text: "修复旧版排期重叠拆卡问题：https://github.com/org/repo/pull/927",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: "<!subteam^S1> <@U1> 修复旧版排期重叠拆卡问题：<https://github.com/org/repo/pull/927|repo#927>",
            },
          },
        ],
      },
      config,
    );
    expect(result).toEqual({
      status: "matched",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "1797912332.365989",
        thread_ts: "1797912332.365989",
        user: "U2",
        text: "<!subteam^S1> <@U1> 修复旧版排期重叠拆卡问题：<https://github.com/org/repo/pull/927|repo#927>",
      },
    });
  });

  it("忽略 blocks 代码块/行内代码及 context 页脚中的 mention，且支持无 text 字段的 rich_text 事件", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000002",
          user: "U2",
          text: "说明问题",
          blocks: [
            {
              type: "section",
              text: { type: "mrkdwn", text: "日志里写着 `<@U1>`\n```\n<@U1>\n```" },
            },
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_preformatted",
                  elements: [{ type: "user", user_id: "U1" }],
                },
                {
                  type: "rich_text_section",
                  elements: [{ type: "text", text: "<@U1>", style: { code: true } }],
                },
              ],
            },
            {
              type: "context",
              elements: [{ type: "mrkdwn", text: "cc <@U1>" }],
            },
          ],
        },
        config,
      ),
    ).toEqual({ status: "ignored", reason: "not_addressed" });

    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000003",
          user: "U2",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "user", user_id: "U1" },
                    { type: "text", text: " 看下这个" },
                  ],
                },
              ],
            },
          ],
        },
        config,
      ),
    ).toEqual({
      status: "matched",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "100.000003",
        thread_ts: "100.000003",
        user: "U2",
        text: "<@U1> 看下这个",
      },
    });
  });

  it("rich_text 仅含 blocks mention 时触发且保留行内代码与 preformatted", () => {
    const result = normalizeInboundSlackEvent(
      {
        type: "message",
        channel: "C1",
        ts: "100.000010",
        user: "U2",
        text: "摘要",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "user", user_id: "U1" },
                  { type: "text", text: " 跑一下 " },
                  { type: "text", text: "pnpm test", style: { code: true } },
                ],
              },
              {
                type: "rich_text_preformatted",
                elements: [{ type: "text", text: "echo ok" }],
              },
            ],
          },
        ],
      },
      config,
    );
    expect(result).toEqual({
      status: "matched",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "100.000010",
        thread_ts: "100.000010",
        user: "U2",
        text: "<@U1> 跑一下 `pnpm test`\n```\necho ok\n```",
      },
    });
  });

  it("目标只在顶层 text 且 blocks 只 @ 其他人时仍判定 matched 并保留 blocks 正文", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000011",
          user: "U2",
          text: "<@U1> 请看",
          blocks: [
            {
              type: "section",
              text: { type: "mrkdwn", text: "<@U9> 请看" },
            },
          ],
        },
        config,
      ),
    ).toEqual({
      status: "matched",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "100.000011",
        thread_ts: "100.000011",
        user: "U2",
        text: "<@U9> 请看",
      },
    });
  });

  it("blocks 中 @ 其他人且代码内出现目标 ID 时不误触发", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000012",
          user: "U2",
          text: "摘要",
          blocks: [
            {
              type: "section",
              text: { type: "mrkdwn", text: "<@U9> 排查 `<@U1>` 未触发" },
            },
          ],
        },
        config,
      ),
    ).toEqual({ status: "ignored", reason: "not_addressed" });

    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000013",
          user: "U2",
          text: "摘要",
          blocks: [
            {
              type: "markdown",
              text: "示例 `<@U1>`\n```\n<@U1>\n```",
            },
          ],
        },
        config,
      ),
    ).toEqual({ status: "ignored", reason: "not_addressed" });
  });

  it("blocks 含未知块时保留已解析部分并补上顶层 text，避免重复", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          channel: "C1",
          ts: "100.000014",
          user: "U2",
          text: "摘要",
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: "<@U1> 请处理" } },
            { type: "future_widget" },
          ],
        },
        config,
      ),
    ).toEqual({
      status: "matched",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "100.000014",
        thread_ts: "100.000014",
        user: "U2",
        text: "<@U1> 请处理\n摘要",
      },
    });
  });

  it("编辑前仅 blocks 含目标 @ 时不因二次编辑重复唤醒", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          previous_message: {
            ts: "100.000001",
            user: "U2",
            text: "摘要",
            blocks: [
              {
                type: "section",
                text: { type: "mrkdwn", text: "<@U1> 摘要" },
              },
            ],
          },
          message: {
            ts: "100.000001",
            user: "U2",
            text: "摘要已更新",
            blocks: [
              {
                type: "section",
                text: { type: "mrkdwn", text: "<@U1> 摘要已更新" },
              },
            ],
            edited: { user: "U2", ts: "100.000009" },
          },
        },
        config,
      ),
    ).toEqual({ status: "ignored" });
  });
});

describe("normalizeInboundSlackEvent", () => {
  it("支持编辑消息补 @ 唤醒并标记 edit_mention", () => {
    const result = normalizeInboundSlackEvent(
      {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        previous_message: { ts: "100.000001", user: "U2", text: "帮忙看下这个" },
        message: {
          ts: "100.000001",
          thread_ts: "99.000001",
          user: "U2",
          text: "<@U1> 帮忙看下这个",
          edited: { user: "U2", ts: "100.000009" },
        },
      },
      config,
    );
    expect(result).toEqual({
      status: "matched",
      trigger: "edit_mention",
      mention: { type: "user", id: "U1" },
      event: {
        channel: "C1",
        ts: "100.000001",
        thread_ts: "99.000001",
        user: "U2",
        text: "<@U1> 帮忙看下这个",
      },
    });
  });

  it.each([
    [
      "无 edited 字段（如链接展开）",
      {
        previous_message: { ts: "100.000001", user: "U2", text: "link" },
        message: { ts: "100.000001", user: "U2", text: "<@U1> link" },
      },
    ],
    [
      "编辑前正文已含目标 @",
      {
        previous_message: { ts: "100.000001", user: "U2", text: "<@U1> 旧内容" },
        message: {
          ts: "100.000001",
          user: "U2",
          text: "<@U1> 新内容",
          edited: { user: "U2", ts: "100.000009" },
        },
      },
    ],
    [
      "编辑前附件已含目标 @",
      {
        previous_message: {
          ts: "100.000001",
          user: "U2",
          text: "",
          attachments: [{ text: "<@U1> 转发" }],
        },
        message: {
          ts: "100.000001",
          user: "U2",
          text: "补充说明",
          attachments: [{ text: "<@U1> 转发" }],
          edited: { user: "U2", ts: "100.000009" },
        },
      },
    ],
    [
      "编辑后为非对话 subtype",
      {
        previous_message: { ts: "100.000001", user: "U2", text: "topic" },
        message: {
          ts: "100.000001",
          user: "U2",
          subtype: "channel_topic",
          text: "<@U1> topic",
          edited: { user: "U2", ts: "100.000009" },
        },
      },
    ],
  ])("编辑事件被忽略：%s", (_label, patch) => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          ...patch,
        },
        config,
      ),
    ).toEqual({ status: "ignored" });
  });

  it("关闭 allowEditMentionWake 时忽略编辑补 @", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          previous_message: { ts: "100.000001", user: "U2", text: "普通" },
          message: {
            ts: "100.000001",
            user: "U2",
            text: "<@U1> 补 @",
            edited: { user: "U2", ts: "100.000009" },
          },
        },
        { ...config, allowEditMentionWake: false },
      ),
    ).toEqual({ status: "ignored" });
  });

  it("编辑事件中的自身回复卡片也会被拦截", () => {
    expect(
      normalizeInboundSlackEvent(
        {
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          previous_message: { ts: "100.000001", user: "U1", text: "旧" },
          message: {
            ts: "100.000001",
            user: "U1",
            text: "<@U1> 新",
            edited: { user: "U1", ts: "100.000009" },
            blocks: [
              { type: "section", text: { type: "mrkdwn", text: "<@U1> 新" } },
              { type: "context", block_id: `relay-delivery-${HEX64}` },
            ],
          },
        },
        config,
      ),
    ).toEqual({ status: "ignored", reason: "relay_reply" });
  });
});

describe("detectOwnMachineReply 统一防回声检测", () => {
  it("识别 relay-progress、relay-delivery、xiaowin-delivery-* 与自有 context 页脚块", () => {
    expect(
      detectOwnMachineReply({
        text: "处理中",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "处理中" } },
          { type: "context", block_id: `relay-progress-${HEX64}`, elements: [] },
        ],
      }),
    ).toBe("relay_progress");

    expect(
      detectOwnMachineReply({
        text: "已完成",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "已完成" } },
          { type: "context", block_id: `relay-delivery-${HEX64}`, elements: [] },
        ],
      }),
    ).toBe("relay_reply");

    const xiaowinBlocks = [
      { type: "markdown", text: "排查完成，无需操作" },
      {
        type: "context",
        block_id: "xiaowin-delivery-run_123-abc",
        elements: [{ type: "mrkdwn", text: "footer" }],
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: ":agent_mdi_github: moego · PR #1" }],
      },
    ];
    expect(isXiaowinDeliveryMessage({ blocks: xiaowinBlocks })).toBe(true);
    expect(detectOwnMachineReply({ text: "小 win 排查完成", blocks: xiaowinBlocks })).toBe("relay_reply");

    expect(
      detectOwnMachineReply({
        text: "小 win 排查完成",
        blocks: [
          { type: "markdown", text: "排查完成" },
          {
            type: "context",
            elements: [
              {
                type: "mrkdwn",
                text: ":agent_time: 1分35秒 · 小 win :xiaowin-fly_1::xiaowin-fly_2: · :agent_multica_muted: <https://multica.example/grm/issues/1|GRM-1>",
              },
            ],
          },
        ],
      }),
    ).toBe("relay_reply");
  });

  it("识别自有机器投递 metadata，放行普通业务 metadata", () => {
    expect(
      isOwnMachineDeliveryMetadata({
        metadata: { event_type: "xiaowin_machine_delivery", event_payload: { run_id: "r1" } },
      }),
    ).toBe("relay_reply");
    expect(
      detectOwnMachineReply({
        text: "小 win 已完成",
        metadata: { event_type: "xiaowin_machine_delivery" },
      }),
    ).toBe("relay_reply");
    expect(
      detectOwnMachineReply({
        text: "小 win 正在处理",
        metadata: { event_type: "xiaowin_machine_progress" },
      }),
    ).toBe("relay_progress");
    expect(
      detectOwnMachineReply({
        text: "小 win 帮我查一下",
        metadata: { event_type: "ticket_created", event_payload: { id: "1" } },
      }),
    ).toBeUndefined();
  });

  it.each(OWN_REPLY_MARKERS)("纯文本包含自有回复标记 %s 时拦截为 relay_reply", (marker) => {
    expect(hasOwnMachineReplyText(`小 win 已处理完成\n${marker}`)).toBe(true);
    expect(detectOwnMachineReply({ text: `小 win 已处理完成\n${marker}` })).toBe("relay_reply");
  });

  it.each([
    "排查完成\n\n耗时 1分55秒 · 小 win · 查清账单空项并核完 PR · GRM-2297 https://multica.devops.moego.dev/grm/issues/1",
    "排查完成\n\n耗时 1分55秒 · 小 win ·",
    "排查完成\n\n耗时 12秒 · 小 win",
    "排查完成 耗时 2小时3分4秒 · 小 win · 已完成",
    ":agent_time: 45秒 · 小 win :custom:",
    "排查完成\n\n小 win · 查清账单空项 · GRM-2297 https://multica.devops.moego.dev/grm/issues/1",
  ])("纯文本包含标准脚标模式时拦截为 relay_reply: %s", (text) => {
    expect(hasOwnMachineReplyText(text)).toBe(true);
    expect(detectOwnMachineReply({ text })).toBe("relay_reply");
  });

  it.each([
    "小 win 帮我查一下这个 PR 为什么 CI 挂了",
    "小 win，今天接口耗时 1分55秒 正常吗？",
    "帮我看下耗时 5秒 的慢查询，小 win",
    "小 win 帮我看看 GRM-2297 https://multica.devops.moego.dev/grm/issues/1",
    "小 win 帮我看下为什么 `:xiaowin-beam_1:` 和 `win's bot` 会触发循环",
    "小 win 看下 `耗时 1分55秒 · 小 win ·` 这个脚标格式",
    "小 win 帮我看下这段日志：\n```\n排查完成\n耗时 1分55秒 · 小 win · 查清账单空项\n:xiaowin-beam_1: :agent_multica_muted:\n```",
  ])("代码块内讨论标记或普通同事正常唤起不误杀: %s", (text) => {
    expect(hasOwnMachineReplyText(text)).toBe(false);
    expect(detectOwnMachineReply({ text })).toBeUndefined();
  });
});
