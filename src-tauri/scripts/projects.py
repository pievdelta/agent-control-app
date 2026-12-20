"""Reads or saves which repositories the agents work on. Runs where the agents live.

  read          prints one JSON line
  write NAMES   saves the Claude agent's repository list (a JSON list of names)

It only touches the Claude agent's own repos.json and reads the owner's repository
names with the GitHub CLI the agents already use.
"""
import json
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path

HOME = Path.home()
CLAUDE = HOME / ".local/state/claude-agent"
CHOICES = CLAUDE / "repos.json"
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
NEVER = {"WORK", "AutoGPT"}


def installed_agent():
    try:
        return runpy.run_path(str(CLAUDE / "agent.py"), run_name="agent_control_read")
    except Exception:
        return None


def owner_repos(owner):
    try:
        out = subprocess.run(["gh", "repo", "list", owner, "--limit", "200", "--no-archived",
                              "--json", "name"], capture_output=True, text=True, timeout=60, check=True).stdout
        return sorted(r["name"] for r in json.loads(out) if NAME.match(r.get("name", "")) and r["name"] not in NEVER)
    except Exception:
        return []


def read():
    agent = installed_agent()
    if agent is None:
        print(json.dumps({"installed": False}))
        return
    defaults = [r for r in agent.get("REPOS", ()) if isinstance(r, str)]
    supported = "active_repos" in agent
    chosen = None
    try:
        data = json.loads(CHOICES.read_text())
        if isinstance(data, dict) and data.get("schema") == 1 and isinstance(data.get("repos"), list):
            chosen = [r for r in data["repos"] if isinstance(r, str) and NAME.match(r) and r not in NEVER]
    except (OSError, ValueError):
        pass
    owner = agent.get("OWNER", "")
    available = owner_repos(owner) if isinstance(owner, str) and NAME.match(owner or "x") else []
    print(json.dumps({"installed": True, "supported": supported, "owner": owner,
                      "defaults": defaults, "chosen": chosen, "available": available}))


def write(raw):
    names = json.loads(raw)
    if not isinstance(names, list) or len(names) > 30:
        raise SystemExit("choose at most 30 repositories")
    clean = []
    for name in names:
        if not isinstance(name, str) or not NAME.match(name) or name in NEVER:
            raise SystemExit(f"not allowed: {name!r}")
        if name not in clean:
            clean.append(name)
    CLAUDE.mkdir(parents=True, exist_ok=True)
    temp = CHOICES.with_suffix(".tmp")
    temp.write_text(json.dumps({"schema": 1, "repos": clean}, indent=1))
    os.replace(temp, CHOICES)
    print(json.dumps({"saved": clean}))


if __name__ == "__main__":
    if sys.argv[1:2] == ["read"]:
        read()
    elif sys.argv[1:2] == ["write"] and len(sys.argv) == 3:
        write(sys.argv[2])
    else:
        raise SystemExit("usage: projects.py read | write NAMES")
