//! How much of each agent's plan is left. The readout runs where the agents live every
//! ten minutes (it uses no model time) and the latest answer is kept here for the status.

use crate::agents;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

const SCRIPT: &str = include_str!("../scripts/usage.py");
const WATCHDOG: &str = include_str!("../scripts/watchdog.py");
/// Restart a stopped agent program at most this often.
const RESTART_EVERY: Duration = Duration::from_secs(30 * 60);
const EVERY: Duration = Duration::from_secs(10 * 60);
/// Owner: when a weekly limit resets within 15 hours (three 5-hour windows) and there is
/// usage left, work constantly instead of leaving it unused.
const CONSTANT_BEFORE_RESET_SECS: f64 = 15.0 * 3600.0;
const WORTH_USING_PERCENT: u8 = 5;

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
static WATCH: Mutex<Option<HashMap<String, Watch>>> = Mutex::new(None);
static LAST_RESTART: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// What the watchdog found for one worker: is it idle with work and usage left, and why.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Watch {
    pub stuck: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub since: Option<f64>,
    #[serde(default)]
    pub recover: Option<String>,
}

pub fn parse_watch(output: &str) -> Option<HashMap<String, Watch>> {
    let line = output.lines().rev().find(|l| l.trim_start().starts_with('{'))?;
    let raw: HashMap<String, Watch> = serde_json::from_str(line).ok()?;
    Some(
        raw.into_iter()
            .filter(|(id, _)| crate::actions::WORKERS.contains(&id.as_str()))
            .map(|(id, mut w)| {
                w.reason = w.reason.map(|t| t.chars().take(200).collect());
                w.detail = w.detail.map(|t| t.chars().take(600).collect());
                (id, w)
            })
            .collect(),
    )
}

pub fn watch() -> HashMap<String, Watch> {
    WATCH.lock().ok().and_then(|m| m.clone()).unwrap_or_default()
}

/// Runs the watchdog with the latest usage and does the one recovery that is always safe:
/// starting an agent program that should be running but isn't.
fn watchdog(usage: &HashMap<String, Vec<UsageLine>>) {
    use std::io::Write;
    use std::process::Stdio;
    let Ok(mut child) = agents::agent_side_command("python3", &["-c", WATCHDOG])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut input) = child.stdin.take() {
        let _ = input.write_all(serde_json::to_string(usage).unwrap_or_default().as_bytes());
    }
    let Ok(out) = child.wait_with_output() else { return };
    let Some(found) = parse_watch(&String::from_utf8_lossy(&out.stdout)) else { return };
    for (worker, info) in &found {
        if info.recover.as_deref() == Some("start") && crate::actions::can_start_stop() {
            let mut last = LAST_RESTART.lock().unwrap_or_else(|e| e.into_inner());
            if last.map(|t| t.elapsed() >= RESTART_EVERY).unwrap_or(true) {
                *last = Some(std::time::Instant::now());
                let _ = crate::actions::perform(worker, "start");
            }
        }
    }
    if let Ok(mut latest) = WATCH.lock() {
        *latest = Some(found);
    }
}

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

/// True when one of these weekly limits resets soon with usage still left. Antigravity's
/// Claude/GPT pool isn't what its stories use, so only its Gemini week counts.
pub fn use_it_up(lines: &[UsageLine], now: f64) -> bool {
    lines.iter().any(|l| {
        let label = l.label.to_ascii_lowercase();
        label.ends_with("week")
            && !label.starts_with("claude/gpt")
            && l.left_percent >= WORTH_USING_PERCENT
            && l.resets_at.map(|r| r > now && r - now <= CONSTANT_BEFORE_RESET_SECS).unwrap_or(false)
    })
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// Keeps an agent working constantly while its usage would otherwise expire unused. Codex
/// and Antigravity share one program, so the story team gets constant mode per agent: only
/// the agent near its reset works between the hourly cycles, and the other's usage is left
/// alone. It only turns things on, never off, and never shortens a longer boost.
fn constant_mode(usage: &HashMap<String, Vec<UsageLine>>) {
    let now = now();
    let snapshot = agents::snapshot();
    for worker in snapshot.workers.iter().filter(|w| w.installed && !w.paused) {
        match worker.id.as_str() {
            "story-team" => {
                for engine in ["codex", "antigravity"] {
                    if use_it_up(&usage.get(engine).cloned().unwrap_or_default(), now) {
                        // The agent's own command extends, never shortens, and logs only changes.
                        let _ = agents::agent_side_command(
                            "sh",
                            &["-c", "cd \"$HOME\" && exec \"$0\" \"$@\"", ".local/bin/dreamline-agent", "boost-engine", engine, "4"],
                        )
                        .output();
                    }
                }
            }
            "claude" => {
                let boosted_for = worker.boost_until.map(|u| u - now).unwrap_or(0.0);
                if use_it_up(&usage.get("claude").cloned().unwrap_or_default(), now) && boosted_for < 3600.0 {
                    let _ = crate::actions::perform("claude", "boost-on");
                }
            }
            _ => {}
        }
    }
}

fn refresh() {
    let Ok(out) = agents::agent_side_command("python3", &["-c", SCRIPT]).output() else { return };
    if let Some(parsed) = parse(&String::from_utf8_lossy(&out.stdout)) {
        constant_mode(&parsed);
        watchdog(&parsed);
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

    #[test]
    fn reads_the_watchdog() {
        let found = parse_watch(r#"{"story-team": {"stuck": true, "reason": "can't read the story list", "recover": null}, "nope": {"stuck": true}}"#).unwrap();
        assert_eq!(found.len(), 1);
        assert!(found["story-team"].stuck);
        assert_eq!(found["story-team"].reason.as_deref(), Some("can't read the story list"));
    }

    fn week(label: &str, left: u8, resets_in: Option<f64>) -> UsageLine {
        UsageLine { label: label.into(), left_percent: left, resets_at: resets_in.map(|s| 1000.0 + s), resets_text: None }
    }

    #[test]
    fn constant_mode_only_in_the_last_fifteen_hours_with_usage_left() {
        let h = 3600.0;
        assert!(use_it_up(&[week("Week", 40, Some(14.0 * h))], 1000.0));
        assert!(!use_it_up(&[week("Week", 40, Some(16.0 * h))], 1000.0));
        assert!(!use_it_up(&[week("Week", 3, Some(2.0 * h))], 1000.0));
        assert!(!use_it_up(&[week("5-hour", 90, Some(1.0 * h))], 1000.0));
        assert!(!use_it_up(&[week("Week", 40, None)], 1000.0));
        assert!(use_it_up(&[week("Gemini week", 38, Some(10.0 * h))], 1000.0));
        assert!(!use_it_up(&[week("Claude/GPT week", 50, Some(10.0 * h))], 1000.0));
    }
}
