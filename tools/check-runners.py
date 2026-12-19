#!/usr/bin/env python3
"""Fails if any workflow could run on a self-hosted runner.

This repository is public. A self-hosted runner attached to it would run code from
strangers' pull requests on the owner's own computer, so every job must name one of
GitHub's own machines.
"""
import pathlib
import re
import sys

ALLOWED = re.compile(r"^(ubuntu|windows|macos)-(latest|\d[\w.-]*)$")
root = pathlib.Path(__file__).resolve().parent.parent / ".github" / "workflows"
problems = []
for path in sorted(list(root.glob("*.yml")) + list(root.glob("*.yaml"))):
    text = path.read_text(encoding="utf-8")
    if re.search(r"self-hosted", text, re.I):
        problems.append(f"{path.name}: mentions self-hosted")
    if "pull_request_target" in text:
        problems.append(f"{path.name}: uses pull_request_target")
    for number, line in enumerate(text.splitlines(), 1):
        match = re.match(r"\s*runs-on:\s*(.*)$", line)
        if not match:
            continue
        value = match.group(1).split("#")[0].strip().strip("'\"")
        if value.startswith("${{") and "matrix.os" in value:
            continue  # matrix values are checked below
        if not ALLOWED.match(value):
            problems.append(f"{path.name}:{number}: runs-on '{value}' is not a GitHub machine")
    for value in re.findall(r"^\s*os:\s*\[([^\]]*)\]", text, re.M):
        for item in (part.strip().strip("'\"") for part in value.split(",")):
            if item and not ALLOWED.match(item):
                problems.append(f"{path.name}: matrix os '{item}' is not a GitHub machine")
if problems:
    print("Runner check failed:\n" + "\n".join(f"- {p}" for p in problems))
    sys.exit(1)
print("Runner check passed: every job runs on GitHub's own machines.")
