import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { escapeHtml } from "./logic";

const STYLE = `
  body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.2rem;line-height:1.5;color:#1d2433;background:#f6f7fb}
  .card{background:#fff;border-radius:12px;padding:1.6rem;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  h1{font-size:1.35rem;margin:0 0 .8rem}
  .warn{background:#fff4e5;border-radius:8px;padding:.7rem .9rem}
  .bad{background:#fdecec;border-radius:8px;padding:.7rem .9rem}
  input[type=text]{font-size:1.4rem;letter-spacing:.15em;text-transform:uppercase;padding:.5rem .7rem;width:12rem;border:1px solid #c5cad6;border-radius:8px}
  button{font-size:1rem;padding:.6rem 1.1rem;border-radius:8px;border:1px solid #c5cad6;background:#fff;cursor:pointer;margin-right:.5rem}
  button.primary{background:#2f5bea;border-color:#2f5bea;color:#fff}
  button:disabled{opacity:.65;cursor:default}
  .muted{color:#5b6475;font-size:.9rem}
`;

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
};

// One press of a button sends the form. The button then says it's working, and further
// presses do nothing, because each new press would cancel the page that's already loading.
const ONE_PRESS = `document.querySelectorAll("form").forEach(function (form) {
  form.addEventListener("submit", function (event) {
    if (form.dataset.sent) { event.preventDefault(); return; }
    form.dataset.sent = "1";
    var pressed = event.submitter;
    setTimeout(function () {
      form.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
      if (pressed && pressed.classList.contains("primary")) pressed.textContent = "Opening GitHub…";
    }, 0);
  });
});`;

export function page(title: string, body: string, status = 200, extra?: Headers): Response {
  const headers = new Headers(SECURITY_HEADERS);
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  headers.set(
    "Content-Security-Policy",
    // No form-action rule: browsers apply it to every redirect after the form is sent, and
    // when GitHub remembers the approval it sends the browser straight on to the chat app's
    // own address, which such a rule would block, leaving the page stuck.
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
  );
  extra?.forEach((value, key) => headers.append(key, value));
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style><body><div class="card">${body}</div><script nonce="${nonce}">${ONE_PRESS}</script></body></html>`;
  return new Response(html, { status, headers });
}

export function homePage(): Response {
  return page(
    "Agent Control",
    `<h1>Agent Control front desk</h1>
<p>This is where AI chats pass requests to the Agent Control app. Nothing here is public: every chat has to sign in as the owner first.</p>
<p class="muted">Connecting the app on a computer? <a href="/pair">Enter the code from the app</a>.</p>`,
  );
}

export function consentPage(details: ConsentDescription, handle: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `It is published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "It named itself, so its name isn't checked.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to a program on a computer.</strong> Only continue if you just started connecting from that program.</p>`
    : "";
  return `<h1>Let ${name} control your agents?</h1>
<p>${origin} Access goes to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>It will be able to read what your agents are doing, pause, resume, speed up, start, stop and update them, change the Claude agent's projects, and read and write the shared notes. It can't run any other commands.</p>
<p>Next, GitHub asks you to sign in. Only the owner's GitHub account is accepted.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <button class="primary" name="decision" value="approve">Continue to GitHub</button>
  <button name="decision" value="deny">Cancel</button>
</form>`;
}

export function pairPage(error?: string): Response {
  const problem = error ? `<p class="bad">${escapeHtml(error)}</p>` : "";
  return page(
    "Connect a computer",
    `<h1>Connect the Agent Control app</h1>
${problem}
<p>Type the code that the Agent Control app shows. Only type a code from the app on your own computer.</p>
<form method="post" action="/pair">
  <p><input type="text" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABCD-1234" required autofocus></p>
  <button class="primary">Continue to GitHub</button>
</form>
<p class="muted">After you sign in with GitHub, that computer replaces any computer connected before.</p>`,
    error ? 400 : 200,
  );
}

export function messagePage(title: string, message: string, ok: boolean, extra?: Headers): Response {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="${ok ? "" : "bad"}">${escapeHtml(message)}</p>`, ok ? 200 : 400, extra);
}
