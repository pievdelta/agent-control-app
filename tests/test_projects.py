"""Checks the Projects helper against a made-up Claude agent and GitHub CLI."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "src-tauri" / "scripts" / "projects.py"
AGENT = '''OWNER = "someone"
REPOS = ("one", "two")
def active_repos():
    return REPOS
'''
GH = '''#!/bin/sh
echo '[{"name": "one"}, {"name": "two"}, {"name": "three"}, {"name": "WORK"}]'
'''


class ProjectsTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.bin = Path(tempfile.mkdtemp())
        gh = self.bin / "gh"
        gh.write_text(GH)
        gh.chmod(0o755)

    def run_script(self, *args, check=True):
        env = dict(os.environ, HOME=str(self.home), PATH=f"{self.bin}:{os.environ['PATH']}")
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], env=env, capture_output=True,
                              text=True, check=check)

    def install_agent(self, text=AGENT):
        folder = self.home / ".local/state/claude-agent"
        folder.mkdir(parents=True)
        (folder / "agent.py").write_text(text)
        return folder

    def test_not_installed(self):
        self.assertEqual(json.loads(self.run_script("read").stdout), {"installed": False})

    def test_reads_defaults_and_available_repos(self):
        self.install_agent()
        info = json.loads(self.run_script("read").stdout)
        self.assertTrue(info["supported"])
        self.assertEqual(info["defaults"], ["one", "two"])
        self.assertIsNone(info["chosen"])
        self.assertEqual(info["available"], ["one", "three", "two"])

    def test_old_agent_is_marked_unsupported(self):
        self.install_agent('OWNER = "someone"\nREPOS = ("one",)\n')
        self.assertFalse(json.loads(self.run_script("read").stdout)["supported"])

    def test_write_saves_and_refuses_bad_names(self):
        folder = self.install_agent()
        self.run_script("write", json.dumps(["three", "one", "three"]))
        self.assertEqual(json.loads((folder / "repos.json").read_text())["repos"], ["three", "one"])
        self.assertEqual(json.loads(self.run_script("read").stdout)["chosen"], ["three", "one"])
        bad = self.run_script("write", json.dumps(["../x"]), check=False)
        self.assertNotEqual(bad.returncode, 0)
        never = self.run_script("write", json.dumps(["WORK"]), check=False)
        self.assertNotEqual(never.returncode, 0)


if __name__ == "__main__":
    unittest.main()
