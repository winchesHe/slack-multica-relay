# Footer 展示

组装完整正文、Footer context blocks 和包含同样信息的 fallback。每个 PR 单独一行，PR 去重；仓库只显示 repo，查询、去重和链接使用完整 owner/repo。保留每个 PR 对应的分支，无成果时省略对应行。

- 统计行：`:agent_time: 耗时 · :agent_mdi_robot_outline_muted: win's bot <随机动画> · :agent_tool: N tools · :agent_skill: N skills`。按实际有效字段拼接，缺失及零次 tools/skills 隐藏，不展示模型名、token 和缓存率。
- Multica 入口：当 `issue_identifier`、`issue_url` 同时存在时，在统计行末尾追加 ` · :agent_multica_muted: <issue_url|issue_identifier>`，例如 ` · :agent_multica_muted: <https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001|GRM-87>`。它属于同一个 context block 的同一段 mrkdwn，不新增独立一行，也不放到 PR 行末尾；手机宽度不足时允许自然换行。统计字段全缺失时只展示入口，不加前导分隔符。入口只出现一次，PR 行继续放在下方；fallback 同样保留编号与实际 URL。缺少链接字段时省略入口，不自行补查或拼接猜测值。
- PR 行：`:agent_mdi_github: repo · 分支 · <完整 PR URL|PR #编号>`。分支放行内代码；普通文本按 Slack mrkdwn 转义，不改变真实链接。
- `duration_seconds` 截至采集时刻；tools 是已返回日志中的 tool_use 数量；skills 是从读取命令和返回 frontmatter 确认的 Skill 名称数，按名称去重；并行返回按名称与路径关联，无法确认的读取省略。统计不包含采集后的分析与发送，也不代表运行结束后的完整总量。
- 机器人署名：当 `statistics.model` 存在时，对外展示 `:agent_mdi_robot_outline_muted: win's bot <动画>`（fallback 为 `win's bot`），每次回复从 `:pacman_1::pacman_2::pacman_3::pacman_4:`、`:longdog_1::longdog_2::longdog_3::longdog_4:`、`:nyan_1::nyan_2::nyan_3::nyan_4:` 中随机选一组，不再透出底层模型名或服务档位。
- 运行记录只供组织回复，不将原始日志、凭据或私有路径发到 Slack。脚本返回的缺失字段不需要在面向用户的 Footer 中解释或占位。

## Footer 示例

以下两个 context blocks 追加到正文 blocks 后。内容均为虚构示例；实际值与缺失字段按上文处理。

```json
[
  {
    "type": "context",
    "elements": [
      {
        "type": "mrkdwn",
        "text": ":agent_time: 2分10秒 · :agent_mdi_robot_outline_muted: win's bot :pacman_1::pacman_2::pacman_3::pacman_4: · :agent_tool: 8 tools · :agent_skill: 2 skills · :agent_multica_muted: <https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001|GRM-87>"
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
耗时 2分10秒 · win's bot · 8 tools · 2 skills · GRM-87 https://multica.example/grm/issues/00000000-0000-4000-8000-000000000001
app · feature/example · PR #123 https://github.com/example/app/pull/123
```

只对普通文本转义，不把链接定界符整体转成 `&lt;` / `&gt;`。
