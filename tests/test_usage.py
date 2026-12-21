"""Checks the usage helper against made-up Codex, Antigravity and Claude tools."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "src-tauri" / "scripts" / "usage.py"
CODEX = r'''#!/usr/bin/env python3
import json, sys
for text in sys.stdin:
    msg = json.loads(text)
    if msg.get("id") == 2:
        print(json.dumps({"id": 2, "result": {"rateLimits": {
            "primary": {"usedPercent": 13, "windowDurationMins": 300, "resetsAt": 100},
            "secondary": {"usedPercent": 27, "windowDurationMins": 10080, "resetsAt": 200}}}}), flush=True)
'''
AGY = "#!/bin/sh\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t38%%\\t2026-12-23T16:30:30Z\\nClaude and GPT models\\tFive Hour Limit Remaining\\t100%%\\t\\n'\n"
CLAUDE = "#!/bin/sh\necho 'Current session: 27% used · resets Dec 21, 2:40am (America/New_York)'\necho 'Current week (all models): 46% used · resets Dec 23, 12pm (America/New_York)'\n"


class UsageTest(unittest.TestCase):
    def run_with(self, tools):
        home = Path(tempfile.mkdtemp())
        folder = home / ".local/bin"
        folder.mkdir(parents=True)
        for name, text in tools.items():
            (folder / name).write_text(text)
            (folder / name).chmod(0o755)
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin"}
        out = subprocess.run([sys.executable, "-I", str(SCRIPT)], env=env, capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_reads_all_three(self):
        usage = self.run_with({"codex": CODEX, "agy": AGY, "claude": CLAUDE})
        self.assertEqual(usage["codex"], [
            {"label": "Week", "left_percent": 73, "resets_at": 200, "resets_text": None},
            {"label": "5-hour", "left_percent": 87, "resets_at": 100, "resets_text": None}])
        self.assertEqual(usage["antigravity"][0]["label"], "Gemini week")
        self.assertEqual(usage["antigravity"][0]["left_percent"], 38)
        self.assertEqual(usage["antigravity"][1], {"label": "Claude/GPT 5-hour", "left_percent": 100, "resets_at": None, "resets_text": None})
        week = usage["claude"][0]
        self.assertEqual((week["label"], week["left_percent"], week["resets_text"]),
                         ("Week", 54, "Dec 23, 12pm (America/New_York)"))
        from datetime import datetime
        from zoneinfo import ZoneInfo
        when = datetime.fromtimestamp(week["resets_at"], ZoneInfo("America/New_York"))
        self.assertEqual((when.month, when.day, when.hour, when.minute), (12, 23, 12, 0))
        self.assertEqual(usage["claude"][1]["left_percent"], 73)

    def test_missing_or_broken_tools_are_left_out(self):
        usage = self.run_with({"claude": "#!/bin/sh\necho nothing useful\n", "agy": "#!/bin/sh\nexit 3\n"})
        self.assertEqual(usage, {})


if __name__ == "__main__":
    unittest.main()
