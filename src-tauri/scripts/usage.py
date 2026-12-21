"""Reads how much of each agent's plan is left and prints one JSON line.

Runs where the agents live. It only asks each tool for its own usage readout, which uses
no model time:
  Codex        `codex app-server`, request account/rateLimits/read
  Antigravity  `agy -p /usage`
  Claude       `claude -p /usage`
Output: {"codex": [line, ...], "antigravity": [...], "claude": [...]} where a line is
{"label", "left_percent", "resets_at" (unix seconds or null), "resets_text" (or null)}.
An agent whose readout fails is left out.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HOME = Path.home()
PATH = os.pathsep.join([str(HOME / ".local/opt/node24/bin"), str(HOME / ".local/bin"),
                        os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin")])
ENV = dict(os.environ, PATH=PATH, NO_COLOR="1")


def tool(name):
    return shutil.which(name, path=PATH)


def line(label, left, resets_at=None, resets_text=None):
    left = max(0, min(100, round(float(left))))
    return {"label": label, "left_percent": left, "resets_at": resets_at, "resets_text": resets_text}


def window_label(minutes, fallback):
    if minutes == 300:
        return "5-hour"
    if minutes == 10080:
        return "Week"
    return fallback


def codex():
    binary = tool("codex")
    if not binary:
        return None
    requests = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize",
         "params": {"clientInfo": {"name": "agent-control", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read"},
    ]
    with tempfile.TemporaryDirectory() as folder:
        proc = subprocess.Popen([binary, "app-server"], cwd=folder, env=ENV, text=True,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            for request in requests:
                proc.stdin.write(json.dumps(request) + "\n")
            proc.stdin.flush()
            answer = None
            for text in proc.stdout:
                try:
                    message = json.loads(text)
                except ValueError:
                    continue
                if message.get("id") == 2:
                    answer = message.get("result")
                    break
        finally:
            proc.kill()
            proc.wait(timeout=10)
    limits = (answer or {}).get("rateLimits") or {}
    out = []
    for key, fallback in (("secondary", "Week"), ("primary", "5-hour")):
        window = limits.get(key)
        if isinstance(window, dict) and isinstance(window.get("usedPercent"), (int, float)):
            out.append(line(window_label(window.get("windowDurationMins"), fallback),
                            100 - window["usedPercent"], window.get("resetsAt")))
    return out or None


def antigravity():
    binary = tool("agy")
    if not binary:
        return None
    with tempfile.TemporaryDirectory() as folder:
        text = subprocess.run([binary, "-p", "/usage"], cwd=folder, env=ENV, capture_output=True,
                              text=True, timeout=60).stdout
    out = []
    for row in text.splitlines():
        parts = [p.strip() for p in row.split("\t")]
        if len(parts) < 3 or not parts[2].endswith("%"):
            continue
        group, window, left = parts[0], parts[1], parts[2].rstrip("%")
        group = "Gemini" if group.lower().startswith("gemini") else "Claude/GPT"
        window = "week" if "week" in window.lower() else "5-hour" if "five" in window.lower() else window
        resets = None
        if len(parts) > 3 and parts[3]:
            try:
                resets = datetime.fromisoformat(parts[3].replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
        try:
            out.append(line(f"{group} {window}", left, resets))
        except ValueError:
            continue
    return out or None


def claude_reset(text):
    """'Dec 23, 12pm (America/New_York)' -> unix seconds, or None."""
    match = re.match(r"^(\w{3} \d{1,2}), (\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([\w/+-]+)\)$", text or "")
    if not match:
        return None
    try:
        from zoneinfo import ZoneInfo
        zone = ZoneInfo(match[5])
    except Exception:
        return None
    now = datetime.now(timezone.utc)
    hour = int(match[2]) % 12 + (12 if match[4] == "pm" else 0)
    for year in (now.year, now.year + 1):
        try:
            when = datetime.strptime(f"{match[1]} {year}", "%b %d %Y").replace(
                hour=hour, minute=int(match[3] or 0), tzinfo=zone)
        except ValueError:
            return None
        if when.timestamp() > now.timestamp() - 86400:
            return when.timestamp()
    return None


CLAUDE_ROW = re.compile(r"^(Current session|Current week[^:]*):\s*(\d+)% used(?:\s*.\s*resets (.+))?$")


def claude():
    binary = tool("claude")
    if not binary:
        return None
    with tempfile.TemporaryDirectory() as folder:
        text = subprocess.run([binary, "-p", "/usage"], cwd=folder, env=ENV, capture_output=True,
                              text=True, timeout=60).stdout
    out = []
    for row in text.splitlines():
        match = CLAUDE_ROW.match(row.strip())
        if not match:
            continue
        label = "5-hour" if match[1] == "Current session" else "Week"
        text = (match[3] or "").strip() or None
        out.append(line(label, 100 - int(match[2]), claude_reset(text), text))
    out.sort(key=lambda item: item["label"] != "Week")
    return out or None


def main():
    result = {}
    for name, read in (("codex", codex), ("antigravity", antigravity), ("claude", claude)):
        try:
            lines = read()
        except Exception:  # one tool failing never hides the others
            lines = None
        if lines:
            result[name] = lines
    print(json.dumps(result))


if __name__ == "__main__":
    main()
