// Plain rules shared by the front desk. No Cloudflare APIs here, so tests can run in Node.

export const WORKERS = ["story-team", "claude"] as const;
export type Worker = (typeof WORKERS)[number];
export const TARGETS = ["story-team", "claude", "all"] as const;
export type Target = (typeof TARGETS)[number];

// The same fixed list the desktop app accepts. Nothing else can ever be queued.
export const ACTIONS = ["pause", "resume", "boost-on", "boost-off", "start", "stop"] as const;
export type Action = (typeof ACTIONS)[number];

export const JOB_KINDS = ["action", "update", "read-projects", "set-projects"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface JobRequest {
  kind: JobKind;
  target?: Target;
  action?: Action;
  repos?: string[];
}

export const NEVER_REPOS = ["work", "autogpt"];
export const MAX_REPOS = 30;
export const MAX_NOTE_LENGTH = 2000;
export const MAX_NOTES = 200;

// How long a job may wait for the computer to pick it up, and to finish.
export const PICKUP_LIMIT_MS = 30 * 60 * 1000;
export const RUN_LIMIT_MS = 10 * 60 * 1000;
export const UPDATE_RUN_LIMIT_MS = 90 * 60 * 1000;
// The computer counts as away when it hasn't checked in for this long.
export const AWAY_AFTER_MS = 3 * 60 * 1000;

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** Checks a job request against the fixed list. Returns an error sentence, or null when it is fine. */
export function checkJob(job: JobRequest): string | null {
  if (!JOB_KINDS.includes(job.kind)) return "That kind of job isn't on the list.";
  if (job.kind === "action") {
    if (!job.target || !TARGETS.includes(job.target)) return "Pick story-team, claude or all.";
    if (!job.action || !ACTIONS.includes(job.action)) return "That action isn't on the list.";
    if (job.target === "all" && (job.action === "start" || job.action === "stop"))
      return "Start and stop work on one agent group at a time.";
  }
  if (job.kind === "update") {
    if (!job.target || !TARGETS.includes(job.target)) return "Pick story-team, claude or all.";
  }
  if (job.kind === "set-projects") {
    const repos = job.repos ?? [];
    if (repos.length === 0) return "Give at least one repo.";
    if (repos.length > MAX_REPOS) return `At most ${MAX_REPOS} repos.`;
    for (const repo of repos) {
      if (!REPO_NAME.test(repo)) return `"${repo}" isn't a repo name. Use the name only, without the owner.`;
      if (NEVER_REPOS.includes(repo.toLowerCase())) return `${repo} is never worked on by the agents.`;
    }
  }
  return null;
}

/** A plain description of a job, for chats and the history list. */
export function describeJob(job: JobRequest): string {
  const who = job.target === "all" ? "all agents" : job.target === "claude" ? "the Claude agent" : "the story team";
  switch (job.kind) {
    case "action":
      return {
        pause: `Pause ${who}`,
        resume: `Resume ${who}`,
        "boost-on": `Make ${who} work faster for 4 hours`,
        "boost-off": `Return ${who} to the normal pace`,
        start: `Start ${who}`,
        stop: `Stop ${who}`,
      }[job.action as Action];
    case "update":
      return `Install the newest version of ${who}`;
    case "read-projects":
      return "Read the Claude agent's project list";
    case "set-projects":
      return `Set the Claude agent's projects to ${(job.repos ?? []).join(", ")}`;
  }
}

// Letters and digits that are hard to mix up when typed from a screen.
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";

export function makeUserCode(random: Uint8Array): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[random[i] % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Turns whatever the person typed into the stored form, or null when it can't be a code. */
export function normalizeUserCode(input: string): string | null {
  const plain = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (plain.length !== 8) return null;
  for (const ch of plain) if (!CODE_ALPHABET.includes(ch)) return null;
  return `${plain.slice(0, 4)}-${plain.slice(4)}`;
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function sameLogin(a: string | undefined, b: string | undefined): boolean {
  return !!a?.trim() && !!b?.trim() && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Minutes or seconds ago, in words. */
export function ago(thenMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - thenMs) / 1000));
  if (s < 90) return `${s} seconds ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hours ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}
