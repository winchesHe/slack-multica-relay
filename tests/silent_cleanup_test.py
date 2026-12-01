"""验证静默收尾一键脚本：移除启动表情并回读确认。"""
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest

SCRIPTS_DIR = Path(__file__).parents[1] / "multica-skills/multica-final-reply/scripts"
spec = importlib.util.spec_from_file_location("silent_cleanup", SCRIPTS_DIR / "silent_cleanup.py")
sc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sc)


class SilentCleanupTests(unittest.TestCase):
    def test_removes_and_verifies_reaction_absent(self):
        calls = []

        def fake_runner(cmd, **kwargs):
            calls.append(cmd)
            if "react" in cmd:
                return subprocess.CompletedProcess(
                    cmd, 0,
                    stdout=json.dumps({"result": "removed", "actor": {"user_id": "U06GM8PAFEX"}}),
                    stderr="",
                )
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=json.dumps({"message": {"raw": {"reactions": [{"name": "lark_onesecond", "users": ["UOTHER"]}]}}}),
                stderr="",
            )

        code, payload = sc.run_cleanup(
            slack_script="/mock/slack.py",
            channel="C01TT9K995M",
            ts="1796106359.182379",
            thread_ts="1796106269.923859",
            runner=fake_runner,
        )
        self.assertEqual(code, 0)
        self.assertEqual(payload["status"], "cleaned")
        self.assertTrue(payload["verified"])
        self.assertEqual(len(calls), 2)
        self.assertIn("--url", calls[1])
        self.assertIn("https://slack.com/archives/C01TT9K995M/p1796106359182379?thread_ts=1796106269.923859&cid=C01TT9K995M", calls[1])

    def test_fails_if_reaction_still_present_for_actor(self):
        def fake_runner(cmd, **kwargs):
            if "react" in cmd:
                return subprocess.CompletedProcess(
                    cmd, 0,
                    stdout=json.dumps({"result": "removed", "actor": {"user_id": "U06GM8PAFEX"}}),
                    stderr="",
                )
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=json.dumps({"message": {"raw": {"reactions": [{"name": "lark_onesecond", "users": ["U06GM8PAFEX"]}]}}}),
                stderr="",
            )

        code, payload = sc.run_cleanup(
            slack_script="/mock/slack.py",
            channel="C01TT9K995M",
            ts="1796106359.182379",
            runner=fake_runner,
        )
        self.assertEqual(code, 1)
        self.assertFalse(payload["verified"])
        self.assertEqual(payload["stage"], "verify")

    def test_fails_when_remove_returns_error(self):
        def fake_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(
                cmd, 1,
                stdout=json.dumps({"error": "no_reaction"}),
                stderr="",
            )

        code, payload = sc.run_cleanup(
            slack_script="/mock/slack.py",
            channel="C01TT9K995M",
            ts="1796106359.182379",
            runner=fake_runner,
        )
        self.assertEqual(code, 1)
        self.assertEqual(payload["stage"], "remove")
        self.assertEqual(payload["error"], "no_reaction")

    def test_detects_reaction_in_top_level_slack_get_payload(self):
        def fake_runner(cmd, **kwargs):
            if "react" in cmd:
                return subprocess.CompletedProcess(
                    cmd, 0,
                    stdout=json.dumps({"result": "removed", "actor": {"user_id": "U06GM8PAFEX"}}),
                    stderr="",
                )
            # slack.py get 实际把 reactions / raw.reactions 放在顶层而非 message 字段下。
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=json.dumps({"ts": "1796106359.182379", "reactions": [{"name": "lark_onesecond", "users": ["U06GM8PAFEX"]}]}),
                stderr="",
            )

        code, payload = sc.run_cleanup(
            slack_script="/mock/slack.py",
            channel="C01TT9K995M",
            ts="1796106359.182379",
            runner=fake_runner,
        )
        self.assertEqual(code, 1)
        self.assertEqual(payload["stage"], "verify")
        self.assertFalse(payload["verified"])


if __name__ == "__main__":
    unittest.main()
