import type { ContextBlock } from "./slack-rich-text-types.js";

export const BOT_SIGNATURE_PREFIX = ":agent_mdi_robot_outline_muted: win's bot";
export const BOT_SIGNATURE_EMOJIS = [
  ":pacman_1::pacman_2::pacman_3::pacman_4:",
  ":longdog_1::longdog_2::longdog_3::longdog_4:",
  ":nyan_1::nyan_2::nyan_3::nyan_4:",
] as const;
export const BOT_SIGNATURE_FALLBACK = "win's bot";

export interface FooterPrRef {
  repository: string;
  number: number;
  branch?: string;
  url: string;
}

export interface FooterBranchRef {
  repository: string;
  branch: string;
}

export interface ParsedOutputDirectives {
  mode: "reply" | "silent" | "already_sent";
  bodyMarkdown: string;
  prs: FooterPrRef[];
  branches: FooterBranchRef[];
}

export interface RunRef {
  version: 1;
  issueId: string;
  taskId: string;
}

export interface RunLogStats {
  tools?: number;
  skills?: number;
  alreadySentViaTool: boolean;
}

export interface FooterBuildInput {
  durationSeconds?: number;
  hasModel?: boolean;
  tools?: number;
  skills?: number;
  issueIdentifier?: string;
  issueUrl?: string;
  prs?: readonly FooterPrRef[];
  branches?: readonly FooterBranchRef[];
  randomIndex?: (length: number) => number;
}

export interface BuiltFooter {
  contextBlocks: ContextBlock[];
  fallbackLines: string[];
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const SILENT_DIRECTIVE_RE = /^<!--\s*slack-reply\s*:\s*silent\s*-->$/i;
const ALREADY_SENT_DIRECTIVE_RE = /^<!--\s*slack-reply\s*:\s*already[-_]sent\s*-->$/i;
const PR_DIRECTIVE_RE =
  /^<!--\s*slack-footer\s*:\s*pr\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*):([^\r\n`<>]+?)\s*-->$/i;
const BRANCH_DIRECTIVE_RE =
  /^<!--\s*slack-footer\s*:\s*branch\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):([^\r\n`<>]+?)\s*-->$/i;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/.*)?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 从 Agent 最终输出中剥离非代码块内的控制与 Footer 指令注释。 */
export function parseOutputDirectives(
  rawOutput: string,
  extraPrUrl?: string,
): ParsedOutputDirectives {
  const normalized = rawOutput.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const keptLines: string[] = [];

  let mode: "reply" | "silent" | "already_sent" = "reply";
  const prs: FooterPrRef[] = [];
  const seenPrUrls = new Set<string>();
  const rawBranches: FooterBranchRef[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        line.trimStart().slice(marker.length).trim() === ""
      ) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      keptLines.push(line);
      continue;
    }

    if (!inFence) {
      if (SILENT_DIRECTIVE_RE.test(trimmed)) {
        mode = "silent";
        continue;
      }
      if (ALREADY_SENT_DIRECTIVE_RE.test(trimmed)) {
        if (mode !== "silent") mode = "already_sent";
        continue;
      }
      const prMatch = PR_DIRECTIVE_RE.exec(trimmed);
      if (prMatch) {
        const repository = prMatch[1]!;
        const number = Number.parseInt(prMatch[2]!, 10);
        const branch = prMatch[3]!.trim();
        if (branch && branch.length <= 200) {
          const url = `https://github.com/${repository}/pull/${number}`;
          if (!seenPrUrls.has(url)) {
            seenPrUrls.add(url);
            prs.push({ repository, number, branch, url });
          }
        }
        continue;
      }
      const branchMatch = BRANCH_DIRECTIVE_RE.exec(trimmed);
      if (branchMatch) {
        const repository = branchMatch[1]!;
        const branch = branchMatch[2]!.trim();
        if (branch && branch.length <= 200) {
          rawBranches.push({ repository, branch });
        }
        continue;
      }
    }

    keptLines.push(line);
  }

  if (typeof extraPrUrl === "string" && extraPrUrl.trim()) {
    const m = GITHUB_PR_URL_RE.exec(extraPrUrl.trim());
    if (m) {
      const repository = m[1]!;
      const number = Number.parseInt(m[2]!, 10);
      const url = `https://github.com/${repository}/pull/${number}`;
      if (!seenPrUrls.has(url)) {
        seenPrUrls.add(url);
        prs.push({ repository, number, url });
      }
    }
  }

  const seenBranchKeys = new Set(
    prs.filter((p) => p.branch).map((p) => `${p.repository}:${p.branch}`),
  );
  const branches: FooterBranchRef[] = [];
  for (const item of rawBranches) {
    const key = `${item.repository}:${item.branch}`;
    if (seenBranchKeys.has(key)) continue;
    seenBranchKeys.add(key);
    branches.push(item);
  }

  return {
    mode,
    bodyMarkdown: keptLines.join("\n").trim(),
    prs,
    branches,
  };
}

export function formatDurationZh(seconds: unknown): string | undefined {
  if (
    typeof seconds !== "number" ||
    !Number.isInteger(seconds) ||
    seconds < 0 ||
    seconds > 604_800
  ) {
    return undefined;
  }
  const hours = Math.floor(seconds / 3600);
  const rem = seconds % 3600;
  const minutes = Math.floor(rem / 60);
  const secs = rem % 60;
  if (hours > 0) return `${hours}小时${minutes}分${secs}秒`;
  if (minutes > 0) return `${minutes}分${secs}秒`;
  return `${secs}秒`;
}

export function computeDurationSeconds(
  startedAt?: string | null,
  completedAt?: string | null,
): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return Math.round(ms / 1000);
}

/** 按 footer-display.md 规范组装统计行与 GitHub PR/分支 Footer context blocks。 */
export function buildOutputReplyFooter(input: FooterBuildInput): BuiltFooter {
  const contextBlocks: ContextBlock[] = [];
  const fallbackLines: string[] = [];

  const mrkdwnParts: string[] = [];
  const fallbackParts: string[] = [];

  const duration = formatDurationZh(input.durationSeconds);
  if (duration) {
    mrkdwnParts.push(`:agent_time: ${duration}`);
    fallbackParts.push(`耗时 ${duration}`);
  }

  if (input.hasModel !== false) {
    const pickIdx = input.randomIndex
      ? input.randomIndex(BOT_SIGNATURE_EMOJIS.length)
      : Math.floor(Math.random() * BOT_SIGNATURE_EMOJIS.length);
    const emoji =
      BOT_SIGNATURE_EMOJIS[
        Math.abs(pickIdx) % BOT_SIGNATURE_EMOJIS.length
      ]!;
    mrkdwnParts.push(`${BOT_SIGNATURE_PREFIX} ${emoji}`);
    fallbackParts.push(BOT_SIGNATURE_FALLBACK);
  }

  if (typeof input.tools === "number" && Number.isInteger(input.tools) && input.tools > 0) {
    mrkdwnParts.push(`:agent_tool: ${input.tools} tools`);
    fallbackParts.push(`${input.tools} tools`);
  }

  if (typeof input.skills === "number" && Number.isInteger(input.skills) && input.skills > 0) {
    mrkdwnParts.push(`:agent_skill: ${input.skills} skills`);
    fallbackParts.push(`${input.skills} skills`);
  }

  if (input.issueIdentifier && input.issueUrl) {
    mrkdwnParts.push(
      `:agent_multica_muted: <${input.issueUrl}|${escapeMrkdwn(input.issueIdentifier)}>`,
    );
    fallbackParts.push(`${input.issueIdentifier} ${input.issueUrl}`);
  }

  if (mrkdwnParts.length > 0) {
    contextBlocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: mrkdwnParts.join(" · ") }],
    });
    fallbackLines.push(fallbackParts.join(" · "));
  }

  for (const pr of input.prs ?? []) {
    const repoShort = pr.repository.split("/", 2)[1] ?? pr.repository;
    if (pr.branch) {
      contextBlocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `:agent_mdi_github: ${escapeMrkdwn(repoShort)} · \`${escapeMrkdwn(pr.branch)}\` · <${pr.url}|PR #${pr.number}>`,
          },
        ],
      });
      fallbackLines.push(`${repoShort} · ${pr.branch} · PR #${pr.number} ${pr.url}`);
    } else {
      contextBlocks.push({
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `:agent_mdi_github: ${escapeMrkdwn(repoShort)} · <${pr.url}|PR #${pr.number}>`,
          },
        ],
      });
      fallbackLines.push(`${repoShort} · PR #${pr.number} ${pr.url}`);
    }
  }

  for (const item of input.branches ?? []) {
    const repoShort = item.repository.split("/", 2)[1] ?? item.repository;
    contextBlocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `:agent_mdi_github: ${escapeMrkdwn(repoShort)} · \`${escapeMrkdwn(item.branch)}\``,
        },
      ],
    });
    fallbackLines.push(`${repoShort} · ${item.branch}`);
  }

  return { contextBlocks, fallbackLines };
}

interface RunMessage {
  seq: number;
  type: string;
  tool?: string;
  input?: Record<string, unknown>;
  output?: string;
}

function splitShellWords(command: string): string[] | undefined {
  if (/[\n\r;|&<>`$()]/u.test(command)) return undefined;
  const words: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = "";
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\") escaped = true;
      else current += ch;
      continue;
    }
    if (ch === "\\" && !quote) {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (quote || escaped) return undefined;
  if (current) words.push(current);
  return words;
}

function skillPathFromTool(message: RunMessage): string | undefined {
  if (message.type !== "tool_use" || !isRecord(message.input)) return undefined;
  const tool = message.tool ?? "";
  // 直接文件读取工具（如 Read / read_file / view_file）
  if (/(?:read|view)/iu.test(tool)) {
    const pathVal =
      message.input.Path ??
      message.input.path ??
      message.input.file_path ??
      message.input.AbsolutePath;
    if (typeof pathVal === "string" && /\/SKILL\.md$/u.test(pathVal)) {
      return pathVal;
    }
  }
  const command =
    typeof message.input.command === "string"
      ? message.input.command
      : typeof message.input.cmd === "string"
        ? message.input.cmd
        : typeof message.input.CommandLine === "string"
          ? message.input.CommandLine
          : undefined;
  if (!command) return undefined;
  let words = splitShellWords(command);
  if (!words?.length) return undefined;
  if (words[0] === "rtk") words = words.slice(words[1] === "proxy" ? 2 : 1);
  if (words[0] !== "cat" && words[0] !== "/bin/cat") return undefined;
  words = words.slice(1);
  if (words[0] === "--") words = words.slice(1);
  if (
    words.length !== 1 ||
    !/^(?:\/|~\/)[^\n\r*?[\]]+\/SKILL\.md$/u.test(words[0]!)
  ) {
    return undefined;
  }
  return words[0];
}

function parseSkillNameFromOutput(output: string): string | undefined {
  const frontmatter = output
    .replace(/\r\n/g, "\n")
    .match(/^---\n([\s\S]*?)\n---(?:\n|$)/u)?.[1];
  if (!frontmatter) return undefined;
  const names = frontmatter
    .split("\n")
    .filter((line) => line.startsWith("name:"));
  if (names.length !== 1) return undefined;
  const value = names[0]!.slice(5).trim();
  return value
    .match(
      /^(?:([A-Za-z0-9][A-Za-z0-9_:/.-]{0,199})|'([A-Za-z0-9][A-Za-z0-9_:/.-]{0,199})'|"([A-Za-z0-9][A-Za-z0-9_:/.-]{0,199})")$/u,
    )
    ?.slice(1)
    .find(Boolean);
}

function isManualSlackSendToolCall(message: RunMessage): boolean {
  if (message.type !== "tool_use" || !isRecord(message.input)) return false;
  const raw =
    typeof message.input.command === "string"
      ? message.input.command
      : typeof message.input.cmd === "string"
        ? message.input.cmd
        : typeof message.input.CommandLine === "string"
          ? message.input.CommandLine
          : "";
  if (!raw) return false;
  // 排除 --dry-run 预检调用，只识别真实发消息命令。
  if (/\s--dry-run(?:\s|$)/u.test(raw)) return false;
  return (
    /\bsend_reply\.py\b/u.test(raw) ||
    /\bslack\.py\s+send\b/u.test(raw)
  );
}

/** 从运行消息列表汇总 tools / skills 数量，并检测本轮是否已通过脚本手动发送 Slack 回复。 */
export function summarizeRunLogStats(body: unknown, ref: RunRef): RunLogStats {
  if (!Array.isArray(body) || !body.length || body.length > 10_000) {
    return { alreadySentViaTool: false };
  }
  if (
    body.some(
      (m, index) =>
        !isRecord(m) ||
        m.task_id !== ref.taskId ||
        m.issue_id !== ref.issueId ||
        m.seq !== index + 1 ||
        !["text", "tool_use", "tool_result", "error"].includes(String(m.type)),
    )
  ) {
    return { alreadySentViaTool: false };
  }

  const messages = body as RunMessage[];
  const skillNames = new Set<string>();
  const pending: RunMessage[] = [];
  let skillsKnown = true;
  let alreadySentViaTool = false;

  for (const message of messages) {
    if (message.type === "tool_use") {
      pending.push(message);
      continue;
    }
    if (message.type !== "tool_result") continue;

    const call = pending.length === 1 ? pending[0] : undefined;
    const candidates = pending.filter((p) => p.tool === message.tool);
    const matchedCall =
      call && call.tool === message.tool && call.seq + 1 === message.seq
        ? call
        : candidates[0];

    // 检测人工/旧脚本（send_reply.py / slack.py send）是否已真实发送成功，防止重复回复。
    if (
      matchedCall &&
      isManualSlackSendToolCall(matchedCall) &&
      typeof message.output === "string" &&
      /"status"\s*:\s*"sent"/u.test(message.output)
    ) {
      alreadySentViaTool = true;
    }

    if (
      candidates.some((p) => skillPathFromTool(p)) &&
      (!call || call.seq + 1 !== message.seq)
    ) {
      skillsKnown = false;
    }
    if (
      call &&
      call.tool === message.tool &&
      call.seq + 1 === message.seq &&
      skillPathFromTool(call)
    ) {
      const output = message.output;
      const name = typeof output === "string" ? parseSkillNameFromOutput(output) : undefined;
      if (name) {
        skillNames.add(name);
      } else if (
        typeof output !== "string" ||
        !/^(?:cat: .*: (?:No such file or directory|Permission denied))/u.test(output)
      ) {
        skillsKnown = false;
      }
    }
    if (candidates[0]) pending.splice(pending.indexOf(candidates[0]), 1);
  }

  if (pending.some((p) => skillPathFromTool(p))) skillsKnown = false;

  return {
    tools: messages.filter((m) => m.type === "tool_use").length,
    ...(skillsKnown ? { skills: skillNames.size } : {}),
    alreadySentViaTool,
  };
}
