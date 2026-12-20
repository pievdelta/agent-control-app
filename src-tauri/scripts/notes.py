"""Saves the shared notes where the agents read them. Runs where the agents live.

Reads a JSON list of notes on stdin ({"id", "text", "created_at", "added_by"}) and writes
~/.local/state/agent-control/shared-notes.md, which every agent adds to its instructions
before a story. Prints one JSON line: {"saved": <number of notes>}.
"""
import json
import os
import sys
import time
from pathlib import Path

FOLDER = Path.home() / ".local/state/agent-control"
NOTES = FOLDER / "shared-notes.md"
MAX_NOTES = 200
MAX_TEXT = 2000


def clean(value, limit):
    text = value if isinstance(value, str) else ""
    # One note per line block; keep the agents' prompt plain text.
    return " ".join(text.replace("\r", " ").split())[:limit]


def render(notes):
    lines = ["# Shared notes from the owner's chats", "",
             "Written by chats the owner signed in to Agent Control (Claude, ChatGPT, Gemini).", ""]
    for note in notes[:MAX_NOTES]:
        if not isinstance(note, dict) or not isinstance(note.get("id"), int):
            continue
        text = clean(note.get("text"), MAX_TEXT)
        if not text:
            continue
        when = note.get("created_at")
        day = time.strftime("%Y-%m-%d", time.gmtime(when / 1000)) if isinstance(when, (int, float)) else "unknown date"
        by = clean(note.get("added_by"), 120) or "unknown"
        lines.append(f"- #{note['id']} ({day}, from {by}): {text}")
    if len(lines) == 4:
        lines.append("(no notes)")
    return "\n".join(lines) + "\n"


def main():
    notes = json.loads(sys.stdin.read() or "[]")
    if not isinstance(notes, list):
        raise SystemExit("expected a list of notes")
    FOLDER.mkdir(parents=True, exist_ok=True)
    temp = NOTES.with_suffix(".tmp")
    temp.write_text(render(notes))
    os.replace(temp, NOTES)
    print(json.dumps({"saved": len(notes)}))


if __name__ == "__main__":
    main()
