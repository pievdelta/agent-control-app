import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Desk, JobView } from "./desk";
import { ACTIONS, MAX_NOTE_LENGTH, TARGETS, ago, type JobRequest } from "./logic";

type DeskStub = DurableObjectStub<Desk>;

const INSTRUCTIONS = `This server controls the owner's development agents through the Agent Control app on their computer.
Agents: "story-team" (Codex and Antigravity, who build and review stories together) and "claude" (the Claude agent).
Every change goes on a to-do list that the computer picks up within about 10 seconds while it's on.
Read get_agent_status first. Use the shared notes to keep context that other chats (Claude, ChatGPT, Gemini) and the coding agents should see: the computer copies them to the agents within about a minute, and every agent reads them before its next story.
Only the actions listed in each tool exist. There is no way to run other commands.`;

function text(value: unknown) {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text" as const, text: body }] };
}

function jobLine(job: JobView, now: number): string {
  const when = ago(job.created_at, now);
  const states: Record<JobView["state"], string> = {
    queued: "waiting for the computer",
    sent: "the computer is working on it",
    done: "done",
    failed: "failed",
    expired: "dropped",
  };
  const note = job.message ? ` (${job.message})` : "";
  return `${job.description}: ${states[job.state]}${note}, asked ${when}`;
}

async function runAndWait(desk: DeskStub, req: JobRequest, by: string, waitMs: number) {
  const queued = await desk.queueJob(req, by);
  if ("error" in queued) return text(queued.error);
  const job = await desk.waitForJob(queued.id, waitMs);
  if (!job) return text(`${queued.description}: queued.`);
  if (job.state === "queued") {
    const status = await desk.status();
    const away = status.away && status.last_seen
      ? ` The computer last checked in ${ago(status.last_seen, Date.now())}, so it may be off or offline. The job stays on the list for 30 minutes.`
      : "";
    return text(`${job.description}: on the list, waiting for the computer.${away}`);
  }
  if (job.state === "sent") return text(`${job.description}: the computer has started it. Check get_recent_actions in a minute.`);
  return text({ result: jobLine(job, Date.now()), data: job.data ? JSON.parse(job.data) : undefined });
}

export function buildServer(desk: DeskStub, by: string): McpServer {
  const server = new McpServer(
    { name: "agent-control", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "get_agent_status",
    {
      title: "Agent status",
      description:
        "What each agent is doing right now, how much of its plan is left (usage: percent left per window and when it " +
        "resets, read every 10 minutes), the watchdog's verdict per agent group (stuck: idle with work and usage left, and the " +
        "reason in plain words), whether the computer is online, and anything still waiting on the to-do list.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const status = await desk.status();
      const now = Date.now();
      if (!status.connected) return text("No computer is connected yet. In the Agent Control app, use Connect to chat control.");
      return text({
        computer: {
          name: status.name,
          platform: status.platform,
          app_version: status.app_version,
          online: !status.away,
          last_check_in: status.last_seen ? ago(status.last_seen, now) : "never",
        },
        status_read: status.snapshot_at ? ago(status.snapshot_at, now) : "not yet",
        agents: status.snapshot ? JSON.parse(status.snapshot) : null,
        waiting: status.waiting.map((job) => jobLine(job, now)),
      });
    },
  );

  server.registerTool(
    "control_agents",
    {
      title: "Control agents",
      description:
        "Pause, resume, speed up or slow down the agents, or start and stop them. " +
        "boost-on makes the agents work faster for 4 hours; boost-off returns them to the normal pace. " +
        "start and stop work on one group at a time and only on Windows for now.",
      inputSchema: z.object({
        target: z.enum(TARGETS).describe("story-team, claude, or all"),
        action: z.enum(ACTIONS),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ target, action }) => runAndWait(desk, { kind: "action", target, action }, by, 20_000),
  );

  server.registerTool(
    "update_agents",
    {
      title: "Update agents",
      description:
        "Install the newest version of an agent from its repo. The app pauses the agent, waits for its current story " +
        "to finish (up to 45 minutes), installs, then resumes it. Windows only for now. Check progress with get_recent_actions.",
      inputSchema: z.object({ target: z.enum(TARGETS) }),
    },
    async ({ target }) => runAndWait(desk, { kind: "update", target }, by, 5_000),
  );

  server.registerTool(
    "get_recent_actions",
    {
      title: "Recent actions",
      description: "The last 20 things asked of the computer, and how each one went.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const now = Date.now();
      const jobs = await desk.recentJobs(20);
      return text(jobs.length ? jobs.map((job) => jobLine(job, now)).join("\n") : "Nothing has been asked yet.");
    },
  );

  server.registerTool(
    "get_claude_projects",
    {
      title: "Claude agent projects",
      description: "Which GitHub repos the Claude agent works on, and which repos it could work on.",
      annotations: { readOnlyHint: true },
    },
    async () => runAndWait(desk, { kind: "read-projects" }, by, 20_000),
  );

  server.registerTool(
    "set_claude_projects",
    {
      title: "Set Claude agent projects",
      description:
        "Choose which of the owner's GitHub repos the Claude agent works on. Give repo names only, without the owner. " +
        "Read get_claude_projects first. This replaces the whole list.",
      inputSchema: z.object({ repos: z.array(z.string()).min(1).max(30) }),
    },
    async ({ repos }) => runAndWait(desk, { kind: "set-projects", repos }, by, 20_000),
  );

  server.registerTool(
    "read_shared_notes",
    {
      title: "Read shared notes",
      description:
        "Notes kept for every chat that controls these agents: decisions, priorities and context. Read these at the start of a conversation.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const notes = await desk.listNotes();
      if (!notes.length) return text("There are no shared notes yet.");
      const now = Date.now();
      return text(notes.map((n) => `#${n.id} (${ago(n.created_at, now)}, from ${n.added_by ?? "unknown"}): ${n.text}`).join("\n"));
    },
  );

  server.registerTool(
    "add_shared_note",
    {
      title: "Add a shared note",
      description:
        "Save a note that every chat controlling these agents, and every coding agent (Codex, Antigravity, Claude), reads. " +
        "The agents see it before their next story. Only save what the owner said or decided. Up to 2000 characters per note.",
      inputSchema: z.object({ text: z.string().min(1).max(MAX_NOTE_LENGTH) }),
    },
    async ({ text: note }) => {
      const added = await desk.addNote(note, by);
      return text("error" in added ? added.error : `Saved as note #${added.id}.`);
    },
  );

  server.registerTool(
    "remove_shared_note",
    {
      title: "Remove a shared note",
      description: "Delete one shared note by its number.",
      inputSchema: z.object({ id: z.number().int().positive() }),
      annotations: { destructiveHint: true },
    },
    async ({ id }) => text((await desk.removeNote(id)) ? `Removed note #${id}.` : `There's no note #${id}.`),
  );

  return server;
}
