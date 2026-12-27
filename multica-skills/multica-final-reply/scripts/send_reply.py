#!/usr/bin/env python3
"""一键采集运行统计、组装 Slack Markdown Block + Footer + Fallback 并通过 slack Skill 发送。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import random
import re
import subprocess
import sys
import tempfile

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import run_context  # noqa: E402

MAX_MARKDOWN_CHARS = 12000
MAX_FOOTER_NOTE_CHARS = 60
MAX_PR_SUMMARY_CHARS = 40
MAX_AUTO_BODY_PRS = 8
BOT_SIGNATURE_PREFIX = "小 win"
BOT_SIGNATURE_EMOJIS = (
    ":xiaowin-beam_1::xiaowin-beam_2::xiaowin-beam_3::xiaowin-beam_4:",
    ":xiaowin-fly_1::xiaowin-fly_2::xiaowin-fly_3::xiaowin-fly_4:",
    ":xiaowin-bug_1::xiaowin-bug_2::xiaowin-bug_3::xiaowin-bug_4:",
)
BOT_SIGNATURE_NIGHT_EMOJI = ":xiaowin-red_1::xiaowin-red_2::xiaowin-red_3::xiaowin-red_4:"
BOT_SIGNATURE_FALLBACK = "小 win"
DEFAULT_MENTION_USER_ID = "U06GM8PAFEX"
DEFAULT_CLEAR_REACTION_EMOJI = "lark_onesecond"
_OWN_REPLY_MARKERS = (
    ":xiaowin-beam_1:",
    ":xiaowin-fly_1:",
    ":xiaowin-bug_1:",
    ":xiaowin-red_1:",
    "win's bot",
    ":agent_multica_muted:",
    ":agent_mdi_robot_outline_muted:",
)
_SLACK_DIRECTIVE_RE = re.compile(r"<!--\s*slack-[\s\S]*?-->", re.IGNORECASE)
_NOTE_DIRECTIVE_RE = re.compile(r"^<!--\s*slack-footer\s*:\s*note(?:\s+([\s\S]*?))?\s*-->$", re.IGNORECASE)
_PR_DIRECTIVE_RE = re.compile(
    r"^<!--\s*slack-footer\s*:\s*pr\s+([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)(?::([^\r\n`<>|]+?))?(?:\s*\|\s*([^\r\n]+?))?\s*-->$",
    re.IGNORECASE,
)
_BRANCH_DIRECTIVE_RE = re.compile(
    r"^<!--\s*slack-footer\s*:\s*branch\s+([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+):([^\r\n`<>|]+?)(?:\s*\|\s*([^\r\n]+?))?\s*-->$",
    re.IGNORECASE,
)
_GITHUB_PR_URL_IN_TEXT_RE = re.compile(
    r"https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)(?=[/?#\s<>|)\]]|$)",
    re.IGNORECASE,
)
_CHANNEL_RE = re.compile(r"^[CDG][A-Z0-9]+$")
_TS_RE = re.compile(r"^\d+\.\d{1,6}$")
_USER_ID_RE = re.compile(r"^[UW][A-Z0-9]+$")
_EMOJI_NAME_RE = re.compile(r"^[a-z0-9_+-]+$")
_PR_SPEC_RE = re.compile(r"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)(?::([^|\r\n`<>]+?))?(?:\s*\|\s*(.+))?$")
_BRANCH_SPEC_RE = re.compile(r"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+):([^|\r\n`<>]+?)(?:\s*\|\s*(.+))?$")
_MRKDWN_LINK_RE = re.compile(r"<(https?://[^<>\s|]+)\|([^<>\n]+)>")
_BARE_ANGLE_URL_RE = re.compile(r"<(https?://[^<>\s|]+)>")
_CJK_PUNCT_URL_RE = re.compile(r"([：（，；、])(https?://\S+)")
# CommonMark 边界保护：加粗末尾为标点且紧接文字，或开头为标点且前接文字时，补充空格避免露出字面 **。
_BOLD_END_PUNCT_WORD_RE = re.compile(r"(\*\*[^*\n]+?[）)】」』》〉。，、；：！？!?.,;:])\*\*(?=[\u4e00-\u9fffA-Za-z0-9])")
_WORD_BOLD_START_PUNCT_RE = re.compile(r"(?<=[\u4e00-\u9fffA-Za-z0-9])\*\*([（(【「『《〈][^*\n]+?\*\*)")


class SendReplyError(Exception):
    pass


def _escape_mrkdwn(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def format_duration_zh(seconds):
    if not isinstance(seconds, int) or isinstance(seconds, bool) or not 0 <= seconds <= 604800:
        return None
    hours, rem = divmod(seconds, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours}小时{minutes}分{secs}秒"
    if minutes:
        return f"{minutes}分{secs}秒"
    return f"{secs}秒"


def _transform_non_code_inline(segment):
    """只对行内非反引号片段做安全语法规范化，不改写代码内容。"""
    parts = re.split(r"(`+[^`]*?`+)", segment)
    out = []
    for idx, part in enumerate(parts):
        if idx % 2 == 1:
            out.append(part)
            continue
        text = _MRKDWN_LINK_RE.sub(r"[\2](\1)", part)
        text = _BARE_ANGLE_URL_RE.sub(r"\1", text)
        text = _CJK_PUNCT_URL_RE.sub(r"\1 \2", text)
        text = _BOLD_END_PUNCT_WORD_RE.sub(r"\1** ", text)
        text = _WORD_BOLD_START_PUNCT_RE.sub(r" **\1", text)
        out.append(text)
    return "".join(out)


def prepare_markdown_body(raw_body):
    if not isinstance(raw_body, str) or not raw_body.strip():
        raise SendReplyError("回复正文不能为空")
    body = raw_body.replace("\r\n", "\n").strip()

    lines = body.split("\n")
    out_lines = []
    in_fence = False
    fence_char = ""
    fence_len = 0
    for line in lines:
        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and stripped[len(marker):].strip() == "":
                in_fence = False
                fence_char = ""
                fence_len = 0
            out_lines.append(line)
            continue
        if in_fence:
            out_lines.append(line)
        else:
            out_lines.append(_transform_non_code_inline(line))

    if in_fence:
        raise SendReplyError("Markdown 正文存在未闭合的代码围栏（``` 或 ~~~）")

    normalized = "\n".join(out_lines)
    if len(normalized) > MAX_MARKDOWN_CHARS:
        raise SendReplyError(f"Markdown 正文超过 Slack 12,000 字符上限（当前 {len(normalized)} 字符）")
    return normalized


def parse_pr_specs(pr_specs, branch_specs):
    prs = []
    seen_urls = set()
    for spec in pr_specs or []:
        match = _PR_SPEC_RE.fullmatch(spec.strip())
        if not match:
            raise SendReplyError(f"PR 参数格式无效（需 owner/repo#编号[:分支][ | 简述]）：{spec}")
        repo_full, num_str = match.group(1), match.group(2)
        branch = match.group(3).strip() if match.group(3) else None
        summary = _normalize_footer_note(match.group(4), MAX_PR_SUMMARY_CHARS) if match.group(4) else None
        if branch and (len(branch) > 200 or re.search(r"[\r\n`<>]", branch)):
            raise SendReplyError(f"PR 分支名无效：{branch}")
        number = int(num_str)
        url = f"https://github.com/{repo_full}/pull/{number}"
        if url in seen_urls:
            continue
        seen_urls.add(url)
        prs.append({"repository": repo_full, "number": number, "branch": branch, "summary": summary, "url": url})

    branches = []
    seen_branches = {(p["repository"], p["branch"]) for p in prs if p.get("branch")}
    for spec in branch_specs or []:
        match = _BRANCH_SPEC_RE.fullmatch(spec.strip())
        if not match:
            raise SendReplyError(f"分支参数格式无效（需 owner/repo:分支[ | 简述]）：{spec}")
        repo_full, branch = match.group(1), match.group(2).strip()
        summary = _normalize_footer_note(match.group(3), MAX_PR_SUMMARY_CHARS) if match.group(3) else None
        if not branch or len(branch) > 200 or re.search(r"[\r\n`<>]", branch):
            raise SendReplyError(f"分支名无效：{branch}")
        key = (repo_full, branch)
        if key in seen_branches:
            continue
        seen_branches.add(key)
        branches.append({"repository": repo_full, "branch": branch, "summary": summary})

    return prs, branches


def _normalize_footer_note(raw, max_chars=MAX_FOOTER_NOTE_CHARS):
    if not isinstance(raw, str):
        return None
    cleaned = re.sub(r"\s+", " ", raw).strip()
    if not cleaned:
        return None
    return cleaned[:max_chars]


def _extract_body_directives_and_prs(raw_body):
    """剥离非代码块内的 <!-- slack-... --> 指令注释，提取 note/pr/branch 并自动提取正文 GitHub PR 链接。"""
    lines = raw_body.replace("\r\n", "\n").split("\n")
    kept = []
    non_fence = []
    note = None
    directive_prs = []
    directive_branches = []
    seen_dir_urls = set()
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in lines:
        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_match:
            marker = fence_match.group(1)
            if not in_fence:
                in_fence = True
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len and stripped[len(marker):].strip() == "":
                in_fence = False
                fence_char = ""
                fence_len = 0
            kept.append(line)
            continue

        if not in_fence:
            parts = re.split(r"(`+[^`]*?`+)", line)
            matched_any = False
            rebuilt_parts = []
            for idx, part in enumerate(parts):
                if idx % 2 == 1:
                    rebuilt_parts.append(part)
                    continue
                tokens = _SLACK_DIRECTIVE_RE.findall(part)
                if not tokens:
                    rebuilt_parts.append(part)
                    continue
                matched_any = True
                for token in tokens:
                    tok = token.strip()
                    m = _NOTE_DIRECTIVE_RE.fullmatch(tok)
                    if m:
                        parsed = _normalize_footer_note(m.group(1))
                        if parsed:
                            note = parsed
                        continue
                    pm = _PR_DIRECTIVE_RE.fullmatch(tok)
                    if pm:
                        repo_full = pm.group(1)
                        number = int(pm.group(2))
                        branch = pm.group(3).strip() if pm.group(3) else None
                        summary = _normalize_footer_note(pm.group(4), MAX_PR_SUMMARY_CHARS)
                        url = f"https://github.com/{repo_full}/pull/{number}"
                        if url not in seen_dir_urls and (not branch or len(branch) <= 200):
                            seen_dir_urls.add(url)
                            directive_prs.append({
                                "repository": repo_full,
                                "number": number,
                                "branch": branch,
                                "summary": summary,
                                "url": url,
                            })
                        continue
                    bm = _BRANCH_DIRECTIVE_RE.fullmatch(tok)
                    if bm:
                        repo_full = bm.group(1)
                        branch = bm.group(2).strip()
                        summary = _normalize_footer_note(bm.group(3), MAX_PR_SUMMARY_CHARS)
                        if branch and len(branch) <= 200:
                            directive_branches.append({"repository": repo_full, "branch": branch, "summary": summary})
                rebuilt_parts.append(re.sub(r"[ \t]*<!--\s*slack-[\s\S]*?-->[ \t]*", " ", part, flags=re.IGNORECASE))

            if matched_any:
                cleaned = "".join(rebuilt_parts).strip()
                if not cleaned:
                    continue
                kept.append(cleaned)
                non_fence.append(cleaned)
                continue
            non_fence.append(line)
        kept.append(line)

    auto_prs = list(directive_prs)
    seen = set(seen_dir_urls)
    auto_count = 0
    for m in _GITHUB_PR_URL_IN_TEXT_RE.finditer("\n".join(non_fence)):
        if auto_count >= MAX_AUTO_BODY_PRS:
            break
        repo_full = m.group(1)
        number = int(m.group(2))
        url = f"https://github.com/{repo_full}/pull/{number}"
        if url in seen:
            continue
        seen.add(url)
        auto_prs.append({"repository": repo_full, "number": number, "branch": None, "summary": None, "url": url})
        auto_count += 1

    return "\n".join(kept).strip(), note, auto_prs, directive_branches


def _select_signature_emoji(now=None):
    shanghai_tz = timezone(timedelta(hours=8))
    dt = now.astimezone(shanghai_tz) if isinstance(now, datetime) else datetime.now(shanghai_tz)
    if 0 <= dt.hour < 5:
        return BOT_SIGNATURE_NIGHT_EMOJI
    return random.choice(BOT_SIGNATURE_EMOJIS)


def build_footer(summary, prs, branches, note=None, now=None):
    context_blocks = []
    fallback_lines = []

    stats = (summary or {}).get("statistics") or {}
    mrkdwn_parts = []
    fallback_parts = []

    duration = format_duration_zh(stats.get("duration_seconds"))
    if duration:
        mrkdwn_parts.append(f":agent_time: {duration}")
        fallback_parts.append(f"耗时 {duration}")

    model = stats.get("model")
    if isinstance(model, str) and model:
        mrkdwn_parts.append(f"{BOT_SIGNATURE_PREFIX} {_select_signature_emoji(now)}")
        fallback_parts.append(BOT_SIGNATURE_FALLBACK)

    clean_note = _normalize_footer_note(note)
    if clean_note:
        mrkdwn_parts.append(_escape_mrkdwn(clean_note))
        fallback_parts.append(clean_note)

    issue_id = (summary or {}).get("issue_identifier")
    issue_url = (summary or {}).get("issue_url")
    if isinstance(issue_id, str) and issue_id and isinstance(issue_url, str) and issue_url:
        mrkdwn_parts.append(f":agent_multica_muted: <{issue_url}|{_escape_mrkdwn(issue_id)}>")
        fallback_parts.append(f"{issue_id} {issue_url}")

    if mrkdwn_parts:
        context_blocks.append({
            "type": "context",
            "elements": [{"type": "mrkdwn", "text": " · ".join(mrkdwn_parts)}],
        })
        fallback_lines.append(" · ".join(fallback_parts))

    for pr in prs:
        repo_short = pr["repository"].split("/", 1)[1]
        branch = pr.get("branch")
        summary = _normalize_footer_note(pr.get("summary"), MAX_PR_SUMMARY_CHARS)
        mrkdwn_pr = [f":agent_mdi_github: {_escape_mrkdwn(repo_short)}"]
        fallback_pr = [repo_short]
        if branch:
            mrkdwn_pr.append(f"`{_escape_mrkdwn(branch)}`")
            fallback_pr.append(branch)
        mrkdwn_pr.append(f"<{pr['url']}|PR #{pr['number']}>")
        fallback_pr.append(f"PR #{pr['number']}")
        if summary:
            mrkdwn_pr.append(_escape_mrkdwn(summary))
            fallback_pr.append(summary)
        context_blocks.append({
            "type": "context",
            "elements": [{"type": "mrkdwn", "text": " · ".join(mrkdwn_pr)}],
        })
        fallback_lines.append(f"{' · '.join(fallback_pr)} {pr['url']}")

    for item in branches:
        repo_short = item["repository"].split("/", 1)[1]
        branch_esc = _escape_mrkdwn(item["branch"])
        summary = _normalize_footer_note(item.get("summary"), MAX_PR_SUMMARY_CHARS)
        mrkdwn_line = (
            f":agent_mdi_github: {_escape_mrkdwn(repo_short)} · `{branch_esc}` · {_escape_mrkdwn(summary)}"
            if summary
            else f":agent_mdi_github: {_escape_mrkdwn(repo_short)} · `{branch_esc}`"
        )
        fallback_line = f"{repo_short} · {item['branch']} · {summary}" if summary else f"{repo_short} · {item['branch']}"
        context_blocks.append({
            "type": "context",
            "elements": [{"type": "mrkdwn", "text": mrkdwn_line}],
        })
        fallback_lines.append(fallback_line)

    return context_blocks, fallback_lines


def build_payload(body_markdown, summary, prs, branches, note=None, now=None):
    cleaned_body, parsed_note, auto_prs, directive_branches = _extract_body_directives_and_prs(body_markdown)
    normalized = prepare_markdown_body(cleaned_body)
    merged_prs = list(prs or [])
    seen_urls = {p["url"] for p in merged_prs}
    for pr in auto_prs:
        if pr["url"] not in seen_urls:
            seen_urls.add(pr["url"])
            merged_prs.append(pr)
    merged_branches = list(branches or [])
    seen_branches = {(p["repository"], p["branch"]) for p in merged_prs if p.get("branch")} | {
        (b["repository"], b["branch"]) for b in merged_branches
    }
    for b in directive_branches:
        key = (b["repository"], b["branch"])
        if key not in seen_branches:
            seen_branches.add(key)
            merged_branches.append(b)
    effective_note = note if note is not None else parsed_note
    footer_blocks, fallback_footer = build_footer(summary, merged_prs, merged_branches, note=effective_note, now=now)
    blocks = [{"type": "markdown", "text": normalized}, *footer_blocks]
    fallback = normalized
    if fallback_footer:
        fallback = f"{normalized}\n\n" + "\n".join(fallback_footer)
    return blocks, fallback


def discover_slack_script(explicit=None, env=None):
    env = env or os.environ
    candidates = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    if env.get("SLACK_SKILL_SCRIPT"):
        candidates.append(Path(env["SLACK_SKILL_SCRIPT"]).expanduser())
    home = Path.home()
    candidates.extend([
        home / ".gemini/config/skills/slack/scripts/slack.py",
        home / ".agents/skills/slack/scripts/slack.py",
        home / ".codex/skills/slack/scripts/slack.py",
    ])
    for path in candidates:
        if path.is_file():
            return str(path.resolve())
    raise SendReplyError("未找到 slack Skill 的 scripts/slack.py，请通过 --slack-script 或 SLACK_SKILL_SCRIPT 指定")


def collect_run_summary(issue, issue_identifier=None, workspace_slug=None, app_url=None, env=None):
    env = env or os.environ
    try:
        data = run_context.snapshot(issue, env, parallel=True)
        link_args = run_context.link_context(
            data, issue_identifier, workspace_slug, app_url, env, parallel=True
        )
        return run_context.summarize(data, *link_args), None
    except Exception as exc:  # noqa: BLE001 — 统计采集失败绝不阻断已获授权的最终回复
        return None, str(exc) if isinstance(exc, run_context.RunContextError) else "运行统计采集失败，已省略统计"


def _thread_permalink(channel, thread_ts):
    sec, _, frac = thread_ts.partition(".")
    p_ts = f"p{sec}{frac.ljust(6, '0')[:6]}"
    return f"https://slack.com/archives/{channel}/{p_ts}"


def check_pending_followups(
    slack_script,
    *,
    channel,
    thread_ts,
    after_ts,
    mention_user_id,
    runner=subprocess.run,
):
    """发送前检查原线程在 after_ts 之后是否有新的 @ 追问；检查失败时降级放行，不阻断回复。"""
    try:
        after_num = float(after_ts)
    except (TypeError, ValueError):
        return [], "after_ts 格式无效，已跳过追问检查"

    cmd = [
        sys.executable,
        slack_script,
        "replies",
        "--as", "user",
        "--url", _thread_permalink(channel, thread_ts),
    ]
    try:
        proc = runner(cmd, capture_output=True, text=True, timeout=15)
    except Exception:  # noqa: BLE001
        return [], "发送前线程追问检查超时，已直接发送"

    if proc.returncode != 0 or not proc.stdout.strip():
        return [], "发送前线程追问检查失败，已直接发送"

    try:
        payload = json.loads(proc.stdout)
    except ValueError:
        return [], "发送前线程追问检查响应非 JSON，已直接发送"

    messages = payload.get("messages") if isinstance(payload, dict) else None
    if not isinstance(messages, list):
        return [], None

    mention_token = f"<@{mention_user_id}>"
    pending = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        ts_str = str(msg.get("ts") or "")
        try:
            ts_num = float(ts_str)
        except ValueError:
            continue
        if ts_num <= after_num:
            continue
        raw_text = str(msg.get("text_raw") or "")
        rendered_text = str(msg.get("text_rendered") or raw_text)
        if any(marker in raw_text or marker in rendered_text for marker in _OWN_REPLY_MARKERS):
            continue
        if mention_token not in raw_text:
            continue
        author_obj = msg.get("author") or {}
        author_name = (
            author_obj.get("display_name")
            or author_obj.get("name")
            or author_obj.get("id")
            or "unknown"
        )
        snippet = " ".join(line.strip() for line in rendered_text.splitlines() if line.strip())[:300]
        pending.append({"ts": ts_str, "author": author_name, "text": snippet})

    return pending, None


def post_issue_receipt_comment(
    issue_id,
    *,
    body_markdown,
    permalink=None,
    parent_comment_id=None,
    env=None,
    runner=subprocess.run,
):
    """Slack 发送成功后确定性回写简短 Multica Issue 评论，省去额外 LLM 轮次。"""
    env = env or os.environ
    cli = env.get("MULTICA_CLI_PATH") or "multica"
    excerpt = " ".join(line.strip() for line in body_markdown.splitlines() if line.strip())
    if len(excerpt) > 220:
        excerpt = excerpt[:219] + "…"
    header = f"已回复原 Slack 线程：[查看 Slack 回复]({permalink})" if permalink else "已回复原 Slack 线程。"
    content = f"{header}\n\n> {excerpt}\n"

    cmd = [cli, "issue", "comment", "add", issue_id, "--content-stdin", "--output", "json"]
    if parent_comment_id:
        cmd.extend(["--parent", parent_comment_id])
    try:
        proc = runner(cmd, input=content, capture_output=True, text=True, timeout=15)
    except Exception:  # noqa: BLE001
        return False, "Multica Issue 回执评论写入超时（Slack 回复已发出）"
    if proc.returncode != 0:
        return False, "Multica Issue 回执评论写入失败（Slack 回复已发出）"
    return True, None


def _is_no_reaction_error(stdout, stderr):
    """判断 react --remove 失败是否为 Slack no_reaction（说明该身份下已无该表情）。"""
    for raw in (stdout, stderr):
        text = (raw or "").strip()
        if not text:
            continue
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            for key in ("error", "code", "message"):
                val = parsed.get(key)
                if isinstance(val, str) and "no_reaction" in val:
                    return True
        if "no_reaction" in text:
            return True
    return False


def clear_trigger_reactions(
    slack_script,
    *,
    channel,
    timestamps,
    emoji=DEFAULT_CLEAR_REACTION_EMOJI,
    runner=subprocess.run,
):
    """Slack 回复发送成功后，尽力移除触发消息上的启动表情，失败仅记 warning 不影响发送结果。"""
    cleared = []
    warnings = []
    for ts in timestamps:
        cmd = [
            sys.executable,
            slack_script,
            "react",
            "--remove",
            "--emoji", emoji,
            "--channel", channel,
            "--ts", ts,
            "--as", "user",
        ]
        try:
            proc = runner(cmd, capture_output=True, text=True, timeout=15)
        except Exception:  # noqa: BLE001
            warnings.append(f"清理启动表情 :{emoji}: 超时（ts={ts}，Slack 回复已发出）")
            continue
        if proc.returncode == 0 or _is_no_reaction_error(proc.stdout, proc.stderr):
            cleared.append(ts)
            continue
        warnings.append(f"清理启动表情 :{emoji}: 失败（ts={ts}，Slack 回复已发出）")
    return cleared, warnings


def send_via_slack_cli(
    slack_script,
    *,
    channel,
    thread_ts,
    blocks,
    fallback,
    mention_mode=None,
    allow_broadcast=False,
    allow_usergroup_mention=False,
    dry_run=False,
    runner=subprocess.run,
):
    with tempfile.TemporaryDirectory(prefix="multica-final-reply-") as tmp:
        os.chmod(tmp, 0o700)
        blocks_path = Path(tmp) / "blocks.json"
        fallback_path = Path(tmp) / "fallback.txt"
        blocks_path.write_text(json.dumps(blocks, ensure_ascii=False, indent=2), encoding="utf-8")
        fallback_path.write_text(fallback, encoding="utf-8")
        os.chmod(blocks_path, 0o600)
        os.chmod(fallback_path, 0o600)

        cmd = [
            sys.executable,
            slack_script,
            "send",
            "--as", "user",
            "--channel", channel,
            "--thread-ts", thread_ts,
            "--text-file", str(fallback_path),
            "--blocks-file", str(blocks_path),
        ]
        if mention_mode:
            cmd.extend(["--mention-mode", mention_mode])
        if allow_broadcast:
            cmd.append("--allow-broadcast")
        if allow_usergroup_mention:
            cmd.append("--allow-usergroup-mention")
        if dry_run:
            cmd.append("--dry-run")

        result = runner(cmd, capture_output=True, text=True, timeout=60)
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--issue", required=True, help="当前 Multica Issue UUID")
    parser.add_argument("--channel", required=True, help="目标 Slack channel ID（C/G/D...）")
    parser.add_argument("--thread-ts", required=True, help="根线程时间戳（例如 1796106269.923859）")
    body_group = parser.add_mutually_exclusive_group(required=True)
    body_group.add_argument("--body", default=None, help="标准 Markdown 正文")
    body_group.add_argument("--body-file", default=None, help="UTF-8 标准 Markdown 正文文件路径")
    parser.add_argument("--issue-identifier", default=None, help="已有任务编号（如 GRM-2297）")
    parser.add_argument("--workspace-slug", default=None, help="工作区 slug（默认读 FINAL_REPLY_WORKSPACE_SLUG）")
    parser.add_argument("--app-url", default=None, help="Multica 网页根地址（默认读 FINAL_REPLY_APP_URL）")
    parser.add_argument("--pr", action="append", default=[], help="成果 PR，格式 owner/repo#编号:分支，可重复")
    parser.add_argument("--branch", action="append", default=[], help="无 PR 的成果分支，格式 owner/repo:分支，可重复")
    parser.add_argument("--note", default=None, help="底部 10-20 字大白话内容简述（也可在正文末尾用 <!-- slack-footer:note ... -->）")
    parser.add_argument("--slack-script", default=None, help="显式指定 slack.py 路径")
    parser.add_argument("--mention-mode", choices=("resolve", "literal"), default=None)
    parser.add_argument("--allow-broadcast", action="store_true")
    parser.add_argument("--allow-usergroup-mention", action="store_true")
    parser.add_argument("--dry-run", action="store_true", help="仅预检不发送")
    parser.add_argument("--no-stats", action="store_true", help="跳过 run_context 采集")
    parser.add_argument("--after-ts", default=None, help="本轮触发消息 ts；传入后发送前自动检查原线程是否有更新的 @ 追问")
    parser.add_argument("--mention-user", default=None, help="追问检测匹配的目标 Slack User ID（默认 RELAY_OWNER_SLACK_USER_ID 或 U06GM8PAFEX）")
    parser.add_argument("--ignore-followups", action="store_true", help="忽略发送前追问闸门（已合并追问后重发时使用）")
    parser.add_argument("--auto-issue-comment", action="store_true", help="Slack 发送成功后自动回写简短 Multica Issue 评论")
    parser.add_argument("--issue-comment-parent", default=None, help="可选：回写 Multica 评论的 --parent 评论 ID")
    parser.add_argument("--clear-reaction-ts", action="append", default=[], help="发完后额外清除启动表情的消息 ts（可重复；默认已包含 --after-ts）")
    parser.add_argument("--clear-reaction-emoji", default=DEFAULT_CLEAR_REACTION_EMOJI, help="发完后清除的启动表情名（默认 lark_onesecond）")
    parser.add_argument("--keep-reaction", action="store_true", help="发完后保留启动表情，不执行自动清除")
    args = parser.parse_args(argv)

    try:
        if not _CHANNEL_RE.fullmatch(args.channel.strip()):
            raise SendReplyError(f"channel ID 格式无效：{args.channel}")
        if not _TS_RE.fullmatch(args.thread_ts.strip()):
            raise SendReplyError(f"thread_ts 格式无效：{args.thread_ts}")
        if args.after_ts is not None and not _TS_RE.fullmatch(args.after_ts.strip()):
            raise SendReplyError(f"after_ts 格式无效：{args.after_ts}")
        clear_reaction_emoji = args.clear_reaction_emoji.strip().strip(":")
        if not _EMOJI_NAME_RE.fullmatch(clear_reaction_emoji):
            raise SendReplyError(f"clear_reaction_emoji 格式无效：{args.clear_reaction_emoji}")
        reaction_targets = []
        if not args.keep_reaction:
            raw_targets = ([args.after_ts.strip()] if args.after_ts is not None else []) + [
                ts.strip() for ts in (args.clear_reaction_ts or [])
            ]
            seen_targets = set()
            for ts in raw_targets:
                if not _TS_RE.fullmatch(ts):
                    raise SendReplyError(f"clear_reaction_ts 格式无效：{ts}")
                if ts not in seen_targets:
                    seen_targets.add(ts)
                    reaction_targets.append(ts)
        mention_user_id = (args.mention_user or os.environ.get("RELAY_OWNER_SLACK_USER_ID") or DEFAULT_MENTION_USER_ID).strip()
        if not _USER_ID_RE.fullmatch(mention_user_id):
            raise SendReplyError(f"mention_user 格式无效：{mention_user_id}")

        if args.body_file is not None:
            body_path = Path(args.body_file).expanduser().resolve()
            if not body_path.is_file():
                raise SendReplyError(f"正文文件不存在：{body_path}")
            raw_body = body_path.read_text(encoding="utf-8")
        else:
            raw_body = args.body

        prs, branches = parse_pr_specs(args.pr, args.branch)
        slack_script = discover_slack_script(args.slack_script)

        should_check_followups = bool(args.after_ts) and not args.ignore_followups and not args.dry_run
        followup_warning = None
        pending_followups = []

        # 发送前并发执行统计采集与线程追问水位检查，零额外串行耗时。
        if should_check_followups and not args.no_stats:
            with ThreadPoolExecutor(max_workers=2) as pool:
                stats_fut = pool.submit(
                    collect_run_summary,
                    args.issue,
                    args.issue_identifier,
                    args.workspace_slug,
                    args.app_url,
                )
                fu_fut = pool.submit(
                    check_pending_followups,
                    slack_script,
                    channel=args.channel.strip(),
                    thread_ts=args.thread_ts.strip(),
                    after_ts=args.after_ts.strip(),
                    mention_user_id=mention_user_id,
                )
                summary, stats_warning = stats_fut.result()
                pending_followups, followup_warning = fu_fut.result()
        else:
            summary, stats_warning = (None, None) if args.no_stats else collect_run_summary(
                args.issue, args.issue_identifier, args.workspace_slug, args.app_url
            )
            if should_check_followups:
                pending_followups, followup_warning = check_pending_followups(
                    slack_script,
                    channel=args.channel.strip(),
                    thread_ts=args.thread_ts.strip(),
                    after_ts=args.after_ts.strip(),
                    mention_user_id=mention_user_id,
                )

        if pending_followups:
            print(json.dumps({
                "status": "pending_followups",
                "message": "原线程在当前触发消息之后有新的 @ 追问，请合并进回复后加 --ignore-followups（可附带 --clear-reaction-ts <追问ts> 一并清除追问启动表情）重发",
                "pending_followups": pending_followups,
            }, ensure_ascii=False))
            return 3

        blocks, fallback = build_payload(raw_body, summary, prs, branches, note=args.note)
    except SendReplyError as exc:
        print(json.dumps({"status": "error", "error": str(exc)}, ensure_ascii=False))
        return 1

    result = send_via_slack_cli(
        slack_script,
        channel=args.channel.strip(),
        thread_ts=args.thread_ts.strip(),
        blocks=blocks,
        fallback=fallback,
        mention_mode=args.mention_mode,
        allow_broadcast=args.allow_broadcast,
        allow_usergroup_mention=args.allow_usergroup_mention,
        dry_run=args.dry_run,
    )

    warnings = []
    if stats_warning:
        warnings.append(stats_warning)
    if followup_warning:
        warnings.append(followup_warning)

    parsed_stdout = None
    try:
        parsed_stdout = json.loads(result.stdout) if result.stdout.strip() else None
    except ValueError:
        parsed_stdout = None

    if result.returncode != 0:
        err_payload = {
            "status": "failed",
            "returncode": result.returncode,
            "error": (parsed_stdout or {}).get("error") if isinstance(parsed_stdout, dict) else (result.stderr.strip() or result.stdout.strip()[:500]),
            "warnings": warnings,
        }
        if isinstance(parsed_stdout, dict) and parsed_stdout.get("operation_status"):
            err_payload["operation_status"] = parsed_stdout["operation_status"]
        print(json.dumps(err_payload, ensure_ascii=False))
        return result.returncode

    permalink = parsed_stdout.get("permalink") if isinstance(parsed_stdout, dict) else None
    issue_comment_posted = None
    reactions_cleared = None
    should_comment = bool(args.auto_issue_comment) and not args.dry_run
    should_clear_reactions = bool(reaction_targets) and not args.dry_run

    # 发送成功后并发执行 Multica 回执评论与触发消息启动表情清理，零额外串行耗时。
    if should_comment and should_clear_reactions:
        with ThreadPoolExecutor(max_workers=2) as pool:
            comment_fut = pool.submit(
                post_issue_receipt_comment,
                args.issue,
                body_markdown=raw_body,
                permalink=permalink,
                parent_comment_id=args.issue_comment_parent,
            )
            clear_fut = pool.submit(
                clear_trigger_reactions,
                slack_script,
                channel=args.channel.strip(),
                timestamps=reaction_targets,
                emoji=clear_reaction_emoji,
            )
            issue_comment_posted, comment_warn = comment_fut.result()
            reactions_cleared, clear_warns = clear_fut.result()
        if comment_warn:
            warnings.append(comment_warn)
        warnings.extend(clear_warns)
    else:
        if should_comment:
            issue_comment_posted, comment_warn = post_issue_receipt_comment(
                args.issue,
                body_markdown=raw_body,
                permalink=permalink,
                parent_comment_id=args.issue_comment_parent,
            )
            if comment_warn:
                warnings.append(comment_warn)
        if should_clear_reactions:
            reactions_cleared, clear_warns = clear_trigger_reactions(
                slack_script,
                channel=args.channel.strip(),
                timestamps=reaction_targets,
                emoji=clear_reaction_emoji,
            )
            warnings.extend(clear_warns)

    if isinstance(parsed_stdout, dict):
        warnings.extend(parsed_stdout.get("warnings") or [])
        compact = {
            "status": parsed_stdout.get("status", "sent"),
            "operation_status": parsed_stdout.get("operation_status", "succeeded"),
            "channel_id": (parsed_stdout.get("channel") or {}).get("id") or args.channel.strip(),
            "thread_ts": args.thread_ts.strip(),
            "ts": (parsed_stdout.get("message") or {}).get("ts"),
            "permalink": permalink,
            "preview_digest": parsed_stdout.get("preview_digest") if args.dry_run else None,
            "issue_comment_posted": issue_comment_posted,
            "reactions_cleared": reactions_cleared,
            "statistics": (summary or {}).get("statistics") or {},
            "warnings": warnings,
        }
        compact = {k: v for k, v in compact.items() if v is not None}
        print(json.dumps(compact, ensure_ascii=False))
        return 0

    out = {"status": "sent", "warnings": warnings}
    if issue_comment_posted is not None:
        out["issue_comment_posted"] = issue_comment_posted
    if reactions_cleared is not None:
        out["reactions_cleared"] = reactions_cleared
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
