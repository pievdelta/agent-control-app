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

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clock(seconds) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function show(kind, text) {
  const node = document.getElementById("result");
  node.hidden = !text;
  node.className = kind === "bad" ? "notice bad" : "notice";
  node.textContent = text || "";
}

function confirmFirst(text) {
  const dialog = document.getElementById("confirm");
  document.getElementById("confirm-text").textContent = text;
  return new Promise((resolve) => {
    const done = (answer) => { dialog.close(); resolve(answer); };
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
    head.append(titles, controls(worker, snapshot));
    const cards = element("div", "cards");
    for (const id of info.members) {
      const agent = byId[id];
      if (!agent) continue;
      const card = element("article", "card");
      card.append(element("h3", "", agent.name), element("p", "role", agent.role));
      card.append(element("span", `pill ${agent.state}`, LABELS[agent.state] || LABELS.unknown));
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
  if (busy) document.querySelectorAll("#workers button, #pause-all").forEach((b) => (b.disabled = true));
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

refresh();
setInterval(() => { if (!busy) refresh(); }, 10000);
