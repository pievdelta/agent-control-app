//! Shared notes: chats leave them on the front desk, and the app copies them to the folder
//! the agents read before each story, so context from any chat reaches every agent.

use crate::agents;
use serde_json::Value;
use std::io::Write;
use std::process::Stdio;

const SCRIPT: &str = include_str!("../scripts/notes.py");

/// Writes the notes where the agents read them. The notes go on stdin, since they can be far
/// longer than a Windows command line allows.
pub fn save(notes: &[Value]) -> Result<(), String> {
    let payload = serde_json::to_vec(notes).map_err(|e| e.to_string())?;
    let mut child = agents::agent_side_command("python3", &["-c", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("couldn't save the shared notes: {e}"))?;
    child.stdin.take().ok_or("no input for the notes helper")?.write_all(&payload).map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("couldn't save the shared notes: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_helper_is_built_in() {
        assert!(super::SCRIPT.contains("shared-notes.md"));
    }
}
