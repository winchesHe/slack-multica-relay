import { describe, expect, it } from "vitest";
import {
  buildPlainTextFallbackChunks,
  compileInlineToRichText,
  compileMarkdownToSlack,
  isSlackBlocksRejectedError,
  validateSlackBlocks,
  type ContextBlock,
  type SlackBlock,
} from "../src/slack-rich-text.js";

function assertAllChunksValid(blocksList: readonly (readonly SlackBlock[])[]) {
  for (const blocks of blocksList) {
    const res = validateSlackBlocks(blocks);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  }
}

describe("slack-rich-text inline CJK compiler", () => {
  it("handles CJK punctuation and hanzi directly adjacent to bare URLs without swallowing or injecting spaces", () => {
    const cases: Array<{
      input: string;
      expected: unknown[];
    }> = [
      {
        input: "PR：https://github.com/org/repo/pull/123",
        expected: [
          { type: "text", text: "PR：" },
          { type: "link", url: "https://github.com/org/repo/pull/123" },
        ],
      },
      {
        input: "详见https://github.com/org/repo/pull/123",
        expected: [
          { type: "text", text: "详见" },
          { type: "link", url: "https://github.com/org/repo/pull/123" },
        ],
      },
      {
        input: "（https://github.com/org/repo/pull/123）",
        expected: [
          { type: "text", text: "（" },
          { type: "link", url: "https://github.com/org/repo/pull/123" },
          { type: "text", text: "）" },
        ],
      },
      {
        input: "（见https://a.com/x，已合并）",
        expected: [
          { type: "text", text: "（见" },
          { type: "link", url: "https://a.com/x" },
          { type: "text", text: "，已合并）" },
        ],
      },
      {
        input: "https://a.com/x已合并",
        expected: [
          { type: "link", url: "https://a.com/x" },
          { type: "text", text: "已合并" },
        ],
      },
      {
        input: "【https://a.com/x?a=1&b=2#sec】",
        expected: [
          { type: "text", text: "【" },
          { type: "link", url: "https://a.com/x?a=1&b=2#sec" },
          { type: "text", text: "】" },
        ],
      },
      {
        input: "“https://a.com/x”和「https://b.com/y」",
        expected: [
          { type: "text", text: "“" },
          { type: "link", url: "https://a.com/x" },
          { type: "text", text: "”和「" },
          { type: "link", url: "https://b.com/y" },
          { type: "text", text: "」" },
        ],
      },
      {
        input: "详见https://a.com/1**重要**",
        expected: [
          { type: "text", text: "详见" },
          { type: "link", url: "https://a.com/1" },
          { type: "text", text: "重要", style: { bold: true } },
        ],
      },
      {
        input: "(https://en.wikipedia.org/wiki/Foo_(bar))",
        expected: [
          { type: "text", text: "(" },
          { type: "link", url: "https://en.wikipedia.org/wiki/Foo_(bar)" },
          { type: "text", text: ")" },
        ],
      },
      {
        input: "见 https://a.com/path.",
        expected: [
          { type: "text", text: "见 " },
          { type: "link", url: "https://a.com/path" },
          { type: "text", text: "." },
        ],
      },
    ];

    for (const c of cases) {
      const res = compileInlineToRichText(c.input);
      expect(res.elements, c.input).toEqual(c.expected);
    }
  });

  it("resolves CommonMark CJK punctuation emphasis bugs without leaking literal markers", () => {
    const res1 = compileInlineToRichText(
      "**缺人工 Approve（分支规则）**导致一直未合入，且是**（关键）**原因",
    );
    expect(res1.elements).toEqual([
      {
        type: "text",
        text: "缺人工 Approve（分支规则）",
        style: { bold: true },
      },
      { type: "text", text: "导致一直未合入，且是" },
      { type: "text", text: "（关键）", style: { bold: true } },
      { type: "text", text: "原因" },
    ]);

    const res2 = compileInlineToRichText(
      "：**Approve**；：*Approve*；~~（旧方案）~~已废弃（**重要**）***极重要***说明",
    );
    expect(res2.elements).toEqual([
      { type: "text", text: "：" },
      { type: "text", text: "Approve", style: { bold: true } },
      { type: "text", text: "；：" },
      { type: "text", text: "Approve", style: { italic: true } },
      { type: "text", text: "；" },
      { type: "text", text: "（旧方案）", style: { strike: true } },
      { type: "text", text: "已废弃（" },
      { type: "text", text: "重要", style: { bold: true } },
      { type: "text", text: "）" },
      { type: "text", text: "极重要", style: { bold: true, italic: true } },
      { type: "text", text: "说明" },
    ]);

    // 嵌套与连续星号边界
    expect(compileInlineToRichText("**粗体含 *斜体***").elements).toEqual([
      { type: "text", text: "粗体含 ", style: { bold: true } },
      { type: "text", text: "斜体", style: { bold: true, italic: true } },
    ]);
    expect(compileInlineToRichText("**中文***说明*").elements).toEqual([
      { type: "text", text: "中文", style: { bold: true } },
      { type: "text", text: "说明", style: { italic: true } },
    ]);
    expect(
      compileInlineToRichText(
        "**粗体里含 `code` 和 [PR #1](https://github.com/a/b/pull/1) 以及 :gude:**",
      ).elements,
    ).toEqual([
      { type: "text", text: "粗体里含 ", style: { bold: true } },
      { type: "text", text: "code", style: { bold: true, code: true } },
      { type: "text", text: " 和 ", style: { bold: true } },
      {
        type: "link",
        url: "https://github.com/a/b/pull/1",
        text: "PR #1",
        style: { bold: true },
      },
      { type: "text", text: " 以及 ", style: { bold: true } },
      { type: "emoji", name: "gude" },
    ]);
  });

  it("avoids emphasis false positives on math, snake_case, spaces, and escapes", () => {
    const res = compileInlineToRichText(
      "算式 a * b * c 与 2*3*4，变量 foo_bar_baz 和 foo__bar__baz，未闭合 5*3，转义 \\*星号\\*",
    );
    expect(res.elements).toEqual([
      {
        type: "text",
        text: "算式 a * b * c 与 2*3*4，变量 foo_bar_baz 和 foo__bar__baz，未闭合 5*3，转义 *星号*",
      },
    ]);
  });

  it("protects inline code spans from URL, emphasis, mention, emoji, and file:// rewriting", () => {
    const res = compileInlineToRichText(
      "保护 `<https://keep.me|raw>`、`PR：https://keep.me`、`**not bold**`、`@channel`、`file:///Users/a/b.ts`、`:gude:` 与 `` `nested` ``",
    );
    expect(res.warnings).toEqual([]);
    expect(res.suppressedBroadcasts).toEqual([]);
    expect(res.elements).toEqual([
      { type: "text", text: "保护 " },
      { type: "text", text: "<https://keep.me|raw>", style: { code: true } },
      { type: "text", text: "、" },
      { type: "text", text: "PR：https://keep.me", style: { code: true } },
      { type: "text", text: "、" },
      { type: "text", text: "**not bold**", style: { code: true } },
      { type: "text", text: "、" },
      { type: "text", text: "@channel", style: { code: true } },
      { type: "text", text: "、" },
      { type: "text", text: "file:///Users/a/b.ts", style: { code: true } },
      { type: "text", text: "、" },
      { type: "text", text: ":gude:", style: { code: true } },
      { type: "text", text: " 与 " },
      { type: "text", text: "`nested`", style: { code: true } },
    ]);
  });

  it("parses Markdown links, Slack mrkdwn links, styled links, emojis, mentions, and strips file:// or unsafe links", () => {
    const res = compileInlineToRichText(
      [
        "详见<https://github.com/org/repo/pull/1|PR #1>和<https://example.com/a>，",
        "以及[**PR #2**](https://github.com/org/repo/pull/2)和[`http.ts`](https://github.com/org/repo/blob/main/http.ts)，",
        "百科[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))，图![架构](https://example.com/a.png)，",
        "本地[http.ts:42](file:///Users/me/src/http.ts:42)与[`a.ts`](/Users/me/a.ts)与file:///Users/me/b.ts：ok，",
        "不安全[点我](javascript:alert(1))，",
        "通知<@U0123ABCD|winches>在<#C0123ABCD|general>排查完成:gude::pacman_1::pacman_2:，",
        "时间12:30:00与泛型List<String> && a < b",
      ].join(""),
    );

    expect(res.warnings).toContain("file_link_stripped");
    expect(res.warnings).toContain("non_http_link_downgraded");
    expect(res.elements).toEqual([
      { type: "text", text: "详见" },
      { type: "link", url: "https://github.com/org/repo/pull/1", text: "PR #1" },
      { type: "text", text: "和" },
      { type: "link", url: "https://example.com/a" },
      { type: "text", text: "，以及" },
      {
        type: "link",
        url: "https://github.com/org/repo/pull/2",
        text: "PR #2",
        style: { bold: true },
      },
      { type: "text", text: "和" },
      {
        type: "link",
        url: "https://github.com/org/repo/blob/main/http.ts",
        text: "http.ts",
        style: { code: true },
      },
      { type: "text", text: "，百科" },
      {
        type: "link",
        url: "https://en.wikipedia.org/wiki/Foo_(bar)",
        text: "Wiki",
      },
      { type: "text", text: "，图" },
      { type: "link", url: "https://example.com/a.png", text: "架构" },
      { type: "text", text: "，本地http.ts:42与" },
      { type: "text", text: "a.ts", style: { code: true } },
      { type: "text", text: "与b.ts：ok，不安全点我，通知" },
      { type: "user", user_id: "U0123ABCD" },
      { type: "text", text: "在" },
      { type: "channel", channel_id: "C0123ABCD" },
      { type: "text", text: "排查完成" },
      { type: "emoji", name: "gude" },
      { type: "emoji", name: "pacman_1" },
      { type: "emoji", name: "pacman_2" },
      { type: "text", text: "，时间12:30:00与泛型List<String> && a < b" },
    ]);
  });

  it("gates @channel/@here/@everyone and subteam mentions by default, and permits when explicitly enabled", () => {
    const input =
      "请 @here、@channel、<!everyone> 与 <!subteam^S0123TEAM|@grm-team> 关注，邮箱 dev@channel.io 不受影响";

    const gated = compileInlineToRichText(input);
    expect(gated.suppressedBroadcasts).toEqual(["here", "channel", "everyone"]);
    expect(gated.suppressedUsergroups).toEqual(["S0123TEAM"]);
    expect(gated.warnings).toEqual([
      "broadcast_suppressed:here",
      "broadcast_suppressed:channel",
      "broadcast_suppressed:everyone",
      "usergroup_suppressed:S0123TEAM",
    ]);
    // 不产出任何 broadcast / usergroup 节点
    expect(
      gated.elements.some((e) => e.type === "broadcast" || e.type === "usergroup"),
    ).toBe(false);
    expect(gated.elements).toEqual([
      {
        type: "text",
        text: "请 @here、@channel、@everyone 与 @grm-team 关注，邮箱 dev@channel.io 不受影响",
      },
    ]);

    const allowed = compileInlineToRichText(input, {
      allowBroadcast: true,
      allowUsergroupMention: true,
    });
    expect(allowed.suppressedBroadcasts).toEqual([]);
    expect(allowed.suppressedUsergroups).toEqual([]);
    expect(allowed.elements).toEqual([
      { type: "text", text: "请 " },
      { type: "broadcast", range: "here" },
      { type: "text", text: "、" },
      { type: "broadcast", range: "channel" },
      { type: "text", text: "、" },
      { type: "broadcast", range: "everyone" },
      { type: "text", text: " 与 " },
      { type: "usergroup", usergroup_id: "S0123TEAM" },
      { type: "text", text: " 关注，邮箱 dev@channel.io 不受影响" },
    ]);
  });
});

describe("slack-rich-text block compiler Golden Snapshots", () => {
  it("compiles a complete real-world Slack Router reply with headings, lists, quotes, code, divider, and footer", () => {
    const markdown = [
      "### 核验结果 :gude:",
      "结论：**缺人工 Approve（分支规则）**导致未合入，PR：https://github.com/MoeGolibrary/app/pull/132）",
      "",
      "1. 第一步：确认[PR #132](https://github.com/MoeGolibrary/app/pull/132)已通过 CI",
      "   - [x] 单测通过",
      "   - [ ] 等待 Owner 确认",
      "",
      "2. 第二步：合入后观察 `api/multica/events` 日志",
      "",
      "> 引用说明：**关键点**见详见https://example.com/doc",
      "> - 引用内列表项",
      "",
      "```ts",
      "const raw = 'PR：https://keep.me **no-bold** @channel';",
      "```",
      "",
      "---",
      "",
      "已完成排查，请 @here 知悉（门禁应降级为纯文本）",
    ].join("\n");

    const footerBlocks: ContextBlock[] = [
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: ":agent_time: 15秒 · :agent_mdi_robot_outline_muted: win's bot :pacman_1::pacman_2::pacman_3::pacman_4: · :agent_tool: 3 tools · :agent_multica_muted: <https://multica.example/grm/issues/1|GRM-1>",
          },
        ],
      },
    ];
    const footerFallbackLines = [
      "耗时 15秒 · win's bot · 3 tools · GRM-1 https://multica.example/grm/issues/1",
    ];

    const result = compileMarkdownToSlack(markdown, {
      footerBlocks,
      footerFallbackLines,
    });

    expect(result.chunks).toHaveLength(1);
    expect(result.suppressedBroadcasts).toEqual(["here"]);
    assertAllChunksValid(result.chunks.map((c) => c.blocks));

    const chunk = result.chunks[0]!;
    expect(chunk.blocks).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "核验结果 ", style: { bold: true } },
              { type: "emoji", name: "gude" },
              { type: "text", text: "\n结论：" },
              {
                type: "text",
                text: "缺人工 Approve（分支规则）",
                style: { bold: true },
              },
              { type: "text", text: "导致未合入，PR：" },
              {
                type: "link",
                url: "https://github.com/MoeGolibrary/app/pull/132",
              },
              { type: "text", text: "）" },
            ],
          },
          {
            type: "rich_text_list",
            style: "ordered",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "第一步：确认" },
                  {
                    type: "link",
                    url: "https://github.com/MoeGolibrary/app/pull/132",
                    text: "PR #132",
                  },
                  { type: "text", text: "已通过 CI" },
                ],
              },
            ],
          },
          {
            type: "rich_text_list",
            style: "bullet",
            indent: 1,
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "☑ 单测通过" }],
              },
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "☐ 等待 Owner 确认" }],
              },
            ],
          },
          {
            type: "rich_text_list",
            style: "ordered",
            offset: 1,
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "第二步：合入后观察 " },
                  {
                    type: "text",
                    text: "api/multica/events",
                    style: { code: true },
                  },
                  { type: "text", text: " 日志" },
                ],
              },
            ],
          },
          {
            type: "rich_text_quote",
            elements: [
              { type: "text", text: "引用说明：" },
              { type: "text", text: "关键点", style: { bold: true } },
              { type: "text", text: "见详见" },
              { type: "link", url: "https://example.com/doc" },
              { type: "text", text: "\n• 引用内列表项" },
            ],
          },
          {
            type: "rich_text_preformatted",
            elements: [
              {
                type: "text",
                text: "const raw = 'PR：https://keep.me **no-bold** @channel';",
              },
            ],
          },
        ],
      },
      { type: "divider" },
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              {
                type: "text",
                text: "已完成排查，请 @here 知悉（门禁应降级为纯文本）",
              },
            ],
          },
        ],
      },
      ...footerBlocks,
    ]);

    // Fallback 中广播已被零宽字符中和，且包含 Footer fallback 信息
    expect(chunk.fallbackText).toContain("@\u200Bhere");
    expect(chunk.fallbackText).not.toContain("<!here>");
    expect(chunk.fallbackText).toContain(footerFallbackLines[0]!);
  });

  it("compiles first GFM table to native Slack table block and degrades second table cleanly", () => {
    const markdown = [
      "| 项目 | 状态 | 链接 |",
      "| :--- | :---: | ---: |",
      "| 编译器 | **通过** :gude: | [PR #1](https://example.com/pr/1) |",
      "| 转义\\|列 | 纯文本 | `a | b` |",
      "| 空值行 | | |",
      "",
      "| 第二张表 | 数值 |",
      "| --- | --- |",
      "| 耗时 | 15s |",
    ].join("\n");

    const res = compileMarkdownToSlack(markdown);
    expect(res.chunks).toHaveLength(1);
    expect(res.warnings).toContain("extra_table_degraded");
    assertAllChunksValid(res.chunks.map((c) => c.blocks));

    const [firstBlock, secondBlock] = res.chunks[0]!.blocks;
    expect(firstBlock).toEqual({
      type: "table",
      rows: [
        [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "项目", style: { bold: true } }],
              },
            ],
          },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "状态", style: { bold: true } }],
              },
            ],
          },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "链接", style: { bold: true } }],
              },
            ],
          },
        ],
        [
          { type: "raw_text", text: "编译器" },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "通过", style: { bold: true } },
                  { type: "text", text: " " },
                  { type: "emoji", name: "gude" },
                ],
              },
            ],
          },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  {
                    type: "link",
                    url: "https://example.com/pr/1",
                    text: "PR #1",
                  },
                ],
              },
            ],
          },
        ],
        [
          { type: "raw_text", text: "转义|列" },
          { type: "raw_text", text: "纯文本" },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [{ type: "text", text: "a | b", style: { code: true } }],
              },
            ],
          },
        ],
        [
          { type: "raw_text", text: "空值行" },
          { type: "raw_text", text: " " },
          { type: "raw_text", text: " " },
        ],
      ],
      column_settings: [
        { align: "left", is_wrapped: true },
        { align: "center", is_wrapped: true },
        { align: "right", is_wrapped: true },
      ],
    });

    // 第二张表自动降级为结构化 bullet 列表，避免触发 Slack 每条消息仅允许 1 个 table block 的限制
    expect(secondBlock).toEqual({
      type: "rich_text",
      elements: [
        {
          type: "rich_text_list",
          style: "bullet",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "第二张表", style: { bold: true } },
                { type: "text", text: "：耗时 · " },
                { type: "text", text: "数值", style: { bold: true } },
                { type: "text", text: "：15s" },
              ],
            },
          ],
        },
      ],
    });
  });

  it("degrades oversized tables (>20 cols) gracefully without violating Slack limits", () => {
    const cols = Array.from({ length: 22 }, (_, i) => `C${i + 1}`);
    const sep = cols.map(() => "---");
    const row = cols.map((_, i) => `V${i + 1}`);
    const markdown = [
      `| ${cols.join(" | ")} |`,
      `| ${sep.join(" | ")} |`,
      `| ${row.join(" | ")} |`,
    ].join("\n");

    const res = compileMarkdownToSlack(markdown);
    expect(res.warnings).toContain("oversized_table_degraded");
    expect(res.chunks[0]!.stats.tableCount).toBe(0);
    assertAllChunksValid(res.chunks.map((c) => c.blocks));
  });

  it("closes unclosed code fences gracefully with warning instead of crashing", () => {
    const markdown = "排查日志：\n```text\nline 1\nline 2";
    const res = compileMarkdownToSlack(markdown);
    expect(res.warnings).toContain("unclosed_code_fence_closed");
    assertAllChunksValid(res.chunks.map((c) => c.blocks));
    expect(res.chunks[0]!.blocks).toEqual([
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [{ type: "text", text: "排查日志：" }],
          },
          {
            type: "rich_text_preformatted",
            elements: [{ type: "text", text: "line 1\nline 2" }],
          },
        ],
      },
    ]);
  });

  it("chunks long messages safely and attaches Footer only to the final chunk", () => {
    const paragraphs = Array.from(
      { length: 12 },
      (_, idx) => `第 ${idx + 1} 段：${"中".repeat(220)}`,
    );
    const footerBlocks: ContextBlock[] = [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: ":agent_time: 10秒" }],
      },
    ];
    const res = compileMarkdownToSlack(paragraphs.join("\n\n"), {
      maxCharsPerBlock: 600,
      maxCharsPerMessage: 1200,
      footerBlocks,
      footerFallbackLines: ["耗时 10秒"],
    });

    expect(res.chunks.length).toBeGreaterThan(2);
    expect(res.warnings).toContain("message_chunked");
    assertAllChunksValid(res.chunks.map((c) => c.blocks));

    for (let i = 0; i < res.chunks.length - 1; i += 1) {
      expect(res.chunks[i]!.blocks.some((b) => b.type === "context")).toBe(false);
      expect(res.chunks[i]!.fallbackText).not.toContain("耗时 10秒");
    }
    const last = res.chunks[res.chunks.length - 1]!;
    expect(last.blocks[last.blocks.length - 1]).toEqual(footerBlocks[0]);
    expect(last.fallbackText).toContain("耗时 10秒");
  });

  it("splits oversized code fences cleanly across preformatted blocks", () => {
    const bigCode = Array.from({ length: 40 }, (_, i) => `const line_${i} = "${"x".repeat(30)}";`).join("\n");
    const res = compileMarkdownToSlack(`\`\`\`ts\n${bigCode}\n\`\`\``, {
      maxCharsPerBlock: 500,
      maxCharsPerMessage: 1200,
    });
    expect(res.chunks.length).toBeGreaterThan(1);
    assertAllChunksValid(res.chunks.map((c) => c.blocks));
    const reconstructed = res.chunks
      .flatMap((c) => c.blocks)
      .flatMap((b) => (b.type === "rich_text" ? b.elements : []))
      .map((s) => (s.type === "rich_text_preformatted" ? s.elements[0].text : ""))
      .join("\n");
    expect(reconstructed).toBe(bigCode);
  });

  it("provides invalid_blocks detection and safe plain-text fallback chunks", () => {
    expect(isSlackBlocksRejectedError("invalid_blocks")).toBe(true);
    expect(isSlackBlocksRejectedError("msg_blocks_too_long")).toBe(true);
    expect(isSlackBlocksRejectedError("invalid_blocks_format")).toBe(true);
    expect(isSlackBlocksRejectedError("channel_not_found")).toBe(false);
    expect(isSlackBlocksRejectedError(undefined)).toBe(false);

    const fallbackChunks = buildPlainTextFallbackChunks(
      "请 <!channel> 看 [http.ts](file:///Users/a/http.ts) 和 [PR #1](https://example.com/1)",
      {
        maxFallbackChars: 200,
        footerFallbackLines: ["耗时 5秒 · win's bot"],
      },
    );
    expect(fallbackChunks.length).toBe(1);
    expect(fallbackChunks[0]!.text).toContain("@\u200Bchannel");
    expect(fallbackChunks[0]!.text).not.toContain("<!channel>");
    expect(fallbackChunks[0]!.text).not.toContain("file://");
    expect(fallbackChunks[0]!.text).toContain("PR #1 (https://example.com/1)");
    expect(fallbackChunks[0]!.text).toContain("耗时 5秒 · win's bot");
  });

  it("rejects empty markdown body and catches malformed Slack blocks in validator", () => {
    expect(() => compileMarkdownToSlack("   \n\t  ")).toThrow("empty_markdown_body");

    const invalidPayload = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "" },
              { type: "link", url: "file:///Users/a/b.ts" },
              { type: "emoji", name: "gude", style: { bold: true } },
            ],
          },
        ],
      },
    ] as unknown as SlackBlock[];

    const validation = validateSlackBlocks(invalidPayload);
    expect(validation.valid).toBe(false);
    expect(validation.errors.length).toBeGreaterThanOrEqual(3);
  });
});
