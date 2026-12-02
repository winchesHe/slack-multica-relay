"""验证 multica-final-reply 一键组装、语法规范化与发送脚本。"""
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS_DIR = Path(__file__).parents[1] / "multica-skills/multica-final-reply/scripts"
spec = importlib.util.spec_from_file_location("send_reply", SCRIPTS_DIR / "send_reply.py")
send_reply = importlib.util.module_from_spec(spec)
spec.loader.exec_module(send_reply)


class SendReplyTests(unittest.TestCase):
    def test_prepare_markdown_body_normalizes_links_urls_and_cjk_bold_outside_code(self):
        raw = (
            "结论：详见<https://github.com/org/repo/pull/1|PR #1>，另外链接：https://example.com/a\n"
            "**缺人工 Approve（分支规则）**导致一直未合入，且是**（关键）**原因\n"
            "行内代码 `<https://keep.me|raw>` 和 `PR：https://keep.me` 不改写\n"
            "```text\n"
            "<https://fence.keep|raw>\n"
            "PR：https://fence.keep\n"
            "```"
        )
        out = send_reply.prepare_markdown_body(raw)
        self.assertIn("[PR #1](https://github.com/org/repo/pull/1)", out)
        self.assertIn("链接： https://example.com/a", out)
        self.assertIn("**缺人工 Approve（分支规则）** 导致一直未合入", out)
        self.assertIn("且是 **（关键）** 原因", out)
        self.assertIn("`<https://keep.me|raw>`", out)
        self.assertIn("`PR：https://keep.me`", out)
        self.assertIn("<https://fence.keep|raw>", out)
        self.assertIn("PR：https://fence.keep", out)

    def test_prepare_markdown_body_rejects_empty_unclosed_fence_and_over_limit(self):
        with self.assertRaises(send_reply.SendReplyError):
            send_reply.prepare_markdown_body("   ")
        with self.assertRaises(send_reply.SendReplyError):
            send_reply.prepare_markdown_body("```python\nprint(1)")
        with self.assertRaises(send_reply.SendReplyError):
            send_reply.prepare_markdown_body("x" * 12001)

    def test_build_payload_generates_markdown_block_footer_and_matching_fallback(self):
        summary = {
            "issue_identifier": "GRM-2297",
            "issue_url": "https://multica.devops.moego.dev/grm/issues/01a23048-1ba8-7864-8ce9-da3b0c1cfdb3",
            "statistics": {
                "duration_seconds": 95,
                "model": "gemini-4-hydrogen-high",
                "service_tier": "priority",
                "tools": 12,
                "skills": 2,
            },
        }
        prs, branches = send_reply.parse_pr_specs(
            ["MoeGolibrary/moego-server-grooming#1915:bugfix-invoice-null-items"],
            ["MoeGolibrary/moego-server-grooming:bugfix-invoice-null-items", "winchesHe/app:feat/a"],
        )
        with patch.object(send_reply.random, "choice", return_value=":longdog_1::longdog_2::longdog_3::longdog_4:") as mock_choice:
            blocks, fallback = send_reply.build_payload("排查完成 :gude:", summary, prs, branches)
        mock_choice.assert_called_once_with(send_reply.BOT_SIGNATURE_EMOJIS)
        self.assertEqual(
            send_reply.BOT_SIGNATURE_EMOJIS,
            (
                ":pacman_1::pacman_2::pacman_3::pacman_4:",
                ":longdog_1::longdog_2::longdog_3::longdog_4:",
                ":nyan_1::nyan_2::nyan_3::nyan_4:",
            ),
        )
        self.assertEqual(blocks[0], {"type": "markdown", "text": "排查完成 :gude:"})
        stat_text = blocks[1]["elements"][0]["text"]
        self.assertIn(":agent_time: 1分35秒", stat_text)
        self.assertIn(":agent_mdi_robot_outline_muted: win's bot :longdog_1::longdog_2::longdog_3::longdog_4:", stat_text)
        self.assertNotIn("gemini-4-hydrogen-high", stat_text)
        self.assertIn(":agent_tool: 12 tools", stat_text)
        self.assertIn(":agent_skill: 2 skills", stat_text)
        self.assertIn("<https://multica.devops.moego.dev/grm/issues/01a23048-1ba8-7864-8ce9-da3b0c1cfdb3|GRM-2297>", stat_text)
        # PR 去重掉同分支的 branch 项，保留独立 branch 项
        self.assertEqual(len(blocks), 4)
        self.assertIn("moego-server-grooming · `bugfix-invoice-null-items` · <https://github.com/MoeGolibrary/moego-server-grooming/pull/1915|PR #1915>", blocks[2]["elements"][0]["text"])
        self.assertIn("app · `feat/a`", blocks[3]["elements"][0]["text"])
        self.assertIn("耗时 1分35秒 · win's bot · 12 tools · 2 skills · GRM-2297 https://multica.devops.moego.dev/grm/issues/01a23048-1ba8-7864-8ce9-da3b0c1cfdb3", fallback)
        self.assertNotIn("gemini-4-hydrogen-high", fallback)

    def test_main_sends_directly_without_dry_run_and_degrades_on_stats_failure(self):
        captured = {}

        def fake_runner(cmd, **kwargs):
            captured["cmd"] = cmd
            blocks_idx = cmd.index("--blocks-file") + 1
            text_idx = cmd.index("--text-file") + 1
            captured["blocks"] = json.loads(Path(cmd[blocks_idx]).read_text(encoding="utf-8"))
            captured["fallback"] = Path(cmd[text_idx]).read_text(encoding="utf-8")
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=json.dumps({
                    "status": "sent",
                    "operation_status": "succeeded",
                    "channel": {"id": "C01TT9K995M"},
                    "message": {"ts": "1796106684.684749"},
                    "permalink": "https://moegoworkspace.slack.com/archives/C01TT9K995M/p1796106684684749",
                    "warnings": [],
                }),
                stderr="",
            )

        with tempfile.TemporaryDirectory() as tmp:
            body_file = Path(tmp) / "reply.md"
            body_file.write_text("**结论**：已定位 :gude:", encoding="utf-8")
            fake_slack = Path(tmp) / "slack.py"
            fake_slack.write_text("# mock", encoding="utf-8")
            stdout_buf = io.StringIO()
            orig_send = send_reply.send_via_slack_cli
            with patch.object(send_reply, "collect_run_summary", return_value=(None, "统计暂不可用")), \
                    patch.object(send_reply, "send_via_slack_cli", side_effect=lambda *a, **kw: orig_send(*a, runner=fake_runner, **kw)), \
                    patch("sys.stdout", stdout_buf):
                code = send_reply.main([
                    "--issue", "01a23048-1ba8-7864-8ce9-da3b0c1cfdb3",
                    "--channel", "C01TT9K995M",
                    "--thread-ts", "1796106269.923859",
                    "--body-file", str(body_file),
                    "--slack-script", str(fake_slack),
                ])
        self.assertEqual(code, 0)
        self.assertNotIn("--dry-run", captured["cmd"])
        self.assertIn("--as", captured["cmd"])
        self.assertEqual(captured["blocks"], [{"type": "markdown", "text": "**结论**：已定位 :gude:"}])
        result = json.loads(stdout_buf.getvalue())
        self.assertEqual(result["status"], "sent")
        self.assertIn("统计暂不可用", result["warnings"])

    def test_main_propagates_unknown_failure_without_retry(self):
        calls = []

        def fake_runner(cmd, **kwargs):
            calls.append(cmd)
            return subprocess.CompletedProcess(
                cmd, 2,
                stdout=json.dumps({"status": "unknown", "operation_status": "unknown", "error": "timeout"}),
                stderr="",
            )

        with tempfile.TemporaryDirectory() as tmp:
            fake_slack = Path(tmp) / "slack.py"
            fake_slack.write_text("# mock", encoding="utf-8")
            stdout_buf = io.StringIO()
            orig_send = send_reply.send_via_slack_cli
            with patch.object(send_reply, "collect_run_summary", return_value=(None, None)), \
                    patch.object(send_reply, "send_via_slack_cli", side_effect=lambda *a, **kw: orig_send(*a, runner=fake_runner, **kw)), \
                    patch("sys.stdout", stdout_buf):
                code = send_reply.main([
                    "--issue", "01a23048-1ba8-7864-8ce9-da3b0c1cfdb3",
                    "--channel", "C01TT9K995M",
                    "--thread-ts", "1796106269.923859",
                    "--body", "测试回复",
                    "--slack-script", str(fake_slack),
                ])
        self.assertEqual(code, 2)
        self.assertEqual(len(calls), 1)
        out = json.loads(stdout_buf.getvalue())
        self.assertEqual(out["operation_status"], "unknown")

    def test_pre_send_watermark_gate_blocks_on_newer_mention_and_ignores_own_reply(self):
        replies_payload = {
            "messages": [
                {"ts": "1796180661.366839", "text_raw": "<@U06GM8PAFEX> 问题 1", "author": {"display_name": "Rex"}},
                {"ts": "1796180884.031669", "text_raw": "<@U06GM8PAFEX> 这里 retell 是怎么处理的", "author": {"display_name": "winches"}},
                {"ts": "1796180900.000001", "text_raw": "老回复 win's bot", "author": {"display_name": "winches"}},
            ]
        }

        def fake_check_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(replies_payload), stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            fake_slack = Path(tmp) / "slack.py"
            fake_slack.write_text("# mock", encoding="utf-8")
            stdout_buf = io.StringIO()
            send_called = []
            orig_check = send_reply.check_pending_followups
            with patch.object(send_reply, "collect_run_summary", return_value=(None, None)), \
                    patch.object(send_reply, "check_pending_followups", side_effect=lambda *a, **kw: orig_check(*a, runner=fake_check_runner, **kw)), \
                    patch.object(send_reply, "send_via_slack_cli", side_effect=lambda *a, **kw: send_called.append(1)), \
                    patch("sys.stdout", stdout_buf):
                code = send_reply.main([
                    "--issue", "01a23048-1ba8-7864-8ce9-da3b0c1cfdb3",
                    "--channel", "C0CGU0V4W72",
                    "--thread-ts", "1796178557.565719",
                    "--after-ts", "1796180661.366839",
                    "--body", "仅回答问题 1",
                    "--slack-script", str(fake_slack),
                ])
        self.assertEqual(code, 3)
        self.assertEqual(send_called, [])
        out = json.loads(stdout_buf.getvalue())
        self.assertEqual(out["status"], "pending_followups")
        self.assertEqual(len(out["pending_followups"]), 1)
        self.assertEqual(out["pending_followups"][0]["ts"], "1796180884.031669")

    def test_auto_issue_comment_posts_receipt_after_slack_send(self):
        comment_calls = []

        def fake_send_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=json.dumps({
                    "status": "sent",
                    "operation_status": "succeeded",
                    "channel": {"id": "C0CGU0V4W72"},
                    "message": {"ts": "1796181235.166619"},
                    "permalink": "https://moegoworkspace.slack.com/archives/C0CGU0V4W72/p1796181235166619",
                    "warnings": [],
                }),
                stderr="",
            )

        def fake_comment_runner(cmd, **kwargs):
            comment_calls.append((cmd, kwargs.get("input")))
            return subprocess.CompletedProcess(cmd, 0, stdout='{"id":"c1"}', stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            fake_slack = Path(tmp) / "slack.py"
            fake_slack.write_text("# mock", encoding="utf-8")
            stdout_buf = io.StringIO()
            orig_send = send_reply.send_via_slack_cli
            orig_post = send_reply.post_issue_receipt_comment
            with patch.object(send_reply, "collect_run_summary", return_value=(None, None)), \
                    patch.object(send_reply, "send_via_slack_cli", side_effect=lambda *a, **kw: orig_send(*a, runner=fake_send_runner, **kw)), \
                    patch.object(send_reply, "post_issue_receipt_comment", side_effect=lambda *a, **kw: orig_post(*a, runner=fake_comment_runner, **kw)), \
                    patch("sys.stdout", stdout_buf):
                code = send_reply.main([
                    "--issue", "01a23048-1ba8-7864-8ce9-da3b0c1cfdb3",
                    "--channel", "C0CGU0V4W72",
                    "--thread-ts", "1796178557.565719",
                    "--auto-issue-comment",
                    "--issue-comment-parent", "01a234b9-435a-7f13-bd31-6aea5f800001",
                    "--body", "Retell V1 直接告知已创建。",
                    "--slack-script", str(fake_slack),
                ])
        self.assertEqual(code, 0)
        self.assertEqual(len(comment_calls), 1)
        cmd, body_in = comment_calls[0]
        self.assertIn("--parent", cmd)
        self.assertIn("01a234b9-435a-7f13-bd31-6aea5f800001", cmd)
        self.assertIn("https://moegoworkspace.slack.com/archives/C0CGU0V4W72/p1796181235166619", body_in)
        out = json.loads(stdout_buf.getvalue())
        self.assertTrue(out["issue_comment_posted"])


if __name__ == "__main__":
    unittest.main()
