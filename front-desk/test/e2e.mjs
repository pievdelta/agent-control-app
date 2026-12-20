// End-to-end test of the front desk, run against `wrangler dev` with a stand-in for GitHub.
// Run with: npm run test:e2e
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DESK_PORT = 8797;
const GH_PORT = 8798;
const DESK = `http://localhost:${DESK_PORT}`;
const GH = `http://localhost:${GH_PORT}`;
let signedInAs = "owner";
let wrangler;
let github;

// ---- a tiny stand-in for GitHub's sign-in ----
function startGithub() {
  return new Promise((resolve) => {
    github = createServer((req, res) => {
      const url = new URL(req.url, GH);
      if (url.pathname === "/login/oauth/authorize") {
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.equal(url.searchParams.get("scope"), null, "no GitHub permissions are asked for");
        const back = new URL(url.searchParams.get("redirect_uri"));
        // GitHub Apps accept only the exact callback address, so the front desk always uses /callback.
        assert.equal(back.pathname, "/callback");
        back.searchParams.set("code", `code-for-${signedInAs}`);
        back.searchParams.set("state", url.searchParams.get("state"));
        res.writeHead(302, { Location: back.toString() }).end();
      } else if (url.pathname === "/login/oauth/access_token") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const data = Object.fromEntries(new URLSearchParams(body));
          assert.ok(data.code_verifier, "PKCE verifier is sent");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: `token:${data.code.replace("code-for-", "")}` }));
        });
      } else if (url.pathname === "/user") {
        const login = (req.headers.authorization ?? "").replace("Bearer token:", "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ login, id: login === "owner" ? 1 : 2 }));
      } else if (url.pathname.startsWith("/applications/")) {
        res.writeHead(204).end();
      } else {
        res.writeHead(404).end();
      }
    }).listen(GH_PORT, resolve);
  });
}

async function waitForDesk() {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(DESK)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev didn't start");
}

before(async () => {
  await startGithub();
  const state = mkdtempSync(join(tmpdir(), "desk-"));
  const vars = join(state, ".dev.vars");
  writeFileSync(vars, `GITHUB_CLIENT_ID=test-id\nGITHUB_CLIENT_SECRET=test-secret\nALLOWED_GITHUB_LOGIN=Owner\nGITHUB_WEB=${GH}\nGITHUB_API=${GH}\n`);
  wrangler = spawn("npx", ["wrangler", "dev", "--port", String(DESK_PORT), "--env-file", vars, "--persist-to", state], {
    stdio: "ignore",
    detached: true,
  });
  await waitForDesk();
});

after(() => {
  if (wrangler) process.kill(-wrangler.pid);
  github?.close();
});

// ---- helpers ----
class Browser {
  cookies = new Map();
  async go(url, init = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const [k, ...v] = pair.split("=");
      if (/Max-Age=0/.test(line)) this.cookies.delete(k);
      else this.cookies.set(k, v.join("="));
    }
    return res;
  }
  form(url, fields, origin = DESK) {
    return this.go(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
      body: new URLSearchParams(fields).toString(),
    });
  }
}

const post = (path, body, token) =>
  fetch(`${DESK}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

async function pair(as) {
  signedInAs = as;
  const started = await (await post("/app/pair/start", { name: "Test PC" })).json();
  const browser = new Browser();
  let res = await browser.form(`${DESK}/pair`, { code: started.user_code.toLowerCase().replace("-", " ") });
  assert.equal(res.status, 302);
  res = await browser.go(res.headers.get("location")); // the stand-in GitHub
  res = await browser.go(res.headers.get("location")); // back to the front desk
  const page = await res.text();
  const poll = await (await post("/app/pair/poll", { device_code: started.device_code })).json();
  return { page, poll };
}

let appToken;

test("a wrong GitHub account can't connect a computer", async () => {
  const { page, poll } = await pair("someone-else");
  assert.match(page, /signed in as someone-else, and only the owner/);
  assert.equal(poll.status, "waiting");
});

test("a mistyped code is refused", async () => {
  const res = await new Browser().form(`${DESK}/pair`, { code: "ZZZZ-ZZZZ" });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /didn&#39;t match|didn't match/);
});

test("the owner connects a computer with the code", async () => {
  const { page, poll } = await pair("owner");
  assert.match(page, /Computer connected/);
  assert.equal(poll.status, "approved");
  appToken = poll.token;
  assert.ok(appToken.length > 30);
});

test("the computer checks in, and a bad key is refused", async () => {
  const bad = await post("/app/sync", {}, "not-a-key");
  assert.equal(bad.status, 401);
  const res = await post("/app/sync", { name: "Test PC", platform: "windows", app_version: "0.4.0", snapshot: { agents: [] } }, appToken);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.jobs, []);
});

// ---- a chat connecting over MCP ----
async function chatToken(as) {
  signedInAs = as;
  const redirect = "http://localhost:9999/callback";
  const reg = await (await post("/register", { redirect_uris: [redirect], client_name: "Test chat", token_endpoint_auth_method: "none" })).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const auth = new URL(`${DESK}/authorize`);
  Object.entries({
    response_type: "code",
    client_id: reg.client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "chat-state",
    resource: `${DESK}/mcp`,
  }).forEach(([k, v]) => auth.searchParams.set(k, v));
  const browser = new Browser();
  let res = await browser.go(auth);
  const html = await res.text();
  assert.match(html, /Let Test chat control your agents/);
  // The page's one-press script is allowed by its own security policy.
  const csp = res.headers.get("content-security-policy");
  const nonce = csp.match(/'nonce-([^']+)'/)[1];
  // A form-action rule would block the redirect chain back to the chat app when GitHub
  // already remembers the approval.
  assert.ok(!csp.includes("form-action"), "no form-action rule");
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  // A form sent from another site is refused.
  const forged = await new Browser().form(`${DESK}/authorize`, { handle, decision: "approve" }, "https://evil.example");
  assert.match(await forged.text(), /didn&#39;t come from this page|didn't come from this page/);
  const forgedSite = await new Browser().go(`${DESK}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", "Sec-Fetch-Site": "cross-site" },
    body: new URLSearchParams({ handle, decision: "approve" }).toString(),
  });
  assert.match(await forgedSite.text(), /didn&#39;t come from this page|didn't come from this page/);
  // The chat sign-in needs no browser cookies, since some chat apps' sign-in windows don't keep them.
  // Browsers can send Origin "null" for a form on the page itself; Sec-Fetch-Site still says same-origin.
  browser.cookies.clear();
  // A changed page is refused. (The first character is changed, because the last character
  // of the signature can carry spare bits that don't change what it decodes to.)
  const tampered = await new Browser().form(`${DESK}/authorize`, { handle: handle.replace(/^./, (c) => (c === "e" ? "f" : "e")), decision: "approve" });
  assert.match(await tampered.text(), /can&#39;t be used|can't be used/);
  // Pressing Continue twice is harmless: the page carries its own sealed details.
  const twice = await new Browser().form(`${DESK}/authorize`, { handle, decision: "approve" });
  assert.equal(twice.status, 302);
  // A browser posts the form back to the page's own address, query string and all.
  res = await browser.go(auth, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", "Sec-Fetch-Site": "same-origin" },
    body: new URLSearchParams({ handle, decision: "approve" }).toString(),
  });
  res = await browser.go(res.headers.get("location")); // stand-in GitHub
  res = await browser.go(res.headers.get("location")); // front desk callback
  const back = new URL(res.headers.get("location"));
  if (back.searchParams.get("error")) return { error: back.searchParams.get("error") };
  const token = await fetch(`${DESK}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code"),
      redirect_uri: redirect,
      client_id: reg.client_id,
      code_verifier: verifier,
      resource: `${DESK}/mcp`,
    }),
  });
  return token.json();
}

let rpcId = 0;
async function mcp(token, method, params = {}) {
  const res = await fetch(`${DESK}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const raw = await res.text();
  const data = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:")).slice(5);
  return JSON.parse(data);
}

const callTool = async (token, name, args = {}) => (await mcp(token, "tools/call", { name, arguments: args })).result.content[0].text;

test("a chat signed in as someone else is turned away", async () => {
  const result = await chatToken("someone-else");
  assert.equal(result.error, "access_denied");
});

test("a chat signed in as the owner can read status and control agents", async () => {
  const { access_token } = await chatToken("owner");
  assert.ok(access_token);

  const tools = await mcp(access_token, "tools/list");
  const names = tools.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "add_shared_note", "control_agents", "get_agent_status", "get_claude_projects", "get_recent_actions",
    "read_shared_notes", "remove_shared_note", "set_claude_projects", "update_agents",
  ]);

  const status = JSON.parse(await callTool(access_token, "get_agent_status"));
  assert.equal(status.computer.name, "Test PC");
  assert.equal(status.computer.online, true);

  // The computer answers jobs while the chat waits.
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const body = await (await post("/app/sync", {}, appToken)).json();
      if (body.jobs.length) {
        await post("/app/sync", { results: body.jobs.map((j) => ({ id: j.id, ok: true, message: `ran ${j.action}` })) }, appToken);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  })();
  const answer = await callTool(access_token, "control_agents", { target: "claude", action: "pause" });
  stop = true;
  await loop;
  assert.match(answer, /Pause the Claude agent: done \(ran pause\)/);

  const refused = await mcp(access_token, "tools/call", { name: "control_agents", arguments: { target: "claude", action: "rm -rf" } });
  assert.ok(refused.error || refused.result.isError, "actions outside the list are refused");

  const badRepo = await callTool(access_token, "set_claude_projects", { repos: ["AutoGPT"] });
  assert.match(badRepo, /never worked on/);

  assert.match(await callTool(access_token, "add_shared_note", { text: "Ship the booking page first." }), /Saved as note #1/);
  assert.match(await callTool(access_token, "read_shared_notes"), /Ship the booking page first/);
  assert.match(await callTool(access_token, "get_recent_actions"), /Pause the Claude agent: done/);

  // The computer gets the notes to hand to the agents, and only again once they change.
  const first = await (await post("/app/sync", {}, appToken)).json();
  assert.equal(first.notes.length, 1);
  assert.equal(first.notes[0].text, "Ship the booking page first.");
  const same = await (await post("/app/sync", { notes_version: first.notes_version }, appToken)).json();
  assert.equal(same.notes, undefined);
  await callTool(access_token, "remove_shared_note", { id: 1 });
  const after = await (await post("/app/sync", { notes_version: first.notes_version }, appToken)).json();
  assert.deepEqual(after.notes, []);
  assert.notEqual(after.notes_version, first.notes_version);
});

test("the MCP endpoint needs a sign-in", async () => {
  const res = await fetch(`${DESK}/mcp`, { method: "POST", body: "{}" });
  assert.equal(res.status, 401);
});

// Optional: the real desktop app's check-in loop (in demo mode, so nothing runs) answers a chat.
// Run with RUN_APP_TEST=1 npm run test:e2e
test("the desktop app answers a chat through the front desk", { skip: !process.env.RUN_APP_TEST }, async () => {
  const done = join(tmpdir(), `desk-done-${process.pid}`);
  // The app talks to the local front desk directly, not through any proxy.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k)));
  const app = spawn("cargo", ["test", "--offline", "--manifest-path", "../src-tauri/Cargo.toml", "--lib", "live_round_trip", "--", "--ignored", "--nocapture"], {
    env: { ...env, DESK_URL: DESK, DESK_TOKEN: appToken, DESK_DONE: done, AGENT_APP_DEMO: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = new Promise((resolve) => app.on("exit", resolve));
  const { access_token } = await chatToken("owner");
  const answer = await callTool(access_token, "control_agents", { target: "all", action: "boost-on" });
  writeFileSync(done, "");
  assert.equal(await exited, 0);
  assert.match(answer, /work faster for 4 hours: done/);
  assert.match(answer, /demo, nothing ran/);
});
