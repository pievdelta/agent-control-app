//! Updates an agent program to its newest version, the same way the one-line
//! install command in Ubuntu does today, but without interrupting a story:
//! pause, wait for the story in progress to be saved, update, then carry on.

use crate::{actions, agents};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const WAIT_LIMIT: Duration = Duration::from_secs(45 * 60);
const POLL: Duration = Duration::from_secs(15);

/// The installer each worker uses, inside the repository the agents come from.
pub fn installer(worker: &str) -> Option<&'static str> {
    match worker {
        "story-team" => Some("automation/install-windows-agent.sh"),
        "claude" => Some("automation/install-claude-agent.sh"),
        _ => None,
    }
}

/// Updating runs the agents' own installers, which are made for Ubuntu on Windows.
pub fn can_update() -> bool {
    cfg!(target_os = "windows")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpdateSettings {
    /// The GitHub repository the agents are installed from, as owner/name.
    pub repo: String,
}

pub fn valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let ok = |p: Option<&str>| {
        p.map(|s| !s.is_empty() && s.len() <= 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) && !s.starts_with('.'))
            .unwrap_or(false)
    };
    ok(parts.next()) && ok(parts.next()) && parts.next().is_none()
}

/// Finds the repository named in the update command that the agents' installer
/// leaves behind, so the person only has to confirm it.
pub fn find_repo_in_readme(text: &str) -> Option<String> {
    let marker = "gh repo clone ";
    text.lines().filter_map(|line| line.find(marker).map(|at| &line[at + marker.len()..])).find_map(|rest| {
        let candidate: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
        valid_repo(&candidate).then_some(candidate)
    })
}

pub fn settings_path(config_dir: PathBuf) -> PathBuf {
    config_dir.join("update.json")
}

pub fn load(path: &PathBuf) -> Option<UpdateSettings> {
    let settings: UpdateSettings = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    valid_repo(&settings.repo).then_some(settings)
}

pub fn save(path: &PathBuf, settings: &UpdateSettings) -> Result<(), String> {
    if !valid_repo(&settings.repo) {
        return Err("that doesn't look like owner/name".into());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, serde_json::to_string_pretty(settings).unwrap()).map_err(|e| e.to_string())
}

pub fn detect_repo() -> Option<String> {
    let out = agents::agent_side_command("sh", &["-c", "cat \"$HOME/.local/state/dreamline-agent/README.md\""]).output().ok()?;
    find_repo_in_readme(&String::from_utf8_lossy(&out.stdout))
}

fn worker_busy(worker: &str) -> bool {
    let snapshot = agents::snapshot();
    let members: &[&str] = if worker == "story-team" { &["codex", "antigravity"] } else { &["claude"] };
    snapshot.agents.iter().any(|a| members.contains(&a.id.as_str()) && a.state == "working")
}

fn was_paused(worker: &str) -> bool {
    agents::snapshot().workers.iter().any(|w| w.id == worker && w.paused)
}

/// Runs the whole update. `progress` receives plain-language steps for the window.
pub fn run(worker: &str, settings: &UpdateSettings, progress: impl Fn(&str)) -> Result<String, String> {
    let installer = installer(worker).ok_or("unknown worker")?;
    if !valid_repo(&settings.repo) {
        return Err("the update source isn't set".into());
    }
    if !can_update() {
        return Err("Updating from the app works on Windows for now.".into());
    }
    let paused_before = was_paused(worker);
    progress("Pausing so nothing new starts…");
    actions::perform(worker, "pause")?;
    let started = Instant::now();
    while worker_busy(worker) {
        if started.elapsed() > WAIT_LIMIT {
            return Err("the story in progress didn't finish within 45 minutes, so I left things paused and didn't update".into());
        }
        progress("Waiting for the story in progress to be saved…");
        std::thread::sleep(POLL);
    }
    progress("Downloading the newest version and installing it. This can take a few minutes…");
    let script = "set -e; dir=$(mktemp -d); trap 'rm -rf \"$dir\"' EXIT; \
                  gh repo clone \"$1\" \"$dir/repo\" -- --depth 1 --branch main >/dev/null; \
                  bash \"$dir/repo/$2\"";
    let out = agents::agent_side_command("bash", &["-c", script, "update", &settings.repo, installer])
        .output()
        .map_err(|e| format!("couldn't start the update: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    if !out.status.success() {
        let tail: Vec<&str> = text.lines().rev().take(3).collect();
        let reason = tail.into_iter().rev().collect::<Vec<_>>().join(" ");
        return Err(format!("the update didn't finish, so the agents stay paused. It said: {reason}"));
    }
    if !paused_before {
        progress("Turning the agents back on…");
        actions::perform(worker, "resume")?;
    }
    Ok(if paused_before { "Updated. They were paused before, so they stay paused.".into() } else { "Updated and running again.".into() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_repo_in_the_install_note() {
        let note = "Paste this:\n(runner_update=$(mktemp -d) && gh repo clone someone/Agents \"$runner_update/repo\" -- --depth 1)";
        assert_eq!(find_repo_in_readme(note).as_deref(), Some("someone/Agents"));
        assert_eq!(find_repo_in_readme("nothing here"), None);
        assert_eq!(find_repo_in_readme("gh repo clone bad;rm -rf /"), None);
    }

    #[test]
    fn only_plain_owner_and_name_are_allowed() {
        assert!(valid_repo("someone/agents-2"));
        assert!(!valid_repo("someone"));
        assert!(!valid_repo("a/b/c"));
        assert!(!valid_repo("someone/$(evil)"));
        assert!(!valid_repo("../etc"));
    }

    #[test]
    fn settings_round_trip() {
        let path = std::env::temp_dir().join(format!("update-test-{}/update.json", std::process::id()));
        save(&path, &UpdateSettings { repo: "someone/agents".into() }).unwrap();
        assert_eq!(load(&path).unwrap().repo, "someone/agents");
        assert!(save(&path, &UpdateSettings { repo: "nope".into() }).is_err());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn each_worker_has_its_installer() {
        assert!(installer("story-team").is_some());
        assert!(installer("claude").is_some());
        assert!(installer("other").is_none());
    }
}
