"""Watchdog: is any agent idle while it has work and usage left? Prints one JSON line.

Runs where the agents live, every 10 minutes. It only reads: each agent's health.json
(written after every cycle: progress, and if none, the reason), its lock (is the program
running) and pause file. The app passes the latest usage readout on stdin.

Output, per worker ("story-team", "claude"):
  {"stuck": bool, "reason": plain words or null, "detail": text or null, "since": unix or null,
   "recover": "start" or null}
Transitions are kept in ~/.local/state/agent-control/watchdog.log.
"""
import fcntl
import json
import sys
import time
from pathlib import Path

HOME = Path.home()
FOLDERS = {"story-team": HOME / ".local/state/dreamline-agent", "claude": HOME / ".local/state/claude-agent"}
AGENTS = {"story-team": ("codex", "antigravity"), "claude": ("claude",)}
STATE = HOME / ".local/state/agent-control"
# A cycle runs at least every hour (story team) or two hours (Claude); allow for a long story.
HUNG_AFTER = {"story-team": 3 * 3600, "claude": 4 * 3600}
NO_PROGRESS_AFTER = {"story-team": 3 * 3600, "claude": 30 * 60}
OUT_OF_USAGE = 5


def read_json(path, default=None):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return default


def running(folder):
    try:
        with (folder / "runner.lock").open("r") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(handle, fcntl.LOCK_UN)
            return False
    except BlockingIOError:
        return True
    except OSError:
        return False


def week_left(usage, agents):
    """The most weekly usage any of the worker's agents has left, or None if unknown."""
    values = [line["left_percent"] for agent in agents for line in usage.get(agent, [])
              if str(line.get("label", "")).lower().endswith("week")
              and not str(line.get("label", "")).lower().startswith("claude/gpt")]
    return max(values) if values else None


def hours(seconds):
    return f"{seconds / 3600:.1f} hours" if seconds >= 3600 else f"{int(seconds // 60)} minutes"


def check(worker, usage, now):
    folder = FOLDERS[worker]
    ok = {"stuck": False, "reason": None, "detail": None, "since": None, "recover": None}
    if not folder.is_dir() or (folder / "paused").exists():
        return ok
    if not running(folder):
        return dict(ok, stuck=True, reason="the agent's program isn't running", recover="start")
    left = week_left(usage, AGENTS[worker])
    if left is not None and left < OUT_OF_USAGE:
        return dict(ok, reason="out of usage until the weekly reset")
    health = read_json(folder / "health.json", {}) or {}
    at = health.get("at") or 0
    if now - at > HUNG_AFTER[worker]:
        seen = f"{hours(now - at)} ago" if at else "never"
        return dict(ok, stuck=True, reason=f"no finished check since {seen}; it may be hung",
                    detail="The program is running but hasn't completed a cycle.")
    parked = health.get("parked") or {}
    if parked:
        items = "; ".join(f"{key} ({why})" for key, why in list(parked.items())[:5])
        return dict(ok, stuck=True, reason="labelled issues it won't retry on its own", detail=items[:600],
                    since=health.get("since"))
    # Before the first recorded progress, count from when the reason first appeared, so a
    # freshly installed agent gets the same grace period as one that has been working.
    last = health.get("last_progress_at") or health.get("since") or at
    if health.get("reason") and now - last > NO_PROGRESS_AFTER[worker]:
        return dict(ok, stuck=True, reason=health["reason"], detail=health.get("detail"),
                    since=health.get("since"))
    return ok


def remember(result, now):
    """Log only when a worker's reason changes, so the history lists every distinct stall."""
    STATE.mkdir(parents=True, exist_ok=True)
    seen_path = STATE / "watchdog-last.json"
    seen = read_json(seen_path, {}) or {}
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
    with (STATE / "watchdog.log").open("a") as log:
        for worker, info in result.items():
            key = info["reason"] if info["stuck"] else None
            if seen.get(worker) != key:
                log.write(f"{stamp} {worker}: " + (f"stuck: {key}" + (f" ({info['detail']})" if info.get("detail") else "")
                                                   if key else "working normally") + "\n")
                seen[worker] = key
    seen_path.write_text(json.dumps(seen))


def main():
    try:
        usage = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        usage = {}
    usage = usage if isinstance(usage, dict) else {}
    now = time.time()
    result = {worker: check(worker, usage, now) for worker in FOLDERS}
    try:
        remember(result, now)
    except OSError:
        pass
    print(json.dumps(result))


if __name__ == "__main__":
    main()
