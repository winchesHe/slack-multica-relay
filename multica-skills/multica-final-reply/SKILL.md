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
- 本轮回复末尾另起一行顺手附 `<!-- slack-footer:note 10到20字大白话简述 -->`（或 `--note`）用于在底部小 win 动态 Footer 展示简述；涉及 PR/分支时可顺手附 `<!-- slack-footer:pr owner/repo#编号[:分支名] | 简短动作 -->` 或 `<!-- slack-footer:branch owner/repo:分支名 | 简短动作 -->`（正文里的 GitHub PR 链接也会自动提取；**均在写回复时按已有上下文顺手写就，绝不为填底栏额外调工具查询**）。
- 发送身份固定为 User；已获授权的原线程回复**直接发送，不要先跑 `--dry-run`**。
- 发送成功后立即结束，不再追加或更新 Footer；若返回 `operation_status=unknown`，先回读原线程确认是否已发出，绝不自动重发。

## 常用 Emoji 速查（直接选用，无需查目录）

日常回复默认自然配 1 个贴合本句语境的表情（内容多且语气切换时可用 2 个）。按 **T0 `xiaowin-*` 小 win 奥特曼系列（主力） → P1 `c-*` 酷安 + `lark_*` 工作状态（语义补位） → P2 选定自定义（`:shoudao:` / `:mingbai:` / `:gude:`）** 选用，**不再使用 `bug_*` 系列**，也不把同一个表情当万能收尾。

- **语境边界**：严肃线上事故、客户损失、安全隐私或正式争议场合**保持克制或省略**（优先 0 表情）；`:c-hehe:` 是阴阳搞怪脸，**正常温和微笑用 `:c-weixiao:`**；搞怪/阴阳类（`xiaowin` 诙谐档与 `c-` `banter` 档）**仅在熟人玩梗、轻松吐槽或自嘲时偶尔使用，不用于严肃协作或冒犯他人工作**（完整分级见指南）。

| 微语境 | T0 主力：`xiaowin-*`（优先） | P1 补位：`c-*` + `lark_*` / P2 自定义 |
| --- | --- | --- |
| 收到、确认、没问题 | `:xiaowin-gotit:`（敬礼收到/去查）、`:xiaowin-nice:`（竖拇指没问题） | P1 `:c-ok:`；P2 `:shoudao:`、`:mingbai:` |
| 事实问答、查证解释、日常说明 | `:xiaowin-nice:`（办妥/轻松收尾）、`:xiaowin-note:`（整理记录）、`:xiaowin-coffee:`（早安/日常续命） | P1 `:c-weixiao:`、`:c-xiaoyan:`；P2 `:gude:`（轻赞，勿独占） |
| 修好验证、搞定硬活、值得庆祝 | `:xiaowin-laser:`（修 PR/搞定硬活）、`:xiaowin-cheer:`（加油/庆祝上线）、`:xiaowin-nice:`（稳妥办好） | P1 `:c-ye:`、`:c-huanhu:`、`:c-ku:`、`:c-nb:`、`:lark_ai_nailed_it_zh_v2:` |
| 阶段完成 / 推进协作 / 正在赶工 | `:xiaowin-typing:`（敲代码/狂查日志）、`:xiaowin-gotit:`（接手推进）、`:xiaowin-hug:`（暖心致谢） | P1 `:c-baoquan:`、`:lark_checkmark:`、`:lark_gogogo_v4:` |
| PR Review 认可、赞同方案 | `:xiaowin-nice:`（认可/Approve）、`:xiaowin-laser:`（审完过关） | P1 `:lark_lgtm_v3:`（无阻塞过审）、`:c-qiang:` |
| 排查发现线索、暗中观察、思考取舍 | `:xiaowin-peek:`（暗中观察/盯进度）、`:xiaowin-thinking:`（琢磨/权衡排查）、`:xiaowin-note:`（小本本记下） | P1 `:c-6:`、`:c-jizhi:`、`:c-tuosai:`、`:c-yiwen:` |
| Review 提问题、提醒风险、棘手卡点 | `:xiaowin-stop:`（拦坑/风险红灯）、`:xiaowin-sweat:`（略棘手/擦汗）、`:xiaowin-shrug:`（客观受限摊手） | P1 `:lark_attention:`（重点风险）、`:c-zhoumei:`、`:c-han:`、`:c-wunai:` |
| 自嘲吐槽、离谱反转、踩坑认栽 | `:xiaowin-facepalm:`（捂脸叹气）、`:xiaowin-shock:`（瞳孔地震/震惊）、`:xiaowin-clown:`（小丑竟是我自己）、`:xiaowin-cry:`（卡通抹泪） | P1 `:c-huaji:`、`:c-doge:`、`:c-xiaoku:`、`:c-20:`、`:lark_facepalm:` |
| 搞怪、阴阳、熟人玩梗（限轻松氛围） | `:xiaowin-smug:`（小得意冷幽默）、`:xiaowin-eyebrow:`（挑眉·就这？）、`:xiaowin-clap:`（死鱼眼鼓掌）、`:xiaowin-sideeye:`（翻白眼）、`:xiaowin-shrug:`（早就说过吧） | P1 `:c-hehe:`、`:c-yinxian:`、`:c-caidao:`、`:c-koubi:` |
| 围观吃瓜、大笑、温暖、晚安 | `:xiaowin-melon:`（抱西瓜吃瓜）、`:xiaowin-haha:`（大笑）、`:xiaowin-hug:`（捧心陪伴）、`:xiaowin-sleepy:`（困了/等后续） | P1 `:c-23:`、`:c-meigui:`、`:c-33:`、`:c-40:`、`:lark_wow:`、`:lark_clap:` |

## 按需 References（默认不读）

| 文件 | 读取时机 |
| --- | --- |
| [PR Review 回执](references/pr-review-receipt.md) | 仅 PR Review / 复审任务读取 |
| [Footer 展示](references/footer-display.md) | 仅排查或调整 Footer 口径时读取（Relay 与 `send_reply.py` 已内置全部规则） |
| [Emoji 完整指南](references/emoji-guide.md) | 仅速查表不够贴切、需挑长尾 `xiaowin-*` / `c-*` / `lark_*` 表情或核对语境分级时读取 |
| [完整 Emoji 目录](references/emoji-catalog.json) | 仅核实冷门自定义表情是否存在时按名称检索，不整份读取 |
