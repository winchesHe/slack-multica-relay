# Footer 展示

组装完整正文、Footer context blocks 和包含同样信息的 fallback。每个 PR 单独一行，PR 按完整 URL 去重；仓库只显示 repo，查询、去重和链接使用完整 owner/repo。有分支信息时保留分支，正文中的 GitHub PR 链接自动提取到底部 GitHub 行，无成果时省略对应行。

- 主状态行：`:agent_time: 耗时 · 小 win <动态奥特曼> · <大白话简述> · :agent_multica_muted: <issue_url|issue_identifier>`。按实际有效字段拼接，**不展示 tools 数、skills 数、模型名、token 和缓存率**。
- 机器人署名与动态动画：对外统一展示 `小 win <4 联奥特曼动画>`（fallback 为 `小 win`）：
  - 日间（Asia/Shanghai `05:00–23:59`）随机从以下三组挑一组：
    - 动感光波：`:xiaowin-beam_1::xiaowin-beam_2::xiaowin-beam_3::xiaowin-beam_4:`
    - 光之国巡航：`:xiaowin-fly_1::xiaowin-fly_2::xiaowin-fly_3::xiaowin-fly_4:`
    - 暴打 Bug 怪兽：`:xiaowin-bug_1::xiaowin-bug_2::xiaowin-bug_3::xiaowin-bug_4:`
  - 深夜（Asia/Shanghai `00:00–04:59`）固定切换为胸口闪红灯：`:xiaowin-red_1::xiaowin-red_2::xiaowin-red_3::xiaowin-red_4:`。
- 内容简述：由回复末尾隐藏注释 `<!-- slack-footer:note 10到20字大白话简述 -->` 提供（Relay 自动剥离注释、单行归一化并截断至 ≤ 60 字），未提供时省略。
- Multica 入口：当 `issue_identifier`、`issue_url` 同时存在时，在主状态行末尾追加 ` · :agent_multica_muted: <issue_url|issue_identifier>`，例如 ` · :agent_multica_muted: <https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001|GRM-87>`。fallback 同样保留编号与实际 URL；缺少链接字段时省略。
- GitHub PR / 分支行（同小 win 规则，支持可选动作简述）：
  - 显式指令：`<!-- slack-footer:pr owner/repo#编号[:分支名][ | 简短动作说明] -->` 与 `<!-- slack-footer:branch owner/repo:分支名[ | 简短动作说明] -->`（动作说明 ≤ 40 字，例如 `已 Approve`、`新建 PR，补齐单测`、`推送修复`），渲染为 `:agent_mdi_github: repo · [\`分支\` · ][动作说明 · ]<完整 PR URL|PR #编号>`（PR 链接统一放最右侧）；
  - 自动兜底：非代码块正文中的 `https://github.com/owner/repo/pull/编号` 链接会自动提取（单条最多 8 个，按 URL 去重并优先保留显式指令里的分支与动作说明）；
  - **零额外工具调用**：主简述与 PR 动作说明均在撰写回复时顺手按本轮已有上下文生成，**禁止为填底栏额外调用 `gh` / `git` 等工具去查内容**；手头没掌握分支或动作时直接省略对应段。

## Footer 示例

以下 context blocks 追加到正文 blocks 后（虚构示例）：

```json
[
  {
    "type": "context",
    "elements": [
      {
        "type": "mrkdwn",
        "text": ":agent_time: 2分10秒 · 小 win :xiaowin-beam_1::xiaowin-beam_2::xiaowin-beam_3::xiaowin-beam_4: · 审完 4 个 PR 全部 Approve · :agent_multica_muted: <https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001|GRM-87>"
      }
    ]
  },
  {
    "type": "context",
    "elements": [
      {
        "type": "mrkdwn",
        "text": ":agent_mdi_github: app · `feature/example` · <https://github.com/example/app/pull/123|PR #123>"
      }
    ]
  }
]
```

对应的 fallback 片段（追加到正文 fallback 后）：

```text
耗时 2分10秒 · 小 win · 审完 4 个 PR 全部 Approve · GRM-87 https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001
app · feature/example · PR #123 https://github.com/example/app/pull/123
```

只对普通文本转义，不把链接定界符整体转成 `&lt;` / `&gt;`。
