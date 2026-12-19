# Agent Control App

One app to run and control a team of AI coding agents (Codex, Antigravity and
Claude) on Windows, macOS or Linux, and to steer them from any AI chat.

Status: early build. The plan lives with the owner; this README covers how to build.

## Try it in the browser (no installs)

1. On this repo's GitHub page, press **Code**, then the **Codespaces** tab, then
   **Create codespace on main**.
2. Wait for setup to finish (a few minutes the first time).
3. In the codespace's terminal, run `npm run dev:demo`.
4. Open the **Ports** tab, find port **6080**, and press the globe icon. Enter the
   password `vscode`. The app window shows up on that desktop, using made-up demo
   agents.

## Install it

Download the installer for your computer from the newest release on this repo's
**Releases** page and run it once. After that the app checks for new versions every
few hours: on Windows it installs them itself with one click, and on macOS and Linux
it says a new version is out. The installers aren't signed yet, so Windows and macOS
show a warning the first time.

A new release is published automatically when the version number in
`src-tauri/tauri.conf.json` changes on main.

## Safety

This repository is public. Builds run only on GitHub's own machines, never on a
personal computer, and `tools/check-runners.py` enforces that. See AGENTS.md.

## License

PolyForm Noncommercial 1.0.0. See LICENSE.
