import { DurableObject } from "cloudflare:workers";
import {
  AWAY_AFTER_MS,
  MAX_NOTES,
  MAX_NOTE_LENGTH,
  PICKUP_LIMIT_MS,
  RUN_LIMIT_MS,
  UPDATE_RUN_LIMIT_MS,
  checkJob,
  describeJob,
  makeUserCode,
  normalizeUserCode,
  sha256Hex,
  toBase64Url,
  type JobRequest,
} from "./logic";

export interface JobView {
  id: string;
  description: string;
  kind: string;
  state: "queued" | "sent" | "done" | "failed" | "expired";
  created_at: number;
  done_at: number | null;
  message: string | null;
  /** The result data as JSON text, or null. */
  data: string | null;
}

export interface SyncBody {
  name?: string;
  platform?: string;
  app_version?: string;
  snapshot?: unknown;
  results?: { id: string; ok: boolean; message?: string; data?: unknown }[];
  /** The notes_version the computer already has; the notes are sent again only when it differs. */
  notes_version?: string;
}

export interface SharedNote {
  id: number;
  text: string;
  created_at: number;
  added_by: string | null;
}

const PAIR_LIMIT_MS = 15 * 60 * 1000;
const FAST_POLL_MS = 3 * 60 * 1000;

function random(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

/**
 * The one place that holds the to-do list for the computer, the computer's last report,
 * pairing codes and shared notes. There is exactly one of these, named "desk".
 */
export class Desk extends DurableObject {
  private sql: SqlStorage;
  private waiters = new Map<string, Set<() => void>>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT, action TEXT, repos TEXT,
        description TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
        sent_at INTEGER, done_at INTEGER, message TEXT, data TEXT, requested_by TEXT);
      CREATE TABLE IF NOT EXISTS computer (
        id INTEGER PRIMARY KEY CHECK (id = 1), token_hash TEXT NOT NULL, name TEXT,
        platform TEXT, app_version TEXT, paired_at INTEGER NOT NULL, last_seen INTEGER,
        snapshot TEXT, snapshot_at INTEGER);
      CREATE TABLE IF NOT EXISTS pairings (
        device_hash TEXT PRIMARY KEY, user_code TEXT NOT NULL UNIQUE, name TEXT,
        expires_at INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS pair_logins (
        state_hash TEXT PRIMARY KEY, nonce_hash TEXT NOT NULL, user_code TEXT NOT NULL,
        expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at INTEGER NOT NULL,
        added_by TEXT);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS pending (
        key_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `);
  }

  // ---------- jobs ----------

  queueJob(req: JobRequest, by: string): { id: string; description: string } | { error: string } {
    const problem = checkJob(req);
    if (problem) return { error: problem };
    if (!this.computerRow()) return { error: "No computer is connected yet. Connect the Agent Control app first." };
    const id = toBase64Url(random(9));
    const description = describeJob(req);
    this.sql.exec(
      `INSERT INTO jobs (id, kind, target, action, repos, description, state, created_at, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      id, req.kind, req.target ?? null, req.action ?? null,
      req.repos ? JSON.stringify(req.repos) : null, description, Date.now(), by,
    );
    this.touchActivity();
    return { id, description };
  }

  async waitForJob(id: string, ms: number): Promise<JobView | null> {
    const deadline = Date.now() + Math.min(ms, 25_000);
    for (;;) {
      this.expire();
      const job = this.jobView(id);
      if (!job || (job.state !== "queued" && job.state !== "sent")) return job;
      const left = deadline - Date.now();
      if (left <= 0) return job;
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(id) ?? new Set();
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          resolve();
        };
        const timer = setTimeout(done, left);
        set.add(done);
        this.waiters.set(id, set);
      });
    }
  }

  recentJobs(limit = 20): JobView[] {
    this.expire();
    return this.sql
      .exec(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`, Math.min(limit, 50))
      .toArray()
      .map((row) => this.toView(row));
  }

  status(): {
    connected: boolean;
    name: string | null;
    platform: string | null;
    app_version: string | null;
    last_seen: number | null;
    away: boolean;
    /** The last agent report as JSON text, or null. */
    snapshot: string | null;
    snapshot_at: number | null;
    waiting: JobView[];
  } {
    this.expire();
    this.touchActivity();
    const row = this.computerRow();
    const waiting = this.sql
      .exec(`SELECT * FROM jobs WHERE state IN ('queued','sent') ORDER BY created_at`)
      .toArray()
      .map((r) => this.toView(r));
    if (!row) {
      return { connected: false, name: null, platform: null, app_version: null, last_seen: null, away: true, snapshot: null, snapshot_at: null, waiting };
    }
    const lastSeen = (row.last_seen as number | null) ?? null;
    return {
      connected: true,
      name: row.name as string | null,
      platform: row.platform as string | null,
      app_version: row.app_version as string | null,
      last_seen: lastSeen,
      away: !lastSeen || Date.now() - lastSeen > AWAY_AFTER_MS,
      snapshot: (row.snapshot as string | null) ?? null,
      snapshot_at: (row.snapshot_at as number | null) ?? null,
      waiting,
    };
  }

  // ---------- the computer's check-in ----------

  async sync(token: string, body: SyncBody): Promise<{ jobs: { id: string; kind: string; target: string | null; action: string | null; repos: string[] | null }[]; next_poll_seconds: number; notes_version: string; notes?: SharedNote[] } | { error: "unpaired" }> {
    const row = this.computerRow();
    if (!row || !token || (await sha256Hex(token)) !== row.token_hash) return { error: "unpaired" };
    const now = Date.now();
    this.sql.exec(
      `UPDATE computer SET last_seen = ?, name = COALESCE(?, name), platform = COALESCE(?, platform),
       app_version = COALESCE(?, app_version) WHERE id = 1`,
      now, body.name?.slice(0, 80) ?? null, body.platform?.slice(0, 40) ?? null, body.app_version?.slice(0, 40) ?? null,
    );
    if (body.snapshot !== undefined) {
      const text = JSON.stringify(body.snapshot);
      if (text.length < 64_000) this.sql.exec(`UPDATE computer SET snapshot = ?, snapshot_at = ? WHERE id = 1`, text, now);
    }
    for (const result of body.results ?? []) {
      const data = result.data === undefined ? null : JSON.stringify(result.data);
      this.sql.exec(
        `UPDATE jobs SET state = ?, done_at = ?, message = ?, data = ? WHERE id = ? AND state = 'sent'`,
        result.ok ? "done" : "failed", now, (result.message ?? "").slice(0, 2000),
        data && data.length < 64_000 ? data : null, result.id,
      );
      this.wake(result.id);
    }
    this.expire();
    const jobs = this.sql
      .exec(`SELECT * FROM jobs WHERE state = 'queued' ORDER BY created_at LIMIT 5`)
      .toArray();
    for (const job of jobs) this.sql.exec(`UPDATE jobs SET state = 'sent', sent_at = ? WHERE id = ?`, now, job.id);
    const active = Number(this.meta("activity") ?? 0);
    // The computer copies the shared notes to where the agents read them before each story.
    const notesVersion = this.notesVersion();
    const notes = body.notes_version === notesVersion ? undefined : this.listNotes();
    return {
      notes_version: notesVersion,
      ...(notes ? { notes } : {}),
      jobs: jobs.map((j) => ({
        id: j.id as string,
        kind: j.kind as string,
        target: (j.target as string | null) ?? null,
        action: (j.action as string | null) ?? null,
        repos: j.repos ? (JSON.parse(j.repos as string) as string[]) : null,
      })),
      next_poll_seconds: now - active < FAST_POLL_MS ? 3 : 10,
    };
  }

  // ---------- pairing a computer ----------

  async pairStart(name: string): Promise<{ device_code: string; user_code: string; expires_in: number }> {
    const now = Date.now();
    this.sql.exec(`DELETE FROM pairings WHERE expires_at < ?`, now);
    let userCode = makeUserCode(random(8));
    while (this.sql.exec(`SELECT 1 FROM pairings WHERE user_code = ?`, userCode).toArray().length) {
      userCode = makeUserCode(random(8));
    }
    const deviceCode = toBase64Url(random(32));
    this.sql.exec(
      `INSERT INTO pairings (device_hash, user_code, name, expires_at) VALUES (?, ?, ?, ?)`,
      await sha256Hex(deviceCode), userCode, name.slice(0, 80), now + PAIR_LIMIT_MS,
    );
    return { device_code: deviceCode, user_code: userCode, expires_in: PAIR_LIMIT_MS / 1000 };
  }

  /** Step 1 of the web page: the person typed a code. Returns what the GitHub sign-in needs. */
  async pairBeginLogin(input: string): Promise<{ state: string; nonce: string; name: string } | { error: string }> {
    const code = normalizeUserCode(input);
    const now = Date.now();
    const pairing = code
      ? this.sql.exec(`SELECT * FROM pairings WHERE user_code = ? AND expires_at > ? AND approved = 0`, code, now).toArray()[0]
      : undefined;
    if (!pairing) return { error: "That code didn't match. Check the code in the Agent Control app and try again." };
    this.sql.exec(`DELETE FROM pair_logins WHERE expires_at < ?`, now);
    const state = toBase64Url(random(24));
    const nonce = toBase64Url(random(24));
    this.sql.exec(
      `INSERT INTO pair_logins (state_hash, nonce_hash, user_code, expires_at) VALUES (?, ?, ?, ?)`,
      await sha256Hex(state), await sha256Hex(nonce), code, now + 10 * 60 * 1000,
    );
    return { state, nonce, name: (pairing.name as string) || "your computer" };
  }

  /** Whether GitHub's state belongs to a computer's pairing, without using it up. */
  async isPairLogin(state: string): Promise<boolean> {
    return this.sql.exec(`SELECT 1 FROM pair_logins WHERE state_hash = ?`, await sha256Hex(state)).toArray().length > 0;
  }

  /** Step 2: back from GitHub, with the right person signed in. Marks the code approved. */
  async pairFinishLogin(state: string, nonce: string): Promise<{ ok: true } | { error: string }> {
    const stateHash = await sha256Hex(state);
    const row = this.sql.exec(`SELECT * FROM pair_logins WHERE state_hash = ?`, stateHash).toArray()[0];
    this.sql.exec(`DELETE FROM pair_logins WHERE state_hash = ?`, stateHash);
    if (!row || (row.expires_at as number) < Date.now() || (await sha256Hex(nonce)) !== row.nonce_hash) {
      return { error: "This sign-in link expired. Start again from the Agent Control app." };
    }
    const updated = this.sql.exec(
      `UPDATE pairings SET approved = 1 WHERE user_code = ? AND expires_at > ?`, row.user_code, Date.now(),
    ).rowsWritten;
    return updated ? { ok: true } : { error: "That code expired. Start again from the Agent Control app." };
  }

  /** The app asks whether its code was approved. The key is handed over once. */
  async pairPoll(deviceCode: string): Promise<{ status: "waiting" | "expired" } | { status: "approved"; token: string }> {
    const hash = await sha256Hex(deviceCode);
    const row = this.sql.exec(`SELECT * FROM pairings WHERE device_hash = ?`, hash).toArray()[0];
    if (!row || (row.expires_at as number) < Date.now()) return { status: "expired" };
    if (!row.approved) return { status: "waiting" };
    this.sql.exec(`DELETE FROM pairings WHERE device_hash = ?`, hash);
    const token = toBase64Url(random(32));
    // One connected computer for now. A new pairing replaces the old one.
    this.sql.exec(`DELETE FROM computer`);
    this.sql.exec(
      `INSERT INTO computer (id, token_hash, name, paired_at) VALUES (1, ?, ?, ?)`,
      await sha256Hex(token), row.name, Date.now(),
    );
    this.sql.exec(`UPDATE jobs SET state = 'expired', message = 'A different computer was connected.' WHERE state IN ('queued','sent')`);
    return { status: "approved", token };
  }

  disconnect(): void {
    this.sql.exec(`DELETE FROM computer`);
    this.sql.exec(`UPDATE jobs SET state = 'expired', message = 'The computer was disconnected.' WHERE state IN ('queued','sent')`);
  }

  // ---------- chat sign-in steps in progress ----------

  /** A random key for sealing sign-in pages, made once and kept. */
  signingKey(): string {
    let key = this.meta("signing-key");
    if (!key) {
      key = toBase64Url(random(32));
      this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('signing-key', ?)`, key);
    }
    return key;
  }

  /** Keeps a sign-in step for 10 minutes and returns the one key that opens it. */
  async putPending(kind: string, data: string): Promise<string> {
    const now = Date.now();
    this.sql.exec(`DELETE FROM pending WHERE expires_at < ?`, now);
    const key = toBase64Url(random(32));
    this.sql.exec(
      `INSERT INTO pending (key_hash, kind, data, expires_at) VALUES (?, ?, ?, ?)`,
      await sha256Hex(key), kind, data.slice(0, 32_000), now + 10 * 60 * 1000,
    );
    return key;
  }

  /** Opens a sign-in step once. Returns null when it is unknown, expired or already used. */
  async takePending(kind: string, key: string): Promise<string | null> {
    if (!key) return null;
    const hash = await sha256Hex(key);
    const row = this.sql.exec(`SELECT * FROM pending WHERE key_hash = ? AND kind = ?`, hash, kind).toArray()[0];
    if (!row) return null;
    this.sql.exec(`DELETE FROM pending WHERE key_hash = ?`, hash);
    return (row.expires_at as number) < Date.now() ? null : (row.data as string);
  }

  /** Like takePending, but says why nothing was found. */
  async takePendingWithReason(kind: string, key: string): Promise<{ data: string } | { reason: string }> {
    if (!key) return { reason: "no key" };
    const hash = await sha256Hex(key);
    const row = this.sql.exec(`SELECT * FROM pending WHERE key_hash = ? AND kind = ?`, hash, kind).toArray()[0];
    if (!row) return { reason: "unknown or used" };
    this.sql.exec(`DELETE FROM pending WHERE key_hash = ?`, hash);
    return (row.expires_at as number) < Date.now() ? { reason: "expired" } : { data: row.data as string };
  }

  async hasPending(kind: string, key: string): Promise<boolean> {
    if (!key) return false;
    return this.sql.exec(`SELECT 1 FROM pending WHERE key_hash = ? AND kind = ? AND expires_at > ?`, await sha256Hex(key), kind, Date.now()).toArray().length > 0;
  }

  // ---------- shared notes ----------

  /**
   * Changes whenever a note is added or removed. Ids are never reused (AUTOINCREMENT), so an add
   * always raises the highest id and a removal without an add always lowers the count.
   */
  notesVersion(): string {
    const row = this.sql.exec(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS top FROM notes`).one();
    return `${row.n}:${row.top}`;
  }

  listNotes(): SharedNote[] {
    return this.sql
      .exec(`SELECT id, text, created_at, added_by FROM notes ORDER BY id`)
      .toArray() as never;
  }

  addNote(text: string, by: string): { id: number } | { error: string } {
    const clean = text.trim();
    if (!clean) return { error: "The note is empty." };
    if (clean.length > MAX_NOTE_LENGTH) return { error: `Keep a note under ${MAX_NOTE_LENGTH} characters.` };
    const count = this.sql.exec(`SELECT COUNT(*) AS n FROM notes`).one().n as number;
    if (count >= MAX_NOTES) return { error: `There are already ${MAX_NOTES} notes. Remove some first.` };
    this.sql.exec(`INSERT INTO notes (text, created_at, added_by) VALUES (?, ?, ?)`, clean, Date.now(), by);
    return { id: this.sql.exec(`SELECT last_insert_rowid() AS id`).one().id as number };
  }

  removeNote(id: number): boolean {
    return this.sql.exec(`DELETE FROM notes WHERE id = ?`, id).rowsWritten > 0;
  }

  // ---------- helpers ----------

  private computerRow(): Record<string, SqlStorageValue> | undefined {
    return this.sql.exec(`SELECT * FROM computer WHERE id = 1`).toArray()[0];
  }

  private expire(): void {
    const now = Date.now();
    const stale = this.sql
      .exec(
        `SELECT id FROM jobs WHERE (state = 'queued' AND created_at < ?)
           OR (state = 'sent' AND kind != 'update' AND sent_at < ?)
           OR (state = 'sent' AND kind = 'update' AND sent_at < ?)`,
        now - PICKUP_LIMIT_MS, now - RUN_LIMIT_MS, now - UPDATE_RUN_LIMIT_MS,
      )
      .toArray();
    for (const row of stale) {
      this.sql.exec(
        `UPDATE jobs SET state = 'expired', done_at = ?,
           message = CASE state WHEN 'queued' THEN 'The computer didn''t pick this up in time, so it was dropped.'
                     ELSE 'The computer never said how this went.' END
         WHERE id = ?`,
        now, row.id,
      );
      this.wake(row.id as string);
    }
    // Keep the history short.
    this.sql.exec(`DELETE FROM jobs WHERE created_at < ?`, now - 30 * 24 * 60 * 60 * 1000);
  }

  private wake(id: string): void {
    for (const done of this.waiters.get(id) ?? []) done();
    this.waiters.delete(id);
  }

  private jobView(id: string): JobView | null {
    const row = this.sql.exec(`SELECT * FROM jobs WHERE id = ?`, id).toArray()[0];
    return row ? this.toView(row) : null;
  }

  private toView(row: Record<string, SqlStorageValue>): JobView {
    return {
      id: row.id as string,
      description: row.description as string,
      kind: row.kind as string,
      state: row.state as JobView["state"],
      created_at: row.created_at as number,
      done_at: (row.done_at as number | null) ?? null,
      message: (row.message as string | null) ?? null,
      data: (row.data as string | null) ?? null,
    };
  }

  private meta(key: string): string | null {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? (row.value as string) : null;
  }

  private touchActivity(): void {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('activity', ?)`, String(Date.now()));
  }
}
