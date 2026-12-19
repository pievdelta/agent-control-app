//! The fixed list of things the app can do to the agents. Nothing outside this list
//! can run: the window, and later the AI chats, can only pick from it.

use crate::agents::{self, DemoState};
use std::process::Command;

pub const WORKERS: [&str; 2] = ["story-team", "claude"];
pub const ACTIONS: [&str; 6] = ["pause", "resume", "boost-on", "boost-off", "start", "stop"];
pub const BOOST_HOURS: &str = "4";

struct WorkerInfo {
    program: &'static str,
    scheduled_task: &'static str,
}

fn info(worker: &str) -> Option<WorkerInfo> {
    match worker {
        "story-team" => Some(WorkerInfo { program: ".local/bin/dreamline-agent", scheduled_task: "Dreamline Development Agent" }),
        "claude" => Some(WorkerInfo { program: ".local/bin/claude-agent", scheduled_task: "Claude Agent" }),
        _ => None,
    }
}

/// Starting and stopping uses Windows Task Scheduler for now. On macOS and Linux the
/// app will start the agents itself in a later step.
pub fn can_start_stop() -> bool {
    cfg!(target_os = "windows")
}

fn agent_args(action: &str) -> Option<Vec<&'static str>> {
    match action {
        "pause" => Some(vec!["pause"]),
        "resume" => Some(vec!["resume"]),
        "boost-on" => Some(vec!["boost", BOOST_HOURS]),
        "boost-off" => Some(vec!["boost", "off"]),
        _ => None,
    }
}

fn run(mut command: Command) -> Result<String, String> {
    let out = command.output().map_err(|e| format!("couldn't run it: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() {
        Ok(if text.is_empty() { "Done.".into() } else { text })
    } else {
        let error = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if error.is_empty() { text } else { error })
    }
}

/// Checks a request against the fixed lists before anything runs.
pub fn validate(worker: &str, action: &str) -> Result<(), String> {
    if !WORKERS.contains(&worker) {
        return Err(format!("unknown worker: {worker}"));
    }
    if !ACTIONS.contains(&action) {
        return Err(format!("unknown action: {action}"));
    }
    Ok(())
}

pub fn perform(worker: &str, action: &str) -> Result<String, String> {
    validate(worker, action)?;
    let info = info(worker).ok_or("unknown worker")?;
    if let Some(args) = agent_args(action) {
        // The agents' own commands, run in the home folder where they're installed.
        let mut full = vec!["-c", "cd \"$HOME\" && exec \"$0\" \"$@\"", info.program];
        full.extend(args);
        return run(agents::agent_side_command("sh", &full));
    }
    if !can_start_stop() {
        return Err("Starting and stopping from the app comes in a later step on this computer.".into());
    }
    let verb = if action == "start" { "Start-ScheduledTask" } else { "Stop-ScheduledTask" };
    let script = format!("$ErrorActionPreference='Stop'; {verb} -TaskName '{}'", info.scheduled_task);
    let mut command = Command::new("powershell.exe");
    command.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    agents::hide_console(&mut command);
    run(command).map(|_| if action == "start" { "Started.".into() } else { "Stopped.".into() })
}

pub fn perform_demo(state: &mut DemoState, worker: &str, action: &str) -> Result<String, String> {
    validate(worker, action)?;
    let target = if worker == "story-team" { &mut state.story_team } else { &mut state.claude };
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    match action {
        "pause" => target.paused = true,
        "resume" => target.paused = false,
        "boost-on" => target.boost_until = Some(now + 4.0 * 3600.0),
        "boost-off" => target.boost_until = None,
        "start" => target.running = true,
        "stop" => target.running = false,
        _ => unreachable!(),
    }
    Ok("Done (demo).".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_actions_run() {
        assert!(validate("story-team", "pause").is_ok());
        assert!(validate("story-team", "rm -rf").is_err());
        assert!(validate("someone-else", "pause").is_err());
    }

    #[test]
    fn every_agent_action_has_fixed_arguments() {
        for action in ["pause", "resume", "boost-on", "boost-off"] {
            assert!(agent_args(action).is_some(), "{action}");
        }
        assert!(agent_args("start").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn runs_the_agents_own_command_and_reports_errors() {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::temp_dir().join(format!("agent-app-test-{}", std::process::id()));
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let script = bin.join("dreamline-agent");
        std::fs::write(&script, "#!/bin/sh\nif [ \"$1\" = resume ]; then echo 'pass a dry run before resuming' >&2; exit 1; fi\necho \"args:$*\"\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::env::set_var("HOME", &home);
        assert_eq!(perform("story-team", "boost-on").unwrap(), "args:boost 4");
        assert_eq!(perform("story-team", "resume").unwrap_err(), "pass a dry run before resuming");
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn demo_actions_change_the_demo() {
        let mut state = DemoState::default();
        perform_demo(&mut state, "story-team", "pause").unwrap();
        assert!(state.story_team.paused);
        perform_demo(&mut state, "claude", "boost-on").unwrap();
        assert!(state.claude.boost_until.is_some());
        perform_demo(&mut state, "claude", "stop").unwrap();
        assert!(!state.claude.running);
    }
}
