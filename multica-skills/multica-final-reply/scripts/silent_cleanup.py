#!/usr/bin/env python3
"""静默收尾一键脚本：移除启动表情并回读原消息确认已清理。"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from send_reply import discover_slack_script, SendReplyError  # noqa: E402

_CHANNEL_RE = re.compile(r"^[CDG][A-Z0-9]+$")
_TS_RE = re.compile(r"^\d+\.\d{1,6}$")


def _build_permalink(channel, ts, thread_ts=None):
    sec, _, frac = ts.partition(".")
    p_ts = f"p{sec}{frac.ljust(6, '0')[:6]}"
    base = f"https://slack.com/archives/{channel}/{p_ts}"
    if thread_ts and thread_ts != ts:
        return f"{base}?thread_ts={thread_ts}&cid={channel}"
    return base


def _extract_reactions(payload):
    if not isinstance(payload, dict):
        return []
    # slack.py get 返回顶层 reactions / raw.reactions；同时兼容嵌套在 message 下的结构。
    candidates = [payload]
    if isinstance(payload.get("message"), dict):
        candidates.insert(0, payload["message"])
    for container in candidates:
        raw = container.get("raw") if isinstance(container.get("raw"), dict) else None
        if raw and isinstance(raw.get("reactions"), list):
            return raw["reactions"]
        if isinstance(container.get("reactions"), list):
            return container["reactions"]
    return []


def run_cleanup(
    *,
    slack_script,
    channel,
    ts,
    thread_ts=None,
    emoji="lark_onesecond",
    actor="user",
    runner=subprocess.run,
):
    remove_cmd = [
        sys.executable,
        slack_script,
        "react",
        "--remove",
        "--emoji", emoji,
        "--channel", channel,
        "--ts", ts,
        "--as", actor,
    ]
    rem_res = runner(remove_cmd, capture_output=True, text=True, timeout=30)
    rem_json = None
    try:
        rem_json = json.loads(rem_res.stdout) if rem_res.stdout.strip() else None
    except ValueError:
        rem_json = None

    if rem_res.returncode != 0:
        err = (rem_json or {}).get("error") if isinstance(rem_json, dict) else (rem_res.stderr.strip() or rem_res.stdout.strip()[:300])
        return rem_res.returncode, {"status": "failed", "stage": "remove", "verified": False, "error": err}

    actor_user_id = None
    if isinstance(rem_json, dict) and isinstance(rem_json.get("actor"), dict):
        actor_user_id = rem_json["actor"].get("user_id")

    # 回读同一消息确认当前身份已无该启动表情（slack.py get 仅接受 --url）。
    get_cmd = [
        sys.executable,
        slack_script,
        "get",
        "--url", _build_permalink(channel, ts, thread_ts),
        "--as", actor,
    ]
    get_res = runner(get_cmd, capture_output=True, text=True, timeout=30)
    get_json = None
    try:
        get_json = json.loads(get_res.stdout) if get_res.stdout.strip() else None
    except ValueError:
        get_json = None

    if get_res.returncode != 0 or not isinstance(get_json, dict):
        return 0, {
            "status": "removed_unverified",
            "verified": False,
            "emoji": emoji,
            "warning": "已执行移除，但回读确认失败",
        }

    still_present = False
    for r in _extract_reactions(get_json):
        if isinstance(r, dict) and r.get("name") == emoji:
            users = r.get("users") or []
            if actor_user_id:
                if actor_user_id in users:
                    still_present = True
            elif users:
                still_present = True

    if still_present:
        return 1, {"status": "failed", "stage": "verify", "verified": False, "error": f"回读发现表情 :{emoji}: 仍存在"}

    return 0, {"status": "cleaned", "verified": True, "emoji": emoji, "channel": channel, "ts": ts}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", required=True, help="目标 channel ID")
    parser.add_argument("--ts", required=True, help="触发消息 ts（eventPayload.messageTs）")
    parser.add_argument("--thread-ts", default=None, help="根线程 ts（reply 消息时传入）")
    parser.add_argument("--emoji", default="lark_onesecond", help="待清理的启动表情名（不带冒号）")
    parser.add_argument("--as", dest="actor", choices=("user", "bot"), default="user", help="移除身份（禁止 auto）")
    parser.add_argument("--slack-script", default=None, help="显式指定 slack.py 路径")
    args = parser.parse_args(argv)

    try:
        if not _CHANNEL_RE.fullmatch(args.channel.strip()):
            raise SendReplyError(f"channel ID 格式无效：{args.channel}")
        if not _TS_RE.fullmatch(args.ts.strip()):
            raise SendReplyError(f"ts 格式无效：{args.ts}")
        slack_script = discover_slack_script(args.slack_script)
    except SendReplyError as exc:
        print(json.dumps({"status": "error", "error": str(exc)}, ensure_ascii=False))
        return 1

    code, payload = run_cleanup(
        slack_script=slack_script,
        channel=args.channel.strip(),
        ts=args.ts.strip(),
        thread_ts=args.thread_ts.strip() if args.thread_ts else None,
        emoji=args.emoji.strip().strip(":"),
        actor=args.actor,
    )
    print(json.dumps(payload, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
