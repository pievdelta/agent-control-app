//! The Projects screen: which repositories the agents work on.
//!
//! For now the Claude agent's list is the one that can change. Codex and Antigravity
//! are built around one repository and show it read-only.

use crate::agents;
use serde::{Deserialize, Serialize};

const SCRIPT: &str = include_str!("../scripts/projects.py");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ClaudeProjects {
    pub installed: bool,
    #[serde(default)]
    pub supported: bool,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub defaults: Vec<String>,
    #[serde(default)]
    pub chosen: Option<Vec<String>>,
    #[serde(default)]
    pub available: Vec<String>,
}

pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && name.len() <= 100
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

fn last_json_line(text: &str) -> Option<&str> {
    text.lines().rev().find(|l| l.trim_start().starts_with('{'))
}

pub fn read() -> Result<ClaudeProjects, String> {
    let out = agents::agent_side_command("python3", &["-c", SCRIPT, "read"]).output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = last_json_line(&text).ok_or_else(|| String::from_utf8_lossy(&out.stderr).trim().to_string())?;
    serde_json::from_str(line).map_err(|e| format!("couldn't read the project list: {e}"))
}

pub fn save(names: &[String]) -> Result<Vec<String>, String> {
    if names.len() > 30 {
        return Err("choose at most 30 repositories".into());
    }
    if let Some(bad) = names.iter().find(|n| !valid_name(n)) {
        return Err(format!("{bad} isn't a repository name"));
    }
    let payload = serde_json::to_string(names).unwrap();
    let out = agents::agent_side_command("python3", &["-c", SCRIPT, "write", &payload]).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    #[derive(Deserialize)]
    struct Saved {
        saved: Vec<String>,
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let saved: Saved = serde_json::from_str(last_json_line(&text).ok_or("no answer")?).map_err(|e| e.to_string())?;
    Ok(saved.saved)
}

pub fn demo() -> ClaudeProjects {
    ClaudeProjects {
        installed: true,
        supported: true,
        owner: "someone".into(),
        defaults: vec!["travel-site".into(), "car-compare".into()],
        chosen: None,
        available: vec!["car-compare".into(), "family-dashboard".into(), "road-trips".into(), "travel-site".into()],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_plain() {
        assert!(valid_name("SpecCar"));
        assert!(valid_name("family-dashboard.v2"));
        assert!(!valid_name("../etc"));
        assert!(!valid_name("a b"));
        assert!(!valid_name(""));
        assert!(!valid_name("-x"));
    }

    #[test]
    fn reads_the_script_answer() {
        let line = r#"{"installed": true, "supported": false, "owner": "o", "defaults": ["A"], "chosen": null, "available": ["A", "B"]}"#;
        let parsed: ClaudeProjects = serde_json::from_str(last_json_line(&format!("noise\n{line}")).unwrap()).unwrap();
        assert!(!parsed.supported);
        assert_eq!(parsed.available.len(), 2);
        let missing: ClaudeProjects = serde_json::from_str(r#"{"installed": false}"#).unwrap();
        assert!(!missing.installed);
    }

    #[test]
    fn save_refuses_bad_names_before_running_anything() {
        assert!(save(&["ok".into(), "no/slash".into()]).is_err());
        assert!(save(&vec!["a".to_string(); 31]).is_err());
    }
}
