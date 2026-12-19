// Shows what each agent is doing, refreshed every 10 seconds.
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

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render(snapshot) {
  document.getElementById("where").textContent = `${snapshot.computer}, ${WHERE[snapshot.source] || snapshot.source}`;
  const time = new Date(snapshot.checked_at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  document.getElementById("checked").textContent = `Checked at ${time}`;
  const problem = document.getElementById("problem");
  problem.hidden = !snapshot.problem;
  problem.textContent = snapshot.problem ? `Couldn't read the agents' status: ${snapshot.problem}` : "";
  const list = document.getElementById("agents");
  list.replaceChildren(...snapshot.agents.map((agent) => {
    const card = element("section", "card");
    card.append(element("h2", "", agent.name), element("p", "role", agent.role));
    card.append(element("span", `pill ${agent.state}`, LABELS[agent.state] || LABELS.unknown));
    if (agent.story) {
      const now = element("p", "now");
      now.append(element("b", "", "Now: "), document.createTextNode(agent.story));
      card.append(now);
    }
    return card;
  }));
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

refresh();
setInterval(refresh, 10000);
