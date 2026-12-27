import type { ContextBlock } from "./slack-rich-text-types.js";

export const BOT_SIGNATURE_PREFIX = "小 win";
export const BOT_SIGNATURE_EMOJIS = [
  ":xiaowin-beam_1::xiaowin-beam_2::xiaowin-beam_3::xiaowin-beam_4:",
  ":xiaowin-fly_1::xiaowin-fly_2::xiaowin-fly_3::xiaowin-fly_4:",
  ":xiaowin-bug_1::xiaowin-bug_2::xiaowin-bug_3::xiaowin-bug_4:",
] as const;
export const BOT_SIGNATURE_NIGHT_EMOJI =
  ":xiaowin-red_1::xiaowin-red_2::xiaowin-red_3::xiaowin-red_4:";
export const BOT_SIGNATURE_FALLBACK = "小 win";
const MAX_FOOTER_NOTE_CHARS = 60;
const MAX_PR_SUMMARY_CHARS = 40;
const MAX_AUTO_BODY_PRS = 8;

export interface FooterPrRef {
  repository: string;
  number: number;
  branch?: string;
  summary?: string;
  url: string;
}

export interface FooterBranchRef {
  repository: string;
  branch: string;
  summary?: string;
}

export interface ParsedOutputDirectives {
  mode: "reply" | "silent" | "already_sent";
  bodyMarkdown: string;
  note?: string;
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
  note?: string;
  issueIdentifier?: string;
  issueUrl?: string;
  prs?: readonly FooterPrRef[];
  branches?: readonly FooterBranchRef[];
  now?: Date;
  randomIndex?: (length: number) => number;
}

export interface BuiltFooter {
  contextBlocks: ContextBlock[];
  fallbackLines: string[];
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const SLACK_DIRECTIVE_COMMENT_RE = /<!--\s*slack-[\s\S]*?-->/gi;
const SILENT_DIRECTIVE_RE = /^<!--\s*slack-reply\s*:\s*silent\s*-->$/i;
const ALREADY_SENT_DIRECTIVE_RE = /^<!--\s*slack-reply\s*:\s*already[-_]sent\s*-->$/i;
const NOTE_DIRECTIVE_RE = /^<!--\s*slack-footer\s*:\s*note(?:\s+([\s\S]*?))?\s*-->$/i;
const PR_DIRECTIVE_RE =
  /^<!--\s*slack-footer\s*:\s*pr\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)(?::([^\r\n`<>|]+?))?(?:\s*\|\s*([^\r\n]+?))?\s*-->$/i;
const BRANCH_DIRECTIVE_RE =
  /^<!--\s*slack-footer\s*:\s*branch\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):([^\r\n`<>|]+?)(?:\s*\|\s*([^\r\n]+?))?\s*-->$/i;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/.*)?$/i;
const GITHUB_PR_URL_IN_TEXT_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?=[/?#\s<>|)\]]|$)/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function normalizeFooterNote(raw: string | undefined, maxChars = MAX_FOOTER_NOTE_CHARS): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join("");
}

function getShanghaiHour(now: Date = new Date()): number {
  const shanghaiMs = now.getTime() + 8 * 60 * 60 * 1000;
  return new Date(shanghaiMs).getUTCHours();
}

/** 从 Agent 最终输出中剥离非代码块内的控制与 Footer 指令注释，并自动提取正文 GitHub PR 链接。 */
export function parseOutputDirectives(
  rawOutput: string,
  extraPrUrl?: string,
): ParsedOutputDirectives {
  const normalized = rawOutput.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const keptLines: string[] = [];
  const nonFenceLines: string[] = [];

  let mode: "reply" | "silent" | "already_sent" = "reply";
  let note: string | undefined;
  const prs: FooterPrRef[] = [];
  const seenPrUrls = new Set<string>();
  const rawBranches: FooterBranchRef[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const consumeDirectiveToken = (token: string): void => {
    if (SILENT_DIRECTIVE_RE.test(token)) {
      mode = "silent";
      return;
    }
    if (ALREADY_SENT_DIRECTIVE_RE.test(token)) {
      if (mode !== "silent") mode = "already_sent";
      return;
    }
    const noteMatch = NOTE_DIRECTIVE_RE.exec(token);
    if (noteMatch) {
      const parsedNote = normalizeFooterNote(noteMatch[1]);
      if (parsedNote) note = parsedNote;
      return;
    }
    const prMatch = PR_DIRECTIVE_RE.exec(token);
    if (prMatch) {
      const repository = prMatch[1]!;
      const number = Number.parseInt(prMatch[2]!, 10);
      const branch = prMatch[3]?.trim();
      const summary = normalizeFooterNote(prMatch[4], MAX_PR_SUMMARY_CHARS);
      if (!branch || branch.length <= 200) {
        const url = `https://github.com/${repository}/pull/${number}`;
        if (!seenPrUrls.has(url)) {
          seenPrUrls.add(url);
          prs.push({
            repository,
            number,
            ...(branch ? { branch } : {}),
            ...(summary ? { summary } : {}),
            url,
          });
        }
      }
      return;
    }
    const branchMatch = BRANCH_DIRECTIVE_RE.exec(token);
    if (branchMatch) {
      const repository = branchMatch[1]!;
      const branch = branchMatch[2]!.trim();
      const summary = normalizeFooterNote(branchMatch[3], MAX_PR_SUMMARY_CHARS);
      if (branch && branch.length <= 200) {
        rawBranches.push({ repository, branch, ...(summary ? { summary } : {}) });
      }
    }
  };

  for (const line of lines) {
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
      const parts = line.split(/(`+[^`]*?`+)/);
      let matchedAny = false;
      const rebuilt = parts
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          let localMatched = false;
          for (const m of part.matchAll(SLACK_DIRECTIVE_COMMENT_RE)) {
            matchedAny = true;
            localMatched = true;
            consumeDirectiveToken(m[0]);
          }
          if (!localMatched) return part;
          return part.replace(/[ \t]*<!--\s*slack-[\s\S]*?-->[ \t]*/gi, " ");
        })
        .join("");

      if (matchedAny) {
        const stripped = rebuilt.replace(/[ \t]+$/g, "").trim();
        if (!stripped) {
          continue;
        }
        keptLines.push(stripped);
        nonFenceLines.push(stripped);
        continue;
      }
      nonFenceLines.push(line);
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

  // 与小 win 一致：自动从非代码块正文中提取 GitHub PR 链接补充到底部 GitHub Footer（去重且保留显式 branch）。
  let autoAdded = 0;
  for (const m of nonFenceLines.join("\n").matchAll(GITHUB_PR_URL_IN_TEXT_RE)) {
    if (autoAdded >= MAX_AUTO_BODY_PRS) break;
    const repository = m[1]!;
    const number = Number.parseInt(m[2]!, 10);
    const url = `https://github.com/${repository}/pull/${number}`;
    if (seenPrUrls.has(url)) continue;
    seenPrUrls.add(url);
    prs.push({ repository, number, url });
    autoAdded += 1;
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
    ...(note ? { note } : {}),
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
    const hour = getShanghaiHour(input.now);
    let emoji: string;
    if (hour >= 0 && hour < 5) {
      emoji = BOT_SIGNATURE_NIGHT_EMOJI;
    } else {
      const pickIdx = input.randomIndex
        ? input.randomIndex(BOT_SIGNATURE_EMOJIS.length)
        : Math.floor(Math.random() * BOT_SIGNATURE_EMOJIS.length);
      emoji =
        BOT_SIGNATURE_EMOJIS[
          Math.abs(pickIdx) % BOT_SIGNATURE_EMOJIS.length
        ]!;
    }
    mrkdwnParts.push(`${BOT_SIGNATURE_PREFIX} ${emoji}`);
    fallbackParts.push(BOT_SIGNATURE_FALLBACK);
  }

  const cleanNote = normalizeFooterNote(input.note);
  if (cleanNote) {
    mrkdwnParts.push(escapeMrkdwn(cleanNote));
    fallbackParts.push(cleanNote);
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
    const summary = normalizeFooterNote(pr.summary, MAX_PR_SUMMARY_CHARS);
    const mrkdwnPartsPr = [`:agent_mdi_github: ${escapeMrkdwn(repoShort)}`];
    const fallbackPartsPr = [repoShort];
    if (pr.branch) {
      mrkdwnPartsPr.push(`\`${escapeMrkdwn(pr.branch)}\``);
      fallbackPartsPr.push(pr.branch);
    }
    if (summary) {
      mrkdwnPartsPr.push(escapeMrkdwn(summary));
      fallbackPartsPr.push(summary);
    }
    mrkdwnPartsPr.push(`<${pr.url}|PR #${pr.number}>`);
    fallbackPartsPr.push(`PR #${pr.number}`);
    contextBlocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: mrkdwnPartsPr.join(" · ") }],
    });
    fallbackLines.push(`${fallbackPartsPr.join(" · ")} ${pr.url}`);
  }

  for (const item of input.branches ?? []) {
    const repoShort = item.repository.split("/", 2)[1] ?? item.repository;
    const summary = normalizeFooterNote(item.summary, MAX_PR_SUMMARY_CHARS);
    const mrkdwnLine = summary
      ? `:agent_mdi_github: ${escapeMrkdwn(repoShort)} · \`${escapeMrkdwn(item.branch)}\` · ${escapeMrkdwn(summary)}`
      : `:agent_mdi_github: ${escapeMrkdwn(repoShort)} · \`${escapeMrkdwn(item.branch)}\``;
    const fallbackLine = summary
      ? `${repoShort} · ${item.branch} · ${summary}`
      : `${repoShort} · ${item.branch}`;
    contextBlocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: mrkdwnLine }],
    });
    fallbackLines.push(fallbackLine);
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
