//! How much of each agent's plan is left. The readout runs where the agents live every
//! ten minutes (it uses no model time) and the latest answer is kept here for the status.

use crate::agents;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

const SCRIPT: &str = include_str!("../scripts/usage.py");
const EVERY: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UsageLine {
    pub label: String,
    pub left_percent: u8,
    #[serde(default)]
    pub resets_at: Option<f64>,
    #[serde(default)]
    pub resets_text: Option<String>,
}

static LATEST: Mutex<Option<HashMap<String, Vec<UsageLine>>>> = Mutex::new(None);

/// Reads the script's answer, keeping only known agents and sane values.
pub fn parse(output: &str) -> Option<HashMap<String, Vec<UsageLine>>> {
    let line = output.lines().rev().find(|l| l.trim_start().starts_with('{'))?;
    let raw: HashMap<String, Vec<UsageLine>> = serde_json::from_str(line).ok()?;
    Some(
        raw.into_iter()
            .filter(|(id, _)| matches!(id.as_str(), "codex" | "antigravity" | "claude"))
            .map(|(id, lines)| {
                let lines = lines
                    .into_iter()
                    .take(6)
                    .map(|mut l| {
                        l.label = l.label.chars().take(40).collect();
                        l.left_percent = l.left_percent.min(100);
                        l.resets_text = l.resets_text.map(|t| t.chars().take(60).collect());
                        l
                    })
                    .collect();
                (id, lines)
            })
            .collect(),
    )
}

pub fn for_agent(id: &str) -> Vec<UsageLine> {
    LATEST.lock().ok().and_then(|m| m.as_ref().and_then(|m| m.get(id).cloned())).unwrap_or_default()
}

fn refresh() {
    let Ok(out) = agents::agent_side_command("python3", &["-c", SCRIPT]).output() else { return };
    if let Some(parsed) = parse(&String::from_utf8_lossy(&out.stdout)) {
        if let Ok(mut latest) = LATEST.lock() {
            *latest = Some(parsed);
        }
    }
}

/// Runs forever in the background.
pub fn run_forever() {
    if agents::demo_mode() {
        return;
    }
    loop {
        refresh();
        std::thread::sleep(EVERY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_known_agents_and_sane_values() {
        let text = r#"noise
{"codex": [{"label": "Week", "left_percent": 73, "resets_at": 1798323333}], "other": [{"label": "x", "left_percent": 5}], "claude": [{"label": "Week", "left_percent": 54, "resets_text": "Dec 23, 12pm"}]}"#;
        let parsed = parse(text).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed["codex"][0].left_percent, 73);
        assert_eq!(parsed["claude"][0].resets_text.as_deref(), Some("Dec 23, 12pm"));
        assert!(parse("garbage").is_none());
    }
}
