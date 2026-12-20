// Signing in with GitHub, used only to check that the person is the owner.
// No GitHub permissions are asked for, and the GitHub key is thrown away right after the check.

export interface GithubEnv {
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** Only for local tests, which point these at a stand-in for GitHub. Never set in the deployed front desk. */
  GITHUB_WEB?: string;
  GITHUB_API?: string;
}

const web = (env: GithubEnv) => env.GITHUB_WEB || "https://github.com";
const api = (env: GithubEnv) => env.GITHUB_API || "https://api.github.com";

const UA = "agent-control-front-desk";

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function githubAuthorizeUrl(env: GithubEnv, redirectUri: string, state: string, challenge: string): string {
  const url = new URL(`${web(env)}/login/oauth/authorize`);
  url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("allow_signup", "false");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  // No scope: GitHub then grants read access to public profile details only.
  return url.toString();
}

export type LoginResult = { login: string; id: number } | { failed: string };

/** Trades GitHub's code for the signed-in login, then drops the key. Says which step failed, if one did. */
export async function githubLogin(env: GithubEnv, code: string, redirectUri: string, verifier: string): Promise<LoginResult> {
  const tokenResponse = await fetch(`${web(env)}/login/oauth/access_token`, {
    method: "POST",
    // GitHub's documented form: a form-encoded body, with the answer asked for as JSON.
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID.trim(),
      client_secret: env.GITHUB_CLIENT_SECRET.trim(),
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  if (!tokenResponse.ok) return { failed: `GitHub refused the sign-in code (HTTP ${tokenResponse.status}).` };
  const answer = (await tokenResponse.json().catch(() => ({}))) as { access_token?: string; error?: string };
  const token = answer.access_token;
  if (!token) return { failed: `GitHub refused the sign-in code (${String(answer.error ?? "no reason given").slice(0, 60)}).` };
  try {
    const userResponse = await fetch(`${api(env)}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": UA },
    });
    if (!userResponse.ok) return { failed: `GitHub didn't say who is signed in (HTTP ${userResponse.status}).` };
    const user = (await userResponse.json()) as { login?: string; id?: number };
    return user.login && user.id ? { login: user.login, id: user.id } : { failed: "GitHub didn't say who is signed in." };
  } finally {
    // Best effort: tell GitHub to forget the key, since nothing else needs it.
    await fetch(`${api(env)}/applications/${env.GITHUB_CLIENT_ID}/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
        Accept: "application/vnd.github+json",
        "User-Agent": UA,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ access_token: token }),
    }).catch(() => undefined);
  }
}
