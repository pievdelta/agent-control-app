import OAuthProvider, { AuthorizationError, authorizationErrorRedirect, type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Desk } from "./desk";
import { githubAuthorizeUrl, githubLogin, pkceChallenge } from "./github";
import { readCookie, sameLogin, toBase64Url } from "./logic";
import { buildServer } from "./mcp";
import { consentPage, homePage, messagePage, page, pairPage } from "./pages";

export { Desk };

export interface Env {
  OAUTH_KV: KVNamespace;
  DESK: DurableObjectNamespace<Desk>;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  ALLOWED_GITHUB_LOGIN: string;
  GITHUB_WEB?: string;
  GITHUB_API?: string;
  OAUTH_PROVIDER: OAuthHelpers;
}

interface Props extends Record<string, unknown> {
  login: string;
  client: string;
}

const PAIR_COOKIE = "__Host-agent-pair";

function desk(env: Env) {
  return env.DESK.get(env.DESK.idFromName("desk"));
}

function ready(env: Env): boolean {
  return !!(env.GITHUB_CLIENT_ID?.trim() && env.GITHUB_CLIENT_SECRET?.trim() && env.ALLOWED_GITHUB_LOGIN?.trim());
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

async function readJson<T>(request: Request): Promise<T | null> {
  if (Number(request.headers.get("Content-Length") ?? 0) > 128_000) return null;
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

function bearer(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

// ---------- the MCP endpoint, reached only with a valid sign-in ----------

const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: Props }): Promise<Response> {
    const props = ctx.props;
    if (!props || !sameLogin(props.login, env.ALLOWED_GITHUB_LOGIN)) return new Response("Forbidden", { status: 403 });
    const by = `${props.client || "a chat"} (signed in as ${props.login})`;
    const handler = createMcpHandler(() => buildServer(desk(env), by));
    return handler.fetch(request);
  },
};

// ---------- everything else: sign-in pages and the app's own calls ----------

// The chat sign-in keeps its in-progress steps on the front desk itself, not in browser
// cookies, because some chat apps open the sign-in in a window that doesn't keep cookies.
// A forged approval from another site is refused by checking where the form was sent from.

function sentFromHere(request: Request): boolean {
  // Browsers mark where a form came from with Sec-Fetch-Site. Origin can read "null" for
  // a form on this very page, depending on the page's referrer setting, so it's the fallback.
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("Origin");
  return !!origin && origin === new URL(request.url).origin;
}

// The consent page carries its own details, sealed with a key only the front desk has, so
// nothing has to be found again when Continue is pressed, and pressing it twice is harmless.

const CONSENT_LIFETIME_MS = 30 * 60 * 1000;

// Kept in memory once read, so pressing Continue doesn't wait on storage for it.
let cachedKey: Promise<CryptoKey> | null = null;

function hmacKey(env: Env): Promise<CryptoKey> {
  cachedKey ??= desk(env)
    .signingKey()
    .then((secret) => crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]))
    .catch((error) => {
      cachedKey = null;
      throw error;
    });
  return cachedKey;
}

function b64(bytes: Uint8Array): string {
  return toBase64Url(bytes);
}

function unb64(text: string): Uint8Array {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  return Uint8Array.from(plain, (c) => c.charCodeAt(0));
}

async function seal(env: Env, kind: string, data: unknown): Promise<string> {
  const body = b64(new TextEncoder().encode(JSON.stringify({ k: kind, e: Date.now() + CONSENT_LIFETIME_MS, d: data })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(body)));
  return `${body}.${b64(sig)}`;
}

async function unseal<T>(env: Env, kind: string, token: string): Promise<{ data: T } | { reason: string }> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return { reason: token ? "damaged" : "missing" };
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", await hmacKey(env), unb64(sig), new TextEncoder().encode(body));
  } catch {
    valid = false;
  }
  if (!valid) return { reason: "not signed by this front desk" };
  const parsed = JSON.parse(new TextDecoder().decode(unb64(body))) as { k: string; e: number; d: T };
  if (parsed.k !== kind) return { reason: "wrong kind" };
  if (parsed.e < Date.now()) return { reason: "older than 30 minutes" };
  return { data: parsed.d };
}

async function authorizeGet(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const handle = await seal(env, "consent", authRequest);
    return page(`Allow ${details.clientName}?`, consentPage(details, handle));
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return error.redirectTo ? redirect(error.redirectTo) : messagePage("Can't connect", error.description, false);
    }
    throw error;
  }
}

async function authorizePost(request: Request, env: Env): Promise<Response> {
  if (!sentFromHere(request)) return messagePage("Can't connect", "That approval didn't come from this page. Start again from your chat app.", false);
  const form = await request.formData();
  const opened = await unseal<AuthRequest>(env, "consent", String(form.get("handle") ?? ""));
  if ("reason" in opened) {
    console.log(`consent refused: ${opened.reason}`);
    return messagePage("Can't connect", `This page can't be used (${opened.reason}). Start connecting again from your chat app.`, false);
  }
  const authRequest = opened.data;
  if (form.get("decision") !== "approve") return redirect(authorizationErrorRedirect(authRequest, "access_denied"));
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const state = await desk(env).putPending("github", JSON.stringify({ authRequest, verifier }));
  const callback = `${new URL(request.url).origin}/callback`;
  return redirect(githubAuthorizeUrl(env, callback, state, await pkceChallenge(verifier)));
}

async function mcpCallback(request: Request, env: Env, saved: string): Promise<Response> {
  const url = new URL(request.url);
  const { authRequest: original, verifier } = JSON.parse(saved) as { authRequest: AuthRequest; verifier: string };
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) return redirect(authorizationErrorRedirect(original, "access_denied"));
  const user = await githubLogin(env, code, `${url.origin}/callback`, verifier);
  if ("failed" in user) return redirect(authorizationErrorRedirect(original, "access_denied", user.failed));
  if (!sameLogin(user.login, env.ALLOWED_GITHUB_LOGIN)) {
    return redirect(authorizationErrorRedirect(original, "access_denied", "Only the owner's GitHub account can connect."));
  }
  const client = await env.OAUTH_PROVIDER.lookupClient(original.clientId);
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: original,
    userId: String(user.id),
    metadata: { login: user.login },
    scope: ["agents"],
    props: { login: user.login, client: client?.clientName ?? "a chat" } satisfies Props,
  });
  return redirect(redirectTo);
}

async function pairPost(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const begun = await desk(env).pairBeginLogin(String(form.get("code") ?? ""));
  if ("error" in begun) return pairPage(begun.error);
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const headers = new Headers();
  headers.append("Set-Cookie", `${PAIR_COOKIE}=${begun.nonce}.${verifier}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`);
  const callback = `${new URL(request.url).origin}/callback`;
  return redirect(githubAuthorizeUrl(env, callback, begun.state, await pkceChallenge(verifier)), headers);
}

async function pairCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const clear = new Headers();
  clear.append("Set-Cookie", `${PAIR_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  const cookie = readCookie(request.headers.get("Cookie"), PAIR_COOKIE) ?? "";
  const [nonce, verifier] = cookie.split(".");
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code");
  if (!nonce || !verifier || !state || !code) {
    return messagePage("Not connected", "This sign-in didn't finish. Start again from the Agent Control app.", false, clear);
  }
  const user = await githubLogin(env, code, `${url.origin}/callback`, verifier);
  if ("failed" in user) return messagePage("Not connected", `${user.failed} Press Get a new code in the app to try again.`, false, clear);
  if (!sameLogin(user.login, env.ALLOWED_GITHUB_LOGIN)) {
    return messagePage("Not connected", `GitHub says you're signed in as ${user.login}, and only the owner's GitHub account can connect a computer.`, false, clear);
  }
  const finished = await desk(env).pairFinishLogin(state, nonce);
  if ("error" in finished) return messagePage("Not connected", finished.error, false, clear);
  return messagePage("Computer connected", "You can close this page. The Agent Control app will say it's connected in a few seconds.", true, clear);
}

async function appApi(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method" }, 405);
  const stub = desk(env);
  switch (path) {
    case "/app/pair/start": {
      const body = (await readJson<{ name?: string }>(request)) ?? {};
      const started = await stub.pairStart(String(body.name ?? "Computer"));
      return json({ ...started, verify_url: `${new URL(request.url).origin}/pair`, interval: 5 });
    }
    case "/app/pair/poll": {
      const body = await readJson<{ device_code?: string }>(request);
      if (!body?.device_code) return json({ error: "device_code" }, 400);
      return json(await stub.pairPoll(String(body.device_code)));
    }
    case "/app/sync": {
      const body = await readJson<Parameters<Desk["sync"]>[1]>(request);
      if (!body) return json({ error: "body" }, 400);
      const answer = await stub.sync(bearer(request), body);
      return json(answer, "error" in answer ? 401 : 200);
    }
    case "/app/disconnect": {
      const check = await stub.sync(bearer(request), {});
      if ("error" in check) return json(check, 401);
      await stub.disconnect();
      return json({ ok: true });
    }
  }
  return json({ error: "not found" }, 404);
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/" && request.method === "GET") return homePage();
    if (!ready(env)) return messagePage("Not set up yet", "The front desk is waiting for its GitHub sign-in settings.", false);
    if (path.startsWith("/app/")) return appApi(request, env, path);
    if (path === "/authorize") return request.method === "POST" ? authorizePost(request, env) : authorizeGet(request, env);
    // GitHub sends both sign-ins back to exactly /callback, which suits both GitHub OAuth Apps
    // and GitHub Apps. A computer's pairing is told apart by its own cookie and state.
    if (path === "/callback") {
      const state = url.searchParams.get("state") ?? "";
      if (state && (await desk(env).isPairLogin(state))) return pairCallback(request, env);
      const chat = await desk(env).takePendingWithReason("github", state);
      if ("data" in chat) return mcpCallback(request, env, chat.data);
      console.log(`callback refused: ${chat.reason}`);
      return messagePage("Sign-in expired", `This sign-in can't be finished (${chat.reason}). Start again from your chat app or the Agent Control app.`, false);
    }
    if (path === "/pair") return request.method === "POST" ? pairPost(request, env) : pairPage();
    return new Response("Not found", { status: 404 });
  },
};

// The OAuth settings depend on the address the front desk is reached at, which is only known
// once it is deployed. Build them from the request's own address and keep them per address.
const providers = new Map<string, OAuthProvider<Env>>();

function provider(origin: string): OAuthProvider<Env> {
  let found = providers.get(origin);
  if (!found) {
    found = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as never,
      defaultHandler: defaultHandler as never,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: ["agents"],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      accessTokenTTL: 60 * 60,
      refreshTokenTTL: 30 * 24 * 60 * 60,
    });
    providers.set(origin, found);
  }
  return found;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return provider(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
