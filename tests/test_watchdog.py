"""Checks the watchdog against made-up agent folders."""
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "src-tauri" / "scripts" / "watchdog.py"


class WatchdogTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.team = self.home / ".local/state/dreamline-agent"
        self.claude = self.home / ".local/state/claude-agent"
        self.team.mkdir(parents=True)
        self.claude.mkdir(parents=True)
        self.locks = []

    def tearDown(self):
        for handle in self.locks:
            handle.close()

    def hold_lock(self, folder):
        handle = (folder / "runner.lock").open("a")
        fcntl.flock(handle, fcntl.LOCK_EX)
        self.locks.append(handle)

    def health(self, folder, **values):
        (folder / "health.json").write_text(json.dumps(values))

    def run_it(self, usage=None):
        out = subprocess.run([sys.executable, "-I", str(SCRIPT)], input=json.dumps(usage or {}),
                             env={"HOME": str(self.home), "PATH": "/usr/bin:/bin"},
                             capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_not_running_is_restarted(self):
        result = self.run_it()
        self.assertTrue(result["story-team"]["stuck"])
        self.assertEqual(result["story-team"]["recover"], "start")

    def test_paused_is_never_stuck(self):
        (self.team / "paused").touch()
        self.assertFalse(self.run_it()["story-team"]["stuck"])

    def test_idle_with_a_reason_and_no_progress_is_stuck(self):
        self.hold_lock(self.team)
        now = time.time()
        self.health(self.team, at=now, progress=False, last_progress_at=now - 5 * 3600,
                    reason="can't read the story list", detail="remote instruction JSON was invalid", since=now - 3600)
        info = self.run_it()["story-team"]
        self.assertTrue(info["stuck"])
        self.assertEqual(info["reason"], "can't read the story list")
        self.assertIsNone(info["recover"])
        log = (self.home / ".local/state/agent-control/watchdog.log").read_text()
        self.assertIn("story-team: stuck: can't read the story list", log)

    def test_recent_progress_is_fine(self):
        self.hold_lock(self.team)
        now = time.time()
        self.health(self.team, at=now, progress=False, last_progress_at=now - 1800, reason="a story failed")
        self.assertFalse(self.run_it()["story-team"]["stuck"])

    def test_new_reason_without_history_gets_the_grace_period(self):
        self.hold_lock(self.team)
        now = time.time()
        self.health(self.team, at=now, progress=False, last_progress_at=None, reason="waiting on open PRs", since=now)
        self.assertFalse(self.run_it()["story-team"]["stuck"])

    def test_out_of_usage_is_not_stuck(self):
        self.hold_lock(self.team)
        self.health(self.team, at=time.time(), progress=False, reason="a story failed")
        usage = {"codex": [{"label": "Week", "left_percent": 2}], "antigravity": [{"label": "Gemini week", "left_percent": 1}]}
        info = self.run_it(usage)["story-team"]
        self.assertFalse(info["stuck"])
        self.assertIn("out of usage", info["reason"])

    def test_hung_program(self):
        self.hold_lock(self.claude)
        self.health(self.claude, at=time.time() - 6 * 3600)
        info = self.run_it()["claude"]
        self.assertTrue(info["stuck"])
        self.assertIn("hung", info["reason"])

    def test_parked_issues_are_stuck(self):
        self.hold_lock(self.claude)
        self.health(self.claude, at=time.time(), progress=False, parked={"Repo#504": "too-large: 7 files"})
        info = self.run_it()["claude"]
        self.assertTrue(info["stuck"])
        self.assertIn("Repo#504", info["detail"])


if __name__ == "__main__":
    unittest.main()
