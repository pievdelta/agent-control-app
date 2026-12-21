// Shows what each agent is doing and offers the buttons that control them.
// Codex and Antigravity run in one program, so their buttons act on both together.
const LABELS = {
  working: "Working",
  idle: "Idle, waiting for work",
  paused: "Paused",
  blocked: "Stuck, needs a look",
  offline: "Not running",
  "not-installed": "Not set up on this computer",
  unknown: "Can't tell right now",
};
const WHERE = {
  "ubuntu-on-windows": "running in Ubuntu on this PC",
  "this-computer": "running on this computer",
  demo: "made-up demo agents",
};
const WORKERS = {
  "story-team": { title: "Story team", members: ["codex", "antigravity"], who: "Codex and Antigravity" },
  claude: { title: "Claude", members: ["claude"], who: "Claude" },
};

let busy = false;
let updating = null; // the worker being updated, if any
let updateInfo = { can_update: false, repo: null, suggested: null };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clock(seconds) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function day(seconds) {
  return new Date(seconds * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}

function show(kind, text) {
  const node = document.getElementById("result");
  node.hidden = !text;
  node.className = kind === "bad" ? "notice bad" : "notice";
  node.textContent = text || "";
}

function confirmFirst(text, input) {
  const dialog = document.getElementById("confirm");
  const field = document.getElementById("confirm-input");
  document.getElementById("confirm-text").textContent = text;
  field.hidden = input === undefined;
  field.value = input || "";
  return new Promise((resolve) => {
    const done = (answer) => { dialog.close(); resolve(answer && input !== undefined ? field.value.trim() : answer); };
    document.getElementById("confirm-yes").onclick = () => done(true);
    document.getElementById("confirm-no").onclick = () => done(false);
    dialog.oncancel = () => done(false);
    dialog.showModal();
  });
}

async function act(worker, action, success) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("#workers button, #pause-all").forEach((b) => (b.disabled = true));
  try {
    await window.__TAURI__.core.invoke("agent_action", { worker, action });
    show("good", success);
  } catch (error) {
    show("bad", `That didn't work: ${error}`);
  } finally {
    busy = false;
    await refresh();
  }
}

function button(label, onClick, className = "button") {
  const node = element("button", className, label);
  node.type = "button";
  node.onclick = onClick;
  return node;
}

function controls(worker, snapshot) {
  const info = WORKERS[worker.id];
  const box = element("div", "controls");
  if (!worker.installed) return box;
  if (worker.paused) {
    box.append(button("Resume", () => act(worker.id, "resume", `${info.who} will pick up work again.`), "button primary"));
  } else {
    box.append(button("Pause", () => act(worker.id, "pause", `${info.who} will pause once any story in progress is saved.`)));
  }
  if (worker.boost_until) {
    box.append(button("Back to normal speed", () => act(worker.id, "boost-off", `Normal speed again for ${info.who}.`)));
  } else {
    box.append(button("Work faster for 4 hours", () => act(worker.id, "boost-on", `${info.who} will check for work every 5 minutes for the next 4 hours.`)));
  }
  if (updateInfo.can_update) {
    box.append(button(updating === worker.id ? "Updating…" : "Update", () => update(worker.id)));
  }
  if (snapshot.can_start_stop) {
    if (worker.running) {
      box.append(button("Stop", async () => {
        const ok = await confirmFirst(`Stop ${info.who} now? A story in progress stops partway and gets picked up again when they restart.`);
        if (ok) act(worker.id, "stop", `Stopped ${info.who}.`);
      }));
    } else {
      box.append(button("Start", () => act(worker.id, "start", `Starting ${info.who}.`), "button primary"));
    }
  }
  return box;
}

function render(snapshot) {
  document.getElementById("where").textContent = `${snapshot.computer}, ${WHERE[snapshot.source] || snapshot.source}`;
  document.getElementById("checked").textContent = `Checked at ${clock(snapshot.checked_at)}`;
  const problem = document.getElementById("problem");
  problem.hidden = !snapshot.problem;
  problem.textContent = snapshot.problem ? `Couldn't read the agents' status: ${snapshot.problem}` : "";
  const byId = Object.fromEntries(snapshot.agents.map((a) => [a.id, a]));
  const workers = snapshot.workers.length
    ? snapshot.workers
    : Object.keys(WORKERS).map((id) => ({ id, installed: false, running: false, paused: false, boost_until: null }));
  document.getElementById("pause-all").disabled = busy || !snapshot.workers.some((w) => w.installed && !w.paused);
  document.getElementById("workers").replaceChildren(...workers.map((worker) => {
    const info = WORKERS[worker.id];
    const section = element("section", "worker");
    const head = element("div", "worker-head");
    const titles = element("div");
    titles.append(element("h2", "", info.title));
    if (worker.boost_until) titles.append(element("p", "muted", `Working faster until ${clock(worker.boost_until)}`));
    const watch = (snapshot.watchdog || {})[worker.id];
    if (watch && watch.stuck) {
      const since = watch.since ? ` since ${day(watch.since)}` : "";
      titles.append(element("p", "stuck", `Stuck${since}: ${watch.reason}${watch.detail ? ` (${watch.detail})` : ""}`));
    } else if (watch && watch.reason) {
      titles.append(element("p", "muted", watch.reason));
    }
    head.append(titles, controls(worker, snapshot));
    const cards = element("div", "cards");
    for (const id of info.members) {
      const agent = byId[id];
      if (!agent) continue;
      const card = element("article", "card");
      card.append(element("h3", "", agent.name), element("p", "role", agent.role));
      card.append(element("span", `pill ${agent.state}`, LABELS[agent.state] || LABELS.unknown));
      for (const use of agent.usage || []) {
        const when = use.resets_at ? `resets ${day(use.resets_at)}` : use.resets_text ? `resets ${use.resets_text}` : "";
        card.append(element("p", `usage${use.left_percent <= 15 ? " low" : ""}`, `${use.label}: ${use.left_percent}% left${when ? `, ${when}` : ""}`));
      }
      if (agent.story) {
        const now = element("p", "now");
        now.append(element("b", "", "Now: "), document.createTextNode(agent.story));
        card.append(now);
      }
      cards.append(card);
    }
    section.append(head, cards);
    return section;
  }));
  if (busy || updating) document.querySelectorAll("#workers button, #pause-all").forEach((b) => (b.disabled = true));
}

async function chooseUpdateSource() {
  if (updateInfo.repo) return true;
  let repo = null;
  if (updateInfo.suggested) {
    const ok = await confirmFirst(`Updates will come from ${updateInfo.suggested} on GitHub, the same place the agents were installed from. Use it?`);
    if (ok) repo = updateInfo.suggested;
  }
  if (!repo) {
    repo = await confirmFirst("Which GitHub repository are the agents installed from? Type it as owner/name.", "");
  }
  if (!repo) return false;
  try {
    await window.__TAURI__.core.invoke("save_update_source", { repo });
    updateInfo.repo = repo;
    return true;
  } catch (error) {
    show("bad", `Couldn't save that: ${error}`);
    return false;
  }
}

async function update(worker) {
  if (busy || updating) return;
  if (!(await chooseUpdateSource())) return;
  const who = WORKERS[worker].who;
  const ok = await confirmFirst(`Update ${who} to the newest version? They pause, finish the story in progress, update, then carry on. It can take several minutes.`);
  if (!ok) return;
  updating = worker;
  show("good", `Updating ${who}…`);
  await refresh();
  try {
    show("good", await window.__TAURI__.core.invoke("agent_update", { worker }));
  } catch (error) {
    show("bad", `${who} didn't update: ${error}`);
  } finally {
    updating = null;
    refresh();
  }
}

async function refresh() {
  try {
    render(await window.__TAURI__.core.invoke("agent_status"));
  } catch (error) {
    const problem = document.getElementById("problem");
    problem.hidden = false;
    problem.textContent = `Couldn't read the agents' status: ${error}`;
  }
}

document.getElementById("pause-all").onclick = async () => {
  const ok = await confirmFirst("Pause all three agents? Any story in progress is saved first, and you can resume them any time.");
  if (!ok || busy) return;
  busy = true;
  const failures = [];
  for (const id of Object.keys(WORKERS)) {
    try {
      await window.__TAURI__.core.invoke("agent_action", { worker: id, action: "pause" });
    } catch (error) {
      failures.push(`${WORKERS[id].who}: ${error}`);
    }
  }
  busy = false;
  show(failures.length ? "bad" : "good", failures.length ? `Some didn't pause. ${failures.join(" ")}` : "All agents will pause once any story in progress is saved.");
  refresh();
};

async function checkForAppUpdate() {
  const tauri = window.__TAURI__;
  const status = document.getElementById("update-status");
  status.textContent = "Checking for updates…";
  let available = null;
  try {
    available = await tauri.core.invoke("app_update_check");
    status.textContent = available ? "" : "You have the newest version.";
  } catch (error) {
    status.textContent = `Couldn't check for updates: ${error}`;
    return;
  }
  const box = document.getElementById("app-update");
  const installButton = document.getElementById("app-update-button");
  box.hidden = !available;
  if (!available) return;
  if (available.installer) {
    document.getElementById("app-update-text").textContent = `Agent Control ${available.version} is ready. It installs itself and reopens in about a minute. The agents keep running.`;
    installButton.hidden = false;
    installButton.onclick = async () => {
      installButton.disabled = true;
      installButton.textContent = "Downloading…";
      try {
        await tauri.core.invoke("app_update_install");
      } catch (error) {
        installButton.disabled = false;
        installButton.textContent = "Install it";
        show("bad", `The app didn't update: ${error}`);
      }
    };
  } else {
    document.getElementById("app-update-text").textContent = `Agent Control ${available.version} is out. Download it from the app's releases page on GitHub.`;
    installButton.hidden = true;
  }
}

let chatTimer = null;

function showTab(name) {
  for (const tab of ["agents", "projects", "chat"]) {
    document.getElementById(`tab-${tab}`).classList.toggle("active", tab === name);
  }
  document.getElementById("workers").hidden = name !== "agents";
  document.getElementById("pause-all").hidden = name !== "agents";
  document.getElementById("projects").hidden = name !== "projects";
  document.getElementById("chat").hidden = name !== "chat";
  clearInterval(chatTimer);
  if (name === "projects") loadProjects();
  if (name === "chat") {
    loadChat(true);
    chatTimer = setInterval(() => loadChat(false), 2000);
  }
}

function secondsAgo(s) {
  if (s < 90) return `${s} seconds ago`;
  return `${Math.round(s / 60)} minutes ago`;
}

async function loadChat(fillAddress) {
  const tauri = window.__TAURI__;
  let info;
  try {
    info = await tauri.core.invoke("frontdesk_info");
  } catch (error) {
    document.getElementById("desk-state").textContent = `Couldn't read the chat control settings: ${error}`;
    return;
  }
  const address = document.getElementById("desk-url");
  if (fillAddress) address.value = info.url || "";
  document.getElementById("desk-mcp").textContent = info.url ? `${info.url}/mcp` : "Save the front desk's address first.";
  const state = document.getElementById("desk-state");
  if (info.connected) {
    const seen = info.last_check_in_secs == null ? "Checking in…" : `Last checked in ${secondsAgo(info.last_check_in_secs)}.`;
    const busy = info.working_on ? ` Working on ${info.working_on} ${info.working_on === 1 ? "request" : "requests"} from a chat.` : "";
    state.textContent = info.problem ? `Connected. ${info.problem}` : `Connected. ${seen}${busy}`;
  } else {
    state.textContent = info.problem || (info.url ? "Not connected." : "Not connected. Save the front desk's address first.");
  }
  const pairing = document.getElementById("desk-pairing");
  pairing.hidden = !info.pairing;
  if (info.pairing) document.getElementById("desk-code").textContent = info.pairing.user_code;
  document.getElementById("desk-connect").hidden = info.connected;
  document.getElementById("desk-connect").disabled = !info.url;
  document.getElementById("desk-connect").textContent = info.pairing ? "Get a new code" : "Connect";
  document.getElementById("desk-disconnect").hidden = !info.connected;
}

function setupChat() {
  const tauri = window.__TAURI__;
  document.getElementById("tab-chat").onclick = () => showTab("chat");
  document.getElementById("desk-save").onclick = async () => {
    try {
      const url = await tauri.core.invoke("frontdesk_set_url", { url: document.getElementById("desk-url").value });
      document.getElementById("desk-url").value = url;
      show("good", "Saved the front desk's address.");
    } catch (error) {
      show("bad", `${error}`);
    }
    loadChat(false);
  };
  document.getElementById("desk-connect").onclick = async (event) => {
    event.target.disabled = true;
    try {
      await tauri.core.invoke("frontdesk_connect");
    } catch (error) {
      show("bad", `Couldn't start connecting: ${error}`);
    }
    loadChat(false);
  };
  document.getElementById("desk-open").onclick = () => tauri.core.invoke("frontdesk_open_page").catch((e) => show("bad", `${e}`));
  document.getElementById("desk-disconnect").onclick = async () => {
    if (!(await confirmFirst("Disconnect this computer from chat control? Chats won't be able to control the agents until you connect it again."))) return;
    try {
      await tauri.core.invoke("frontdesk_disconnect");
      show("good", "Disconnected from chat control.");
    } catch (error) {
      show("bad", `Couldn't disconnect: ${error}`);
    }
    loadChat(false);
  };
}

async function loadProjects() {
  const tauri = window.__TAURI__;
  const loading = document.getElementById("projects-loading");
  const body = document.getElementById("projects-body");
  loading.hidden = false;
  loading.textContent = "Looking up your repositories…";
  body.hidden = true;
  let info;
  try {
    info = await tauri.core.invoke("projects_info");
  } catch (error) {
    loading.textContent = `Couldn't look up your repositories: ${error}`;
    return;
  }
  document.getElementById("story-repo").textContent = info.story_repo
    ? `Works on ${info.story_repo}. They're built around that one repository, so choosing others for them comes later.`
    : "Works on one repository. They're built around it, so choosing others for them comes later.";
  const note = document.getElementById("claude-note");
  const list = document.getElementById("repo-list");
  const save = document.getElementById("save-projects");
  const claude = info.claude;
  if (!claude.installed) {
    note.hidden = false;
    note.textContent = "Claude isn't set up on this computer.";
    list.replaceChildren();
    save.hidden = true;
  } else {
    note.hidden = claude.supported;
    note.textContent = "Claude needs an update before it uses this list. Press Update in the Claude group on the Agents tab, then come back.";
    const chosen = new Set(claude.chosen || claude.defaults);
    const names = [...new Set([...claude.available, ...claude.defaults, ...(claude.chosen || [])])].sort((a, b) => a.localeCompare(b));
    list.replaceChildren(...names.map((name) => {
      const label = element("label");
      const box = element("input");
      box.type = "checkbox";
      box.value = name;
      box.checked = chosen.has(name);
      label.append(box, document.createTextNode(name));
      return label;
    }));
    save.hidden = false;
    save.onclick = async () => {
      const repos = [...list.querySelectorAll("input:checked")].map((b) => b.value);
      save.disabled = true;
      try {
        const saved = await tauri.core.invoke("save_claude_projects", { repos });
        show("good", saved.length ? `Saved. Claude works on ${saved.length} ${saved.length === 1 ? "repository" : "repositories"}.` : "Saved. Claude won't fix issues in any repository until you tick one.");
      } catch (error) {
        show("bad", `Couldn't save that: ${error}`);
      } finally {
        save.disabled = false;
      }
    };
  }
  loading.hidden = true;
  body.hidden = false;
}

async function setup() {
  const tauri = window.__TAURI__;
  document.getElementById("tab-agents").onclick = () => showTab("agents");
  document.getElementById("tab-projects").onclick = () => showTab("projects");
  setupChat();
  tauri.core.invoke("app_version").then((v) => { document.getElementById("version").textContent = `Version ${v}`; });
  document.getElementById("check-updates").onclick = checkForAppUpdate;
  checkForAppUpdate();
  setInterval(checkForAppUpdate, 6 * 60 * 60 * 1000);
  tauri.event.listen("update-progress", (event) => {
    const [worker, text] = event.payload;
    show("good", `${WORKERS[worker].who}: ${text}`);
  });
  try {
    updateInfo = await tauri.core.invoke("update_info");
  } catch (error) {
    updateInfo = { can_update: false, repo: null, suggested: null };
  }
  const box = document.getElementById("autostart");
  box.checked = await tauri.core.invoke("autostart_enabled").catch(() => false);
  box.onchange = async () => {
    try {
      await tauri.core.invoke("set_autostart", { enabled: box.checked });
    } catch (error) {
      box.checked = !box.checked;
      show("bad", `Couldn't change that: ${error}`);
    }
  };
  refresh();
}

setup();
setInterval(() => { if (!busy && !updating) refresh(); }, 10000);
