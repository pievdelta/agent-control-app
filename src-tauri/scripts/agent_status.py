"""Reads the agents' own status files and prints one JSON line.

It runs where the agents live (inside Ubuntu on Windows, or directly on macOS and
Linux). It only reads files; it never starts, stops or changes an agent.
"""
import fcntl
import json
import time
from pathlib import Path

HOME = Path.home()
DREAMLINE = HOME / ".local/state/dreamline-agent"
CLAUDE = HOME / ".local/state/claude-agent"
STATES = {"idle", "working", "paused", "blocked", "offline"}


def read_json(path, limit=1_000_000):
    try:
        if path.stat().st_size > limit:
            return None
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def lock_held(path):
    """True when the agent's own run loop holds its lock, so it is running."""
    try:
        with path.open("r") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(handle, fcntl.LOCK_UN)
            return False
    except FileNotFoundError:
        return False
    except BlockingIOError:
        return True
    except OSError:
        return False


def heartbeat(path, max_age):
    info = read_json(path, 4096)
    if not isinstance(info, dict):
        return None
    try:
        age = time.time() - float(info["reported_at"])
    except (KeyError, TypeError, ValueError):
        return "unknown"
    if age > max_age:
        return "offline"
    state = info.get("state")
    return state if state in STATES else "unknown"


def story_title(story_id):
    """Swaps a story's id for its title from the installed story list, when known."""
    if not story_id:
        return None
    backlog = read_json(DREAMLINE / "story-backlog.json")
    if isinstance(backlog, list):
        for item in backlog:
            if isinstance(item, dict) and item.get("id") == story_id and isinstance(item.get("title"), str):
                return item["title"]
    return story_id


def boost_until(folder):
    info = read_json(folder / "boost.json", 4096)
    try:
        until = float(info["until"])
    except (TypeError, KeyError, ValueError):
        return None
    return until if until > time.time() else None


def worker(worker_id, folder):
    if not folder.is_dir():
        return {"id": worker_id, "installed": False, "running": False, "paused": False, "boost_until": None}
    state = read_json(folder / "state.json") or {}
    paused = (folder / "paused").exists() or bool(state.get("remote_pause_at"))
    return {"id": worker_id, "installed": True, "running": lock_held(folder / "runner.lock"),
            "paused": paused, "boost_until": boost_until(folder)}


def main():
    now = time.time()
    agents = []
    if DREAMLINE.is_dir():
        state = read_json(DREAMLINE / "state.json") or {}
        running = lock_held(DREAMLINE / "runner.lock")
        paused = (DREAMLINE / "paused").exists() or bool(state.get("remote_pause_at"))
        story = state.get("working_story") if isinstance(state.get("working_story"), str) else None
        story = story_title(story)
        engine = state.get("active_engine", "codex")
        for agent in ("codex", "antigravity"):
            if paused:
                value = "paused"
            elif not running:
                value = "offline"
            elif story and engine == agent:
                value = "working"
            else:
                value = "idle"
            if agent == "antigravity" and value == "idle":
                # Antigravity runs inside the same program as Codex, so while that program
                # runs it's available. Its own note only adds news when it's busy or stuck.
                note = heartbeat(DREAMLINE / "antigravity-review-state.json", 1800)
                if note in {"working", "blocked"}:
                    value = note
            agents.append({"id": agent, "state": value,
                           "story": story if value == "working" else None})
    else:
        agents += [{"id": "codex", "state": "not-installed", "story": None},
                   {"id": "antigravity", "state": "not-installed", "story": None}]
    if CLAUDE.is_dir():
        if (CLAUDE / "paused").exists():
            value = "paused"
        elif not lock_held(CLAUDE / "runner.lock"):
            value = "offline"
        else:
            value = heartbeat(CLAUDE / "heartbeat.json", 900) or "idle"
        agents.append({"id": "claude", "state": value, "story": None})
    else:
        agents.append({"id": "claude", "state": "not-installed", "story": None})
    workers = [worker("story-team", DREAMLINE), worker("claude", CLAUDE)]
    print(json.dumps({"checked_at": now, "agents": agents, "workers": workers}))


if __name__ == "__main__":
    main()
