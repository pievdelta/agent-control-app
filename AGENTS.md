# Instructions for AI coding agents

This repository is **public**. Read this before writing anything.

## Hard rules

1. **Never use a self-hosted runner.** Every workflow job must run on GitHub's own
   machines (`ubuntu-latest`, `windows-latest`, `macos-latest`). Never write
   `self-hosted`, a custom runner label, or a runner group. The owner's PC runner
   only serves private repositories. If code from a public pull request reached it,
   a stranger's code would run on that PC. `tools/check-runners.py` fails the build
   if this rule is broken. Do not weaken, skip or delete that check.
2. **No secrets or personal details in the repo.** No keys, tokens, passwords,
   email addresses, machine names, home paths, customer data, or names of the
   owner's private repositories. Each computer keeps its own settings outside the
   repo; keys live in GitHub secrets or the front desk's secret store.
3. **Use `pull_request`, never `pull_request_target`,** for workflows that run on
   pull requests, and never give pull-request workflows write tokens or secrets.
4. **Don't rewrite the agents.** The app wraps the owner's existing agent programs
   and calls their commands. It does not reimplement them.

## Who reviews what

The owner is the product owner. Ask for his review only when there is something he
can see or try (a screen, a button, a chat action), with screenshots or a build and
one line saying what to try. Purely technical changes merge once checks pass,
without asking him.

## Building

Open the repo in GitHub Codespaces (or the dev container locally). See README.md.
