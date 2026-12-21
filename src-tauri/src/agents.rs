//! Reads what each agent is doing. It never changes an agent.
//!
//! On Windows the agents live inside Ubuntu (WSL), so the reader script runs there
//! through `wsl.exe`. On macOS and Linux it runs directly. Demo mode shows made-up
//! agents so the app can be tried anywhere.

use serde::{Deserialize, Serialize};
use std::process::Command;

const READER: &str = include_str!("../scripts/agent_status.py");

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub role: String,
    pub state: String,
    pub story: Option<String>,
    /// How much of the agent's plan is left, newest readout (empty until the first one).
    pub usage: Vec<crate::usage::UsageLine>,
}

/// A program on the computer that runs one or more agents. Buttons act on workers:
/// Codex and Antigravity share the "story-team" worker, so they pause together.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Worker {
    pub id: String,
    pub installed: bool,
    pub running: bool,
    pub paused: bool,
    pub boost_until: Option<f64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Snapshot {
    pub computer: String,
    pub source: String,
    pub checked_at: f64,
    pub agents: Vec<Agent>,
    pub workers: Vec<Worker>,
    pub can_start_stop: bool,
    pub problem: Option<String>,
    /// Per worker: idle with work and usage left, and why (see scripts/watchdog.py).
    pub watchdog: std::collections::HashMap<String, crate::usage::Watch>,
}

#[derive(Deserialize)]
struct RawAgent {
    id: String,
    state: String,
    story: Option<String>,
}

#[derive(Deserialize)]
struct RawSnapshot {
    checked_at: f64,
    agents: Vec<RawAgent>,
    #[serde(default)]
    workers: Vec<Worker>,
}

const KNOWN_STATES: [&str; 7] = ["working", "idle", "paused", "blocked", "offline", "not-installed", "unknown"];

fn describe(id: &str) -> (&'static str, &'static str) {
    match id {
        "codex" => ("Codex", "Writes stories and reviews Antigravity's work"),
        "antigravity" => ("Antigravity", "Writes stories and reviews Codex's work"),
        "claude" => ("Claude", "Backup reviewer and fixes issues you label"),
        _ => ("Unknown agent", ""),
    }
}

/// Turns the reader script's output into what the window shows.
pub fn parse(output: &str, computer: &str, source: &str) -> Result<Snapshot, String> {
    let line = output.lines().rev().find(|l| l.trim_start().starts_with('{')).ok_or("no status was printed")?;
    let raw: RawSnapshot = serde_json::from_str(line).map_err(|e| format!("status was unreadable: {e}"))?;
    let agents = raw
        .agents
        .into_iter()
        .filter(|a| matches!(a.id.as_str(), "codex" | "antigravity" | "claude"))
        .map(|a| {
            let (name, role) = describe(&a.id);
            let state = if KNOWN_STATES.contains(&a.state.as_str()) { a.state } else { "unknown".into() };
            let story = a.story.filter(|s| !s.trim().is_empty()).map(|s| s.chars().take(120).collect());
            Agent { id: a.id, name: name.into(), role: role.into(), state, story, usage: vec![] }
        })
        .collect();
    let workers = raw.workers.into_iter().filter(|w| crate::actions::WORKERS.contains(&w.id.as_str())).collect();
    Ok(Snapshot {
        computer: computer.into(),
        source: source.into(),
        checked_at: raw.checked_at,
        agents,
        workers,
        can_start_stop: crate::actions::can_start_stop(),
        problem: None,
        watchdog: Default::default(),
    })
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "This computer".into())
}

/// Made-up agents for trying the app anywhere. The buttons change this state.
#[derive(Debug, Clone)]
pub struct DemoState {
    pub story_team: Worker,
    pub claude: Worker,
}

impl Default for DemoState {
    fn default() -> Self {
        let worker = |id: &str, paused: bool| Worker { id: id.into(), installed: true, running: true, paused, boost_until: None };
        DemoState { story_team: worker("story-team", false), claude: worker("claude", true) }
    }
}

pub fn demo_from(state: &DemoState) -> Snapshot {
    let make = |id: &str, worker: &Worker, busy: Option<&str>| {
        let (name, role) = describe(id);
        let state = if !worker.running { "offline" } else if worker.paused { "paused" } else if busy.is_some() { "working" } else { "idle" };
        Agent {
            id: id.into(),
            name: name.into(),
            role: role.into(),
            state: state.into(),
            story: if state == "working" { busy.map(Into::into) } else { None },
            usage: vec![crate::usage::UsageLine {
                label: "Week".into(),
                left_percent: 64,
                resets_at: Some(now() + 3.0 * 86400.0),
                resets_text: None,
            }],
        }
    };
    Snapshot {
        computer: "Demo computer".into(),
        source: "demo".into(),
        checked_at: now(),
        agents: vec![
            make("codex", &state.story_team, Some("Add a search box to the trips list")),
            make("antigravity", &state.story_team, None),
            make("claude", &state.claude, None),
        ],
        workers: vec![state.story_team.clone(), state.claude.clone()],
        can_start_stop: true,
        problem: None,
        watchdog: Default::default(),
    }
}

#[cfg(test)]
pub fn demo() -> Snapshot {
    demo_from(&DemoState::default())
}

pub fn demo_mode() -> bool {
    std::env::var("AGENT_APP_DEMO").map(|v| v == "1").unwrap_or(false)
}

fn offline(problem: String, source: &str) -> Snapshot {
    let agents = ["codex", "antigravity", "claude"]
        .iter()
        .map(|id| {
            let (name, role) = describe(id);
            Agent { id: (*id).into(), name: name.into(), role: role.into(), state: "unknown".into(), story: None, usage: vec![] }
        })
        .collect();
    Snapshot {
        computer: computer_name(),
        source: source.into(),
        checked_at: now(),
        agents,
        workers: vec![],
        can_start_stop: false,
        problem: Some(problem),
        watchdog: Default::default(),
    }
}

/// Builds a command that runs where the agents live: inside Ubuntu on Windows,
/// directly elsewhere. `program` and `args` are always fixed strings from this app.
pub fn agent_side_command(program: &str, args: &[&str]) -> Command {
    if cfg!(target_os = "windows") {
        let mut command = Command::new("wsl.exe");
        command.arg("-e").arg(program).args(args);
        hide_console(&mut command);
        command
    } else {
        let mut command = Command::new(program);
        command.args(args);
        command
    }
}

#[allow(unused_variables)]
pub fn hide_console(command: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // no flashing console window
    }
}

fn reader_command() -> (Command, &'static str) {
    let source = if cfg!(target_os = "windows") { "ubuntu-on-windows" } else { "this-computer" };
    (agent_side_command("python3", &["-c", READER]), source)
}

pub fn snapshot() -> Snapshot {
    let (mut command, source) = reader_command();
    match command.output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let mut snap = parse(&text, &computer_name(), source).unwrap_or_else(|e| offline(e, source));
            for agent in &mut snap.agents {
                agent.usage = crate::usage::for_agent(&agent.id);
            }
            snap.watchdog = crate::usage::watch();
            snap
        }
        Ok(out) => offline(format!("the status check failed (exit {})", out.status.code().unwrap_or(-1)), source),
        Err(e) => offline(format!("couldn't run the status check: {e}"), source),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_normal_status() {
        let out = r#"{"checked_at": 10.0, "agents": [
            {"id": "codex", "state": "working", "story": "story-1: Do a thing"},
            {"id": "antigravity", "state": "idle", "story": null},
            {"id": "claude", "state": "paused", "story": null}]}"#
            .replace('\n', " ");
        let snap = parse(&out, "PC", "ubuntu-on-windows").unwrap();
        assert_eq!(snap.agents.len(), 3);
        assert_eq!(snap.agents[0].name, "Codex");
        assert_eq!(snap.agents[0].story.as_deref(), Some("story-1: Do a thing"));
        assert_eq!(snap.agents[2].state, "paused");
        assert!(snap.problem.is_none());
    }

    #[test]
    fn ignores_noise_before_the_status_line() {
        let out = "warning: something\n{\"checked_at\": 1, \"agents\": []}\n";
        assert!(parse(out, "PC", "x").unwrap().agents.is_empty());
    }

    #[test]
    fn unknown_states_and_agents_are_made_safe() {
        let out = r#"{"checked_at": 1, "agents": [{"id": "codex", "state": "exploding", "story": "  "}, {"id": "mystery", "state": "idle", "story": null}]}"#;
        let snap = parse(out, "PC", "x").unwrap();
        assert_eq!(snap.agents.len(), 1);
        assert_eq!(snap.agents[0].state, "unknown");
        assert_eq!(snap.agents[0].story, None);
    }

    #[test]
    fn garbage_is_an_error_not_a_crash() {
        assert!(parse("not json", "PC", "x").is_err());
    }

    #[test]
    fn reads_workers_and_drops_unknown_ones() {
        let out = r#"{"checked_at": 1, "agents": [], "workers": [
            {"id": "story-team", "installed": true, "running": true, "paused": false, "boost_until": 99.0},
            {"id": "stranger", "installed": true, "running": true, "paused": false, "boost_until": null}]}"#
            .replace('\n', " ");
        let snap = parse(&out, "PC", "x").unwrap();
        assert_eq!(snap.workers.len(), 1);
        assert_eq!(snap.workers[0].boost_until, Some(99.0));
    }

    #[test]
    fn demo_pause_shows_on_both_story_agents() {
        let mut state = DemoState::default();
        state.story_team.paused = true;
        let snap = demo_from(&state);
        assert_eq!(snap.agents[0].state, "paused");
        assert_eq!(snap.agents[1].state, "paused");
        assert_eq!(snap.agents[0].story, None);
    }

    #[test]
    fn demo_has_all_three_agents() {
        let ids: Vec<_> = demo().agents.into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["codex", "antigravity", "claude"]);
    }
}
