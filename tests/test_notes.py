"""Checks the shared-notes helper writes the file the agents read."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "src-tauri" / "scripts" / "notes.py"


class NotesTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())

    def run_script(self, notes, check=True):
        env = dict(os.environ, HOME=str(self.home))
        return subprocess.run([sys.executable, "-I", str(SCRIPT)], input=json.dumps(notes), env=env,
                              capture_output=True, text=True, check=check)

    def saved(self):
        return (self.home / ".local/state/agent-control/shared-notes.md").read_text()

    def test_writes_each_note_on_one_line(self):
        out = self.run_script([
            {"id": 3, "text": "Finish the portal\nbefore new prototypes", "created_at": 1797724800000, "added_by": "Gemini (signed in as someone)"},
            {"id": 4, "text": "  ", "created_at": 1797811200000, "added_by": None},
            {"id": "x", "text": "bad id"},
        ])
        self.assertEqual(json.loads(out.stdout), {"saved": 3})
        text = self.saved()
        self.assertIn("- #3 (2026-12-20, from Gemini (signed in as someone)): Finish the portal before new prototypes", text)
        self.assertNotIn("#4", text)
        self.assertNotIn("bad id", text)

    def test_no_notes_replaces_old_ones(self):
        self.run_script([{"id": 1, "text": "old", "created_at": 0, "added_by": "a chat"}])
        self.run_script([])
        self.assertIn("(no notes)", self.saved())
        self.assertNotIn("old", self.saved())

    def test_long_notes_are_cut(self):
        self.run_script([{"id": 1, "text": "x" * 5000, "created_at": 0, "added_by": "a chat"}])
        self.assertLess(len(self.saved()), 2400)

    def test_refuses_what_is_not_a_list(self):
        self.assertNotEqual(self.run_script({"id": 1}, check=False).returncode, 0)


if __name__ == "__main__":
    unittest.main()
