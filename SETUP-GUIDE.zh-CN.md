# 配置与部署

同一源码支持 Vercel、EdgeOne Cloud Functions 和 Cloudflare Workers。比较平台时，每次只让一个部署接收同一个 Slack App 的事件，以免双重执行。

## 1. 专用资源

准备本项目专用的 Upstash Redis 和 QStash；不复用公司业务数据库。Redis 保存映射和写入状态；QStash 负责持久化事件、消费重试与失败队列。

按 [.env.example](.env.example) 配置环境变量。凭据放平台 Secret 配置，不提交到 Git。QStash 的 current/next signing key 用于校验消费请求，不能只校验一个自定义静态请求头。

## 2. Multica

以下 Prompt、回复 Skill 和回复身份配置针对 `Slack Task Router (Codex)`。配置其他智能体或小队时，单独确定其任务入口、instructions、Skills、结果接收位置与操作权限，不因使用 Relay 或 Slack 链接而继承 Router 的意图判断、静默、原 thread 回复及发布/部署限制。

- 在目标 Workspace 创建专用 Project 和 Agent，绑定需要使用的 Runtime。
- 将 [AGENT-PROMPT.md](AGENT-PROMPT.md) 仅同步为 Slack Task Router 的 instructions。
- 发布并绑定 [multica-slack-intent](multica-skills/multica-slack-intent/SKILL.md)、[multica-final-reply](multica-skills/multica-final-reply/SKILL.md) 及业务所需 Skills。工具认证与权限按实际绑定 Skill 配置；频道和发送者准入由 Relay 统一校验。
- 默认回复由 `multica-final-reply` 调用已绑定的 Slack Skill，以 User actor 发送到原 thread；凭据与身份预检遵循该 Slack Skill。启用下文可选 adapter 时，由 adapter 使用 `SLACK_USER_TOKEN` 发送。
- 回读 Agent 的 Runtime、权限和并发。初期并发2即可；Mac 休眠/断网会影响执行。
- 读取本地 Skills 和 Workspace 指派 Skills 的实际加载结果。数据库 Skill 数量不能单独说明任务可用能力。
- Relay 使用 MULTICA_PROJECT_ID/MULTICA_AGENT_ID 调用普通 Issue API；不再需要 Autopilot。

Agent instructions 写入任务工作目录 AGENTS.md。Multica daemon 为 Codex 准备任务环境；桌面聊天上下文不会自动复制。现有 Codex 适配器会自动批准工具请求，Prompt/Skills 只能构成行为合同；不可绕过的写审批需要执行端或工具端支持。

### Slack Task Router 最终回复与模型来源

[AGENT-PROMPT.md](AGENT-PROMPT.md) 指向 Router 已绑定的 `multica-final-reply`。默认由该 Skill 的 `scripts/run_context.py` 读取当前 run、所属 Agent 配置和运行日志，再按 [Footer 展示](multica-skills/multica-final-reply/references/footer-display.md) 通过 Slack Skill 发送；风格与表情沿用该 Skill 的 references。本地文件变更不会自动替换这些指令或线上绑定。

采集器在隔离运行中使用 `MULTICA_SERVER_URL`、`MULTICA_WORKSPACE_ID` 和 `MULTICA_TASK_ID`。任务链接使用 Agent 环境中的 `FINAL_REPLY_APP_URL`（HTTPS 网页根地址）和 `FINAL_REPLY_WORKSPACE_SLUG`；可用已有详情通过 `--issue-identifier`、`--workspace-slug`、`--app-url` 显式传入。缺少链接信息时省略链接，继续回复。

Relay 仍在准备单条事件时，用现有 PAT 读取一次配置并冻结到 `replyContext`，deadline 两秒。这个事件快照与发送前采集器读取的当前 Agent 配置是不同时间点的数据，都不能证明 run 实际使用的模型或计费档位。默认最终回复按采集器结果展示；下文可选 adapter 未收到本轮统计文件时，才使用事件快照显示配置模型及已知 Fast 标记。有有效本轮统计时不叠加旧模型行。

## 3. Slack App

使用专用 App 或明确获准复用的 App 接收需要的 message 事件。私有频道订阅 `message.groups`，并将接收 App 加入指定频道。Relay 的 reaction 操作优先使用 `SLACK_BOT_TOKEN`，未配置时使用 `SLACK_USER_TOKEN`；添加、读取和删除始终使用选中的同一身份，API 调用失败不会切换到另一 token。Agent 回复仍使用获准的 owner USER token。验收时分别核对 reaction 所属身份和回复消息的 `user`。

配置 Request URL 为 `https://<当前部署>/api/slack/events`，对应 Signing Secret 填入部署环境。新增 scopes 后重新安装。只修改已授权用于 Relay 的 App。

作者过滤使用 `users.info(event.user)` 返回的 `is_bot`，不按消息的 `bot_id`、`app_id` 或 `bot_message` 来源标记过滤。真人通过 User Token 发送的 App 消息可以继续触发，真正的 Bot 作者被忽略；编辑和删除仍不处理。作者查询沿用上述 Bot 优先、User 兜底的配置选择规则，选中的 Token 还需要 `users:read`，调用失败不切换身份。响应必须包含匹配的作者 ID 和布尔值 `is_bot`；查询失败或身份无法确认时返回可重试 503，不入队。查询最多700毫秒，队列发布最多2秒，并受2750毫秒入站剩余总预算限制。

`SLACK_TEAM_ID` 必填，`SLACK_TARGET_USER_IDS` 和 `SLACK_TARGET_SUBTEAM_IDS` 至少一个必填；`SLACK_ALLOWED_CHANNEL_IDS` 必须显式填写逗号分隔的频道 ID 或 `all`，缺失或空值拒绝启动。`SLACK_BLOCKED_CHANNEL_IDS`、`SLACK_ALLOWED_SENDER_IDS` 和 `SLACK_BLOCKED_SENDER_IDS` 可选，黑名单优先于白名单。后续问答仍需再次 mention。

## 4. Vercel

导入仓库，Framework 选 Other，安装使用 `pnpm install --frozen-lockfile`。入口位于 api/；vercel.json 设置消费函数60秒。配置环境变量，RELAY_CONSUMER_URL 必须是该部署的准确公网消费 URL。

不要把生产密钥配置到不可信分支的 Preview。若部署保护拦住 Slack/QStash，优先使用已配置的正式域名/生产部署；不要静默关闭项目全局保护。

## 5. EdgeOne

导入同一仓库，使用 Cloud Functions（Node.js），入口位于 cloud-functions/；不使用 Edge Functions 的受限运行环境。edgeone.json 设置消费函数60秒、海外新加坡区域和 public 静态目录。控制台需选择不含中国大陆的试验区域，以匹配海外依赖。

按当前平台支持选择 Node.js 版本；TypeScript 源码与依赖会由平台构建。配置与 Vercel 相同的变量，但使用本部署的 RELAY_CONSUMER_URL。

## 6. Cloudflare Workers

Worker 入口是 `src/cloudflare.ts`，配置在 `wrangler.jsonc`，使用同一套 QStash、Redis 和 `/api/` 路由。开发与构建默认 Node.js 24（最低 22.12），Worker 实际运行在 workerd；无需新增 Cloudflare Queues、KV 或 D1。

1. 安装依赖后运行 `pnpm exec wrangler login`，核对账号，并修改 `wrangler.jsonc` 的 Worker 名称。
2. 根据 [.env.example](.env.example) 配置 Relay 变量。普通 ID/URL 在 Wrangler `vars` 中维护，token/PAT/signing key 放 Secret Store，例如 `pnpm exec wrangler secret put SLACK_SIGNING_SECRET` 交互输入；不在 argv 或 Git 中放值。
3. `RELAY_CONSUMER_URL` 使用实际公开的 HTTPS `/api/queue/consume` 地址，与 QStash 验签 URL 完全一致；不得被交互登录或验证码拦截。
4. 执行 `pnpm test`、`pnpm lint`、`pnpm build:cf`。最后一项只构建，不发布。配置完成后执行 `pnpm deploy:cf`，再按下节逐阶段验收。域名变更需同步 consumer URL 和 Slack Events URL。

本地 `pnpm dev:cf` 可使用已忽略的 `.dev.vars`，但仍可能调用所配置的外部系统，应使用独立测试资源。Python reply adapter 与 ledger 在 Agent Runtime 中运行，不部署到 Worker。

## 7. 验收与比较

分别测健康请求、签名事件入队时间、队列到 Issue 的时间、Codex执行时间、最终Slack答复。浏览器访问快不代表Slack回调或入队快。

必须覆盖两个独立thread并发、同thread续问、重复投递、请求超时、创建响应丢失、失败保留、非允许频道/发送者拒绝、Runtime离线恢复。检查QStash失败队列，不能只看函数日志中的HTTP200。

队列中的消息包含Slack正文和附件元数据；Multica也保留内容。按实际需求设置访问权限与平台保留策略。Redis线程与消息状态保留90天，事件冻结正文保留24小时；超过保留窗口不保证重复判定；删除/更改Issue来源标识会影响恢复。

服务端创建/评论不提供完整的幂等接口。ambiguous\_\* 表示写入结果无法确认，需核对Multica；不要清空状态后直接重放。

## 验证记录要求

为每个平台分别保存 immutable commit、环境与地域、Slack 入站耗时、队列消费耗时、最终回复耗时和样本数量。完整回复包含 Agent Runtime 执行，不能只用该指标评定托管平台。

上线前至少回读：Slack Request URL 已验证、`RELAY_CONSUMER_URL` 指向同一部署、真实中文事件验签成功、owner 身份 reaction/回复正确、同 thread 追问复用 Issue、重复事件没有额外任务、临时 503 进入重试且 QStash DLQ 状态可见。Runtime 离线恢复必须单独实测，不能由普通队列重试或 HTTP 200 推断。

EdgeOne Cloud Functions 会把 `Request.body` 暴露为解析值，入口通过 `arrayBuffer()` 保留签名字节；Vercel 入口优先读取原始 Node stream。两边都不能用 `JSON.stringify(parsedBody)` 重建验签原文。

## 取消功能配置与验收

可选环境变量 `SLACK_CANCEL_KEYWORDS=cancel,取消`：未配置或空列表使用默认值；例如设置为 `stop,停止` 后只识别这两个词。取消权限直接复用 `SLACK_TARGET_USER_IDS`，用户组本身不授予权限。

继续使用现有 message 事件订阅。选中的 `SLACK_BOT_TOKEN` 或 `SLACK_USER_TOKEN` 需要同时具有 `reactions:read`、`reactions:write`，且能访问目标频道。取消只清理该身份的表情，切换 token 身份前添加的其他身份表情保留。无需增加 reaction 事件订阅。

在专用测试 thread 中启动任务，再由配置的用户回复 `@目标 取消`。检查运行状态变为 cancelled、原触发消息上所选 token 身份的 reaction 被清除、其他身份的 reaction 保留；已完成任务不应被改写或清理。取消结束后发送一条新的任务 mention，检查继续原卡。非授权用户发送取消指令应被忽略。

消费失败仍使用现有 QStash 重试与 DLQ：`cancellation_pending` 表示建卡/运行/终态仍待确认；`reaction_cleanup_failed` 表示任务可能已取消但清理未完成。补齐权限或修复上游后，重放原消息会从保存的阶段继续。`cancellation_new_run` 或 `cancellation_run_missing` 需要先人工核对 Multica，不应通过删除 KV 状态强行重建任务。

### Reaction token 配置迁移

旧部署的 `SLACK_REACTION_READ_TOKEN`、`SLACK_REACTION_TOKEN` 不再被新版本读取。上线前配置 `SLACK_BOT_TOKEN`；若使用 user 身份，将原 owner token 配置为 `SLACK_USER_TOKEN` 并留空 bot token。新版本部署成功后再删除旧变量，以便旧部署在切换期间仍能运行。

## 单条事件与可靠交付

Relay 将当前 mention 转交给 Agent，上下文由 Agent 按现有 Prompt 和 Skills 读取。每条事件只冻结其正文、附件安全元数据和模型配置快照，24 小时内相同事件重试复用；新的 mention 单独准备输入。已保存的 Issue/comment 通过稳定 marker 搜索恢复，不扫描整个 Project，旧 marker/裸 JSON 仍可恢复。

附件在入队前最多保留五个，字段为 `id`、`name`、`mime`、可选 `size` 和 `contentStatus: not_loaded`；private URL、缩略图、shares 和文件内容不进入 QStash/Redis 事件副本。字段长度有上限，超出数量时标记 `filesTruncated`。完整事件 envelope 上限 48 KiB，任务展示上限 64 KiB，引用展示最多 4 KiB。正文保存在 QStash、24 小时冻结副本及 Multica，应分别限制访问。

消费者遇到无效事件、损坏线程状态、scope 不匹配、映射歧义、确定性体积超限或 comment 查找超限时，返回 `action: rejected`、`retryable: false`，停止 QStash 重试。暂时性和结果不明的失败返回 503；耗尽后由 DLQ 保留处理责任。`created`、`comment_persisted`、Agent 完成和 Slack 送达分别验收。

## 可选确定性回复 adapter

默认的最终回复 Skill 保持原 Slack 发送流程。需要代码渲染和持久发送去重时，将最终发送步骤替换成 `scripts/slack-reply.py`；只用一个入口，不再同时调用 Slack Skill 的 send。

在 Agent Runtime 创建 owner-only 的私有 JSON，填写从 CLI 核对的真实 ID 和 server 地址，例如：

```json
{
  "displayName": "🤖 自动化助手",
  "agentId": "<Agent UUID>",
  "workspaceId": "<Workspace UUID>",
  "projectId": "<Project UUID>",
  "teamId": "<Slack Team ID>",
  "serverUrl": "https://multica.example.com",
  "icons": {"time": "⏱️", "model": "🤖", "tools": "🔧", "skills": "🪄", "github": "🔗", "multica": "↗️"}
}
```

`icons` 可省略或用当前 workspace 已确认存在的 shortcode 覆盖；`displayName` 是固定 attribution。该 JSON 不包含 token，放在仓库外或 `.private/` 中。adapter 使用 Runtime 已认证的 Multica CLI 和 `SLACK_USER_TOKEN`；后者需要 `chat:write` 及读取原 thread 做发送后核验的 history scope。

```bash
python3 scripts/slack-reply.py \
  --config /path/to/private/reply.json \
  --issue-id '<当前 Issue UUID>' \
  --text-file /path/to/private/body.txt \
  --run-context-file /path/to/private/context.json
```

`context.json` 沿用本仓库 `run_context.py` 的采集结果。回复 follow-up 时使用本次触发的 `--comment-id`；有已核验成果时加 `--github-context-file`。路由从指定来源 Issue/comment 回读，校验 Workspace、Project、Agent 和 Slack Team，不从正文猜测目标。先用 `--dry-run` 检查 payload；它不会发送 Slack 消息。

GitHub context 使用 `version: 1`、`pullRequests` 数组及可选 `branches` 数组，合计最多五项。分支项包含 `repository`（owner/repo）和 `branch`；PR 项还包含 `number` 及对应的完整 GitHub `url`。只有实际业务证据支持的成果才写入，不能从截断或未配对日志猜结果。adapter 渲染统计及任务入口、各 PR/分支行和固定 attribution，fallback 包含同样信息。风格和正文表情仍由原最终回复 Skill 决定，adapter 不加载个人风格文件。

adapter 在私有 JSON 旁的 `.slack-reply-state/` 保存 owner-only ledger，每个来源 Issue/comment 对应固定 delivery marker。POST 前持久化 `attempting`；收到 message timestamp 后记为 `accepted`，原 thread 回读成功才进入 `sent`。`sent` 重跑复用已确认结果；结果不明时查找原 marker，未找到则返回 `slack_delivery_unknown`，不自动再发。需独立核对原 thread 才能清理未知状态；同源并发返回 `reply_delivery_busy`。

发送错误按 [Slack 错误契约](https://docs.slack.dev/reference/methods/chat.postMessage/#errors) 分类：只有已知明确的鉴权、权限、参数或目标拒绝才清理发送 intent。`internal_error`、`fatal_error`、其他服务端/未知错误、非 429 HTTP 错误和损坏响应保留 `attempting`，下一次先回读，不能盲目再次 POST。

HTTP 429 或 JSON `rate_limited`/`ratelimited` 表示该次发送被限流，ledger 记为 `rate_limited` 并保存 `Retry-After` 对应的 `retryAt`。CLI 返回 `slack_rate_limited`、`retryable: true` 和 `retry_after_seconds`；调用方等待后重新执行同一发送命令，等待期内 adapter 不调用 Slack，到期后可再次发送，无需手动清 ledger。缺失或无效的 Retry-After 采用 60 秒冷却；CLI 不自行睡眠或循环。回读时遇到限流仅要求延后回读，原 `accepted`/`attempting` 状态保持不变。

复制脚本、修改文档或合入 PR 都不会自动启用 adapter。采用后需同步最终回复指令并回读绑定，再以新任务验证一次发送和后续重试。adapter 成功不代表业务任务已经完成。


## A2 多路由与 Dorea 预绑定

主路由继续使用现有 `MULTICA_*`、Slack 准入与 reaction 配置。`RELAY_EXTRA_ROUTES_JSON` 未设、空白或 `[]` 时无次级探测；启用时为 JSON 数组，按配置顺序探测，仅允许 `existing_thread_only`。同频道无绑定的普通 mention 回落主路由，命中预绑定后整次 dispatch/cancel 都走次级工作区；次级 API、网络、超时或 Redis 故障返回 503 交给 QStash 重试，不能把故障当无映射建重卡。

以下 JSON 将 Dorea 两个频道指向 winches-lab；所有 UUID 先用显式工作区的 Multica CLI list/get 核对，再填入部署配置：

```json
[
  {
    "id": "dorea-bug",
    "mode": "existing_thread_only",
    "allowedChannelIds": ["C0CGU0V4W72", "C0B0DSCRBKM"],
    "multicaWorkspaceId": "<winches-lab Workspace UUID>",
    "multicaProjectId": "<Dorea Project UUID>",
    "multicaAssigneeType": "agent",
    "multicaAssigneeId": "<主理人 Agent UUID>",
    "allowedAssigneeIds": ["<独立 Meta-Reviewer Agent UUID>"],
    "multicaThreadScopeId": "<主理人 Agent UUID>",
    "ignoreTextSubstrings": ["[dorea-bug-agent]"]
  }
]
```

| 字段 | 约束与默认值 |
|---|---|
| `id` | 路由内唯一，`^[a-z0-9][a-z0-9_-]{0,63}$` |
| `mode` | 必须是 `existing_thread_only`，防止次级误建新卡 |
| `allowedChannelIds` | 非空 Slack ID 数组，每项 `^[A-Z][A-Z0-9]+$`；不替代全局频道/发送者黑白名单 |
| `multicaWorkspaceId` / `multicaProjectId` / `multicaAssigneeId` | 必填非空字符串 |
| `multicaAssigneeType` | `agent`（默认）或 `squad` |
| `allowedAssigneeIds` | 可选非空 Agent ID 数组；仍严格校验同项目，只接 `assignee_type=agent`，不会放宽到其他 squad |
| `multicaThreadScopeId` | 可选稳定字符串；不设时 Agent 为 assignee ID，squad 为 `squad:<assignee ID>`。跨 Handoff 保持主理人 scope |
| `multicaApiBaseUrl` | 可选 HTTPS 地址；默认继承主路由，不含凭据、查询参数或片段 |
| `multicaApiTokenEnv` | 可选环境变量名 `^[A-Z][A-Z0-9_]*$`；从部署环境读取，引用变量缺失/空白则配置报错；不设继承主 token |
| `ignoreTextSubstrings` | 可选非空字符串组成的数组（可为空数组）；命中已有次级 thread 后，文本包含任一子串就忽略整次事件 |

非法 JSON、字段、重复 id、未知字段（包括明文 `multicaApiToken`）均拒绝配置，`loadRelayConfig` 报 `invalid_extra_routes:<字段位置>`，不输出原 JSON 或 token。API token 保存在平台 Secret，不放 JSON；需独立凭据时只加 `"multicaApiTokenEnv": "DOREA_MULTICA_API_TOKEN"` 并创建同名 Secret。Slack team、mention、频道、发送者与取消权限继续统一准入；Owner 拍板身份由主理人核查，extra route 不放宽取消权限。

### 确定性预绑定

在开楼拿到真实 `root_ts` 后，用与该 route **完全相同**的 Workspace、Project、主理人 Assignee 与 Scope 运行脚本。不手算 SHA-256，不把 issue key 当 UUID，不把格式化后的时间戳当 Slack 原始 ts。

```bash
python3 scripts/bind-slack-thread.py --render-only \
  --workspace-id '<Workspace UUID>' --project-id '<Project UUID>' \
  --assignee-id '<主理人 UUID>' --assignee-type agent --scope-id '<主理人 UUID>' \
  --team-id '<Slack Team ID>' --channel-id C0B0DSCRBKM --root-ts '<原始 root_ts>' \
  --sender-user-id U06GM8PAFEX --mention-user-id U06GM8PAFEX \
  --root-text '<已回读的顶层开楼原文>' --body-file /path/to/jira-body.md
```

stdout 为 `{scope, threadDigest, marker, description}`。scope 是 `sha256(workspace:project:scope_id)`，threadDigest 是 `sha256(team:channel:root_ts)`；Agent 默认 scope_id 为 assignee ID，squad 默认 `squad:<assignee ID>`。payload 的 `messageTs` 与 `threadTs` 都是 root_ts，JSON 转义 `@/< />` 并使用安全长度围栏，首行 marker 与唯一 payload 块后保留 Jira 正文。原正文含 Relay 保留标记时拒绝拼接，不静默删除或改写内容。

实际绑定将 `--render-only` 替换成 `--apply --issue-id '<Issue UUID>'`，可传 `--server-url https://multica.devops.moego.dev`（默认值），去掉 `--body-file`。脚本用已登录的 `multica --server-url ... --workspace-id ... issue get ... --output json` 读取当前描述和归属，写前再次比较原描述，再 `issue update --description ... --no-start`，最后回读全文、首行 marker 和 payload。同 marker 且 payload 有效时返回 `unchanged`；不同 marker、损坏 payload、跨项目或描述并发变化均停止。CLI 出现不明确写入结果时先 get 核对；不清状态、不盲目重写。写前比较不是服务端原子 CAS，预绑定期间避免人工并发修改描述。

### 两份 Prompt 与上线顺序

1. 按 [主理人 Prompt](DOREA-BUG-LOOP-PROMPT.md) / [Reviewer Prompt](DOREA-BUG-META-REVIEWER-PROMPT.md) 分别维护两个独立 Agent：主理人为本机 Antigravity `gemini-4-hydrogen-high`，独立审查官为本机 Codex `gpt-6.1-sol`（`thinking_level=high`）隔离上下文；真实模型验收默认 `gpt-6-luna`。按 AGENTS.md 先提 PR，再显式 CLI 同步对应 instructions 并回读；本地文件不会自动生效。
2. 回读并核对项目 Workflow：真人拍板等待 `in_review` 与独立审查状态分离，审查 handler 指向独立 Reviewer，`--next` / `--back` 指向主理人收口/返工状态。Reviewer UUID 放入 `allowedAssigneeIds`，路由 scope 固定；不要在交接时更换 scope。
3. 部署兼容代码后配置 extra routes 和必要 Secret。主理人先过 Dorea/Retell 过滤，再开楼、运行预绑定、发决策卡、注册一次 72h comment wakeup 并挂起。Agent 自发 Slack 消息不得 mention 自己的 `U06GM8PAFEX`，通知 Winches 用纯文本，每条末尾加 `[dorea-bug-agent]`。
4. 在 `#win-test` 完整实测：同 thread 批准只追加 winches-lab 原 Issue、Reviewer Handoff 后仍接原 Issue、授权 cancel 只取消原 Issue 运行、自发卡片忽略、同频道普通 mention 与其他频道回主路由、重复事件去重、次级上游故障 503 重试且无 GRM 重卡。演练只读真实业务系统，不修改/合入业务代码和真实 Jira。
5. 演练回读完整后再启用真实 Dorea 入口。所有真实 PR（无论 Tier 1 / Tier 2 或目标分支）均禁止自动合入；在独立审查 PASS、G-01～G-04 与最新 head 检查满足后，保持 PR Ready 并在原 Slack thread 交付 PR 与验收结果由人工决策是否合入，阻塞则保留证据转人工。

定向本地检查（逐条串行执行）：

```bash
pnpm exec vitest run tests/config.test.ts tests/thread-router.test.ts tests/http.test.ts tests/extra-routes.test.ts tests/events.test.ts tests/multica.test.ts tests/cancellation.test.ts --maxWorkers=2
python3 -m unittest tests/bind_slack_thread_test.py
pnpm lint
pnpm build:cf
```
