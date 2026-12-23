---
name: multica-final-reply
description: 在 Multica 的 Slack Task Router 需要向原线程发送已获授权的最终答复时使用，涵盖成功、失败、阻塞和部分完成；用标准 Markdown 撰写正文并通过一键脚本完成统计采集、Footer 组装与发送。
---

# Multica 最终回复

仅供 Multica 的 Slack Task Router 使用。本轮需要向原线程发送已获授权的最终答复时调用（成功、失败、阻塞、部分完成均适用）；是否介入遵循 Agent Prompt。

## 一键发送流程（1 轮完成，无需 `--dry-run`）

1. **直接撰写标准 Markdown 正文**（写入任务临时文件，如 `reply.md`）：
   - **语气与结构**：默认中文，像熟悉业务的同事在 Slack 说话。第一句直接给结论或结果，省掉客套、复述需求和“我来帮你”；简单事一两句说清，复杂事先结论后关键证据；短句/列表项末尾默认省略句号；不复述工具调用流水账；不重复 Footer 里的统计和 PR 链接；不固定追加“需要我继续吗”。
   - **Markdown 语法**：用 `**粗体**`、`[对象名](URL)`（不要裸贴 URL 或混入 `<URL|标题>`）、标准列表、反引号代码和 `:emoji:`。**不要手写 Block Kit JSON 或 fallback 文本**，脚本会自动编译、校验语法并保留 Slack 通知门禁。
   - **PR Review 任务**：先按需读 [PR Review 回执](references/pr-review-receipt.md)，只发简短回执（结论、各级问题数、review 链接）。
2. **执行一键发送脚本**（脚本在发送前一刻自动并发采集 `run_context` 与新追问检查、组装 `markdown` block + `context` Footer + `fallback` 并以 `user` 身份直发原 thread，发完自动并发回写简短 Multica Issue 评论并清除触发消息上的启动表情 `lark_onesecond`）：

```bash
python3 <本 Skill 路径>/scripts/send_reply.py \
  --issue <当前 Issue UUID> \
  --issue-identifier <如 GRM-2297> \
  --channel <eventPayload.channelId> \
  --thread-ts <eventPayload.threadTs> \
  --after-ts <eventPayload.messageTs> \
  --auto-issue-comment \
  --body-file <reply.md>
```

- **发送前追问闸门**：传入 `--after-ts <eventPayload.messageTs>` 时，若原线程有更新的 `@` 追问，脚本会返回退出码 `3` 与 `pending_followups`（未发 Slack，也不会提前清表情）；直接顺手补查并合并进 `reply.md` 后追加 `--ignore-followups`（并可附带 `--clear-reaction-ts <追问 ts>` 一并清理追问消息的启动表情）重发即可，避免漏答和排队。
- **自动回写 Multica 评论与清启动表情**：加 `--auto-issue-comment`（若由评论触发，同时传 `--issue-comment-parent <触发评论 UUID>`）和 `--after-ts <eventPayload.messageTs>`，发完 Slack 后脚本自动并发写入简短回执并移除触发消息的 `lark_onesecond` 启动表情（需保留表情时传 `--keep-reaction`），无需再额外调 `multica issue comment add` 或手动删表情；发送成功后立即结束。
- 本轮实际创建或推送了 PR 时追加 `--pr 'owner/repo#编号:分支名'`（可重复）；仅有分支无 PR 时追加 `--branch 'owner/repo:分支名'`（排除仅讨论或失败的 PR）。
- 发送身份固定为 User；已获授权的原线程回复**直接发送，不要先跑 `--dry-run`**。
- 发送成功后立即结束，不再追加或更新 Footer；若返回 `operation_status=unknown`，先回读原线程确认是否已发出，绝不自动重发。

## 常用 Emoji 速查（直接选用，无需查目录）

日常回复默认自然配 1 个贴合本句语境的表情（内容多且语气切换时可用 2 个）。**以 `c-` 酷安系列为主、`lark_` 系列补足工作状态语义**，按微语境单选，不把同一个表情当万能收尾。

- **语境边界**：严肃线上事故、客户损失、安全隐私或正式争议场合**保持克制或省略**（优先 0 表情）；`:c-hehe:` 是阴阳搞怪脸，**正常温和微笑用 `:c-weixiao:`**；搞怪/阴阳类（`banter` 档，如 `:c-hehe:`、`:c-caidao:`、`:c-yinxian:`、`:c-koubi:`、`:c-bishi:`、`:c-ruo:`、`:c-pyjiaoyi:`、`:c-lvmao:` 等）**仅在熟人玩梗、轻松吐槽或自嘲时偶尔使用，不用于严肃协作或冒犯他人工作**（完整分级见指南）。

| 微语境 | 优先选 `c-`（附画面与细微语气） | `lark_` / 少量保留补充 |
| --- | --- | --- |
| 收到、确认、没问题 | `:c-ok:`（OK手势 · 收到/妥了/没问题） | `:shoudao:`、`:mingbai:` |
| 事实问答、查证解释、日常说明 | `:c-weixiao:`（猫嘴微笑 · 温和答完）、`:c-xiaoyan:`（笑眼 · 轻松收尾） | `:gude:`（顺手点个赞，勿独占所有回复） |
| 修好验证、漂亮搞定、值得庆祝 | `:c-ye:`（比耶 · 搞定）、`:c-huanhu:`（欢呼 · 大功告成）、`:c-ku:`（墨镜金链 · 丝滑解决）、`:c-nb:`（牛啤 · 夸厉害/神操作） | `:lark_ai_nailed_it_zh_v2:`（稳稳拿下） |
| 阶段完成 / 推进协作 | `:c-baoquan:`（抱拳 · 配合顺利/致谢） | `:lark_checkmark:`（部分完成、还有后续）、`:lark_gogogo_v4:`（准备开干/推进） |
| PR Review 认可、赞同方案 | `:c-qiang:`（大拇指 · 认可/Approve）、`:c-ok:`（没问题） | `:lark_lgtm_v3:`（PR 无阻塞过审） |
| 排查发现线索、暗中观察 | `:c-6:`（墙后探头偷看 · 发现线索/盯着看）、`:c-jizhi:`（托下巴机智 · 看穿根因/想到解法） | `:bug_eyes:`（可选备选） |
| 权衡取舍、待澄清、有疑问 | `:c-tuosai:`（闭眼托腮 · 思考取舍）、`:c-yiwen:`（三问号 · 缺信息/待确认） | — |
| Review 提问题、提醒风险、棘手卡点 | `:c-zhoumei:`（皱眉 · 有风险/需改）、`:c-han:`（滴汗 · 略棘手/尴尬）、`:c-wunai:`（摊手 · 客观受限） | `:lark_attention:`（重点风险提醒） |
| 自嘲吐槽、离谱反转、踩坑认栽 | `:c-huaji:`（经典滑稽 · 懂的都懂）、`:c-liuhanhuaji:`（流汗滑稽 · 离谱/小心吐槽）、`:c-doge:`（狗头 · 玩梗保命）、`:c-xiaoku:`（笑哭 · 又好笑又离谱）、`:c-wulian:`（捂脸 · 认栽无语）、`:c-20:`（笑脸面具下大哭 · 表面稳住实则破防） | `:lark_facepalm:` |
| 搞怪、阴阳、熟人玩梗（限已有玩笑氛围） | `:c-hehe:`（阴阳呵呵 · 搞怪阴阳，勿当友好微笑）、`:c-yinxian:`（阴险坏笑 · 抖机灵调侃）、`:c-caidao:`（菜刀 · 玩笑“想刀人”）、`:c-koubi:`（抠鼻 · 冷漠嫌弃吐槽）、`:c-shounuehuaji:`（鼻青脸肿滑稽 · 被毒打自嘲） | — |
| 围观吃瓜、惊喜、致谢与小遗憾 | `:c-23:`（喝茶看戏 · 淡定吃瓜）、`:c-jingya:`（惊讶 · 意外发现）、`:c-meigui:`（玫瑰 · 致谢支持）、`:c-33:`（桌沿探头可怜 · 小疏漏认错）、`:c-xinsui:`（心碎 · 小遗憾自嘲）、`:c-40:`（哭脸面具下偷笑 · 假哭暗爽，限熟人） | `:lark_wow:`、`:lark_clap:` |

## 按需 References（默认不读）

| 文件 | 读取时机 |
| --- | --- |
| [PR Review 回执](references/pr-review-receipt.md) | 仅 PR Review / 复审任务读取 |
| [Footer 展示](references/footer-display.md) | 仅排查或调整 Footer 口径时读取（`send_reply.py` 已内置全部规则） |
| [Emoji 完整指南](references/emoji-guide.md) | 仅速查表不够贴切、需挑长尾 `c-` / `lark_` / `bug_` 表情或核对画面含义与语境分级时读取 |
| [完整 Emoji 目录](references/emoji-catalog.json) | 仅核实冷门自定义表情是否存在时按名称检索，不整份读取 |
