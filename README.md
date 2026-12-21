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
few hours: on Windows it installs them by itself (never while a chat request is running), and on macOS and Linux
it says a new version is out. The installers aren't signed yet, so Windows and macOS
show a warning the first time.

A new release is published automatically when the version number in
`src-tauri/tauri.conf.json` changes on main.

## Usage

Each agent card shows how much of its plan is left. When a weekly limit resets within 15 hours
and there is still usage left, the app keeps that agent working constantly until the reset, so the
usage isn't wasted. Codex and Antigravity get this one at a time: the other keeps its hourly pace.
It never turns a boost off or shortens one.

## Watchdog

Every 10 minutes the app checks each agent group for one thing: is it idle while it has work
queued and usage left? If so, the card says "Stuck" with the reason in plain words (the agents
write a `health.json` after every cycle), chats see it in `get_agent_status`, and every change is
kept in `~/.local/state/agent-control/watchdog.log`. An agent program that should be running but
isn't is started again on its own.

## Chat control

Claude, ChatGPT and other AI chats can control the agents through the **front desk**, a small
service in `front-desk/` that runs on Cloudflare's free plan. A chat leaves a request there, and the
app on your computer picks it up within about 10 seconds. The app only calls out, so nothing on the
computer is opened to the internet.

- Every chat, and every computer, has to sign in with the owner's GitHub account. No GitHub
  permissions are asked for; the sign-in only proves who you are.
- Chats can only pick from a fixed list: read status, pause, resume, work faster, start, stop,
  update, choose the Claude agent's projects, and read or write shared notes. There is no way to
  run other commands.
- Shared notes let every chat see the same decisions and context.

To set it up, add these secrets to this repository (Settings, then Secrets and variables, then
Actions): `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `FRONT_DESK_GITHUB_CLIENT_ID` and
`FRONT_DESK_GITHUB_CLIENT_SECRET` (from a GitHub OAuth App whose callback URL is the front desk's
address followed by `/callback`). The **Deploy front desk** workflow then puts it on Cloudflare.
In the app, open **Chat control**, paste the front desk's address, press **Connect**, and add
`<address>/mcp` as a custom connector in your chat app.

![Chat control tab](docs/screenshots/chat-control.png)

## Safety

This repository is public. Builds run only on GitHub's own machines, never on a
personal computer, and `tools/check-runners.py` enforces that. See AGENTS.md.

## License

PolyForm Noncommercial 1.0.0. See LICENSE.
