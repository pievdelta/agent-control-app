"""Checks the status reader against made-up agent folders."""
import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

READER = Path(__file__).resolve().parent.parent / "src-tauri" / "scripts" / "agent_status.py"


class StatusReaderTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.locks = []

    def tearDown(self):
        for handle in self.locks:
            handle.close()

    def folder(self, name):
        path = self.home / ".local/state" / name
        path.mkdir(parents=True, exist_ok=True)
        return path

    def hold_lock(self, path):
        path.touch()
        handle = path.open("r")
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.locks.append(handle)

    def read(self):
        env = dict(os.environ, HOME=str(self.home))
        out = subprocess.run([sys.executable, "-I", str(READER)], env=env, check=True,
                             capture_output=True, text=True).stdout
        return {a["id"]: a for a in json.loads(out)["agents"]}

    def test_nothing_installed(self):
        agents = self.read()
        self.assertEqual({a["state"] for a in agents.values()}, {"not-installed"})

    def test_codex_working_on_a_story(self):
        root = self.folder("dreamline-agent")
        (root / "state.json").write_text(json.dumps({"working_story": "story-1", "active_engine": "codex"}))
        self.hold_lock(root / "runner.lock")
        agents = self.read()
        self.assertEqual(agents["codex"]["state"], "working")
        self.assertEqual(agents["codex"]["story"], "story-1")
        self.assertEqual(agents["antigravity"]["state"], "idle")

    def test_story_title_replaces_its_id(self):
        root = self.folder("dreamline-agent")
        (root / "state.json").write_text(json.dumps({"working_story": "story-1", "active_engine": "antigravity"}))
        (root / "story-backlog.json").write_text(json.dumps([{"id": "story-1", "title": "Show the map"}]))
        self.hold_lock(root / "runner.lock")
        agents = self.read()
        self.assertEqual(agents["antigravity"]["state"], "working")
        self.assertEqual(agents["antigravity"]["story"], "Show the map")

    def test_stale_antigravity_note_still_idle_while_running(self):
        root = self.folder("dreamline-agent")
        (root / "state.json").write_text("{}")
        (root / "antigravity-review-state.json").write_text(json.dumps({"state": "idle", "reported_at": time.time() - 7200}))
        self.hold_lock(root / "runner.lock")
        self.assertEqual(self.read()["antigravity"]["state"], "idle")

    def test_paused_wins(self):
        root = self.folder("dreamline-agent")
        (root / "paused").touch()
        self.hold_lock(root / "runner.lock")
        agents = self.read()
        self.assertEqual(agents["codex"]["state"], "paused")
        self.assertEqual(agents["antigravity"]["state"], "paused")

    def test_stopped_runner_is_not_running(self):
        self.folder("dreamline-agent")
        self.assertEqual(self.read()["codex"]["state"], "offline")

    def test_workers_report_pause_and_faster_work(self):
        root = self.folder("dreamline-agent")
        (root / "paused").touch()
        (root / "boost.json").write_text(json.dumps({"until": time.time() + 600}))
        env = dict(os.environ, HOME=str(self.home))
        out = json.loads(subprocess.run([sys.executable, "-I", str(READER)], env=env, check=True,
                                        capture_output=True, text=True).stdout)
        workers = {w["id"]: w for w in out["workers"]}
        self.assertTrue(workers["story-team"]["paused"])
        self.assertIsNotNone(workers["story-team"]["boost_until"])
        self.assertFalse(workers["claude"]["installed"])

    def test_claude_heartbeat(self):
        root = self.folder("claude-agent")
        self.hold_lock(root / "runner.lock")
        (root / "heartbeat.json").write_text(json.dumps({"state": "working", "reported_at": time.time()}))
        self.assertEqual(self.read()["claude"]["state"], "working")
        (root / "heartbeat.json").write_text(json.dumps({"state": "working", "reported_at": time.time() - 3600}))
        self.assertEqual(self.read()["claude"]["state"], "offline")


if __name__ == "__main__":
    unittest.main()
