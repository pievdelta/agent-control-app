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
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Snapshot {
    pub computer: String,
    pub source: String,
    pub checked_at: f64,
    pub agents: Vec<Agent>,
    pub problem: Option<String>,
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
            Agent { id: a.id, name: name.into(), role: role.into(), state, story }
        })
        .collect();
    Ok(Snapshot { computer: computer.into(), source: source.into(), checked_at: raw.checked_at, agents, problem: None })
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "This computer".into())
}

pub fn demo() -> Snapshot {
    let make = |id: &str, state: &str, story: Option<&str>| {
        let (name, role) = describe(id);
        Agent { id: id.into(), name: name.into(), role: role.into(), state: state.into(), story: story.map(Into::into) }
    };
    Snapshot {
        computer: "Demo computer".into(),
        source: "demo".into(),
        checked_at: now(),
        agents: vec![
            make("codex", "working", Some("Add a search box to the trips list")),
            make("antigravity", "idle", None),
            make("claude", "paused", None),
        ],
        problem: None,
    }
}

fn offline(problem: String, source: &str) -> Snapshot {
    let agents = ["codex", "antigravity", "claude"]
        .iter()
        .map(|id| {
            let (name, role) = describe(id);
            Agent { id: (*id).into(), name: name.into(), role: role.into(), state: "unknown".into(), story: None }
        })
        .collect();
    Snapshot { computer: computer_name(), source: source.into(), checked_at: now(), agents, problem: Some(problem) }
}

fn reader_command() -> (Command, &'static str) {
    if cfg!(target_os = "windows") {
        let mut command = Command::new("wsl.exe");
        command.args(["-e", "python3", "-c", READER]);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // no flashing console window
        }
        (command, "ubuntu-on-windows")
    } else {
        let mut command = Command::new("python3");
        command.args(["-c", READER]);
        (command, "this-computer")
    }
}

pub fn snapshot() -> Snapshot {
    if std::env::var("AGENT_APP_DEMO").map(|v| v == "1").unwrap_or(false) {
        return demo();
    }
    let (mut command, source) = reader_command();
    match command.output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            parse(&text, &computer_name(), source).unwrap_or_else(|e| offline(e, source))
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
    fn demo_has_all_three_agents() {
        let ids: Vec<_> = demo().agents.into_iter().map(|a| a.id).collect();
        assert_eq!(ids, ["codex", "antigravity", "claude"]);
    }
}
