import { describe, expect, it } from "vitest";
import {
  CONVERSATIONAL_SUBTYPES,
  isSupportedMessage,
} from "../src/mentions.js";
import {
  extractSupplementalText,
  isRelayDeliveryMessage,
  isRelayProgressMessage,
  normalizeInboundSlackEvent,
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
