//! Chat control: the app checks in with the front desk (a small web service the owner runs on
//! Cloudflare) and picks up requests that AI chats left there. The app only ever calls out, so
//! nothing on this computer is opened to the internet. Requests can only name things on the
//! fixed lists in `actions`, `update` and `projects`.

use crate::{actions, agents, notes, projects, update};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SNAPSHOT_EVERY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Settings {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Pairing {
    pub user_code: String,
    pub verify_url: String,
    #[serde(skip)]
    device_code: String,
    #[serde(skip)]
    interval: u64,
    #[serde(skip)]
    expires: Instant,
}

#[derive(Debug, Clone, Serialize)]
pub struct Info {
    pub url: Option<String>,
    pub connected: bool,
    pub last_check_in_secs: Option<u64>,
    pub problem: Option<String>,
    pub pairing: Option<Pairing>,
    pub working_on: usize,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Job {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub repos: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Action(&'static str, String),
    Update(&'static str),
    ReadProjects,
    SetProjects(Vec<String>),
}

#[derive(Debug, Clone, Serialize)]
struct JobResult {
    id: String,
    ok: bool,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Default)]
struct State {
    settings: Settings,
    pairing: Option<Pairing>,
    last_ok: Option<Instant>,
    problem: Option<String>,
    results: Vec<JobResult>,
    working_on: usize,
}

#[derive(Clone)]
pub struct FrontDesk {
    state: Arc<Mutex<State>>,
    settings_path: PathBuf,
    config_dir: PathBuf,
    version: String,
}

/// Checks and tidies a front desk address. Only https is accepted, except on this computer for testing.
pub fn clean_url(input: &str) -> Result<String, String> {
    let text = input.trim().trim_end_matches('/');
    let rest = if let Some(rest) = text.strip_prefix("https://") {
        rest
    } else if let Some(rest) = text.strip_prefix("http://") {
        let host = rest.split([':', '/']).next().unwrap_or("");
        if host != "localhost" && host != "127.0.0.1" {
            return Err("The address has to start with https://".into());
        }
        rest
    } else {
        return Err("The address has to start with https://".into());
    };
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() || rest.contains(['?', '#', '@', ' ']) || rest.contains('/') {
        return Err("Paste only the front desk's address, like https://agent-control-front-desk.example.workers.dev".into());
    }
    if !host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c)) {
        return Err("That address has characters that can't be in a web address.".into());
    }
    Ok(text.to_ascii_lowercase())
}

fn workers_for(target: Option<&str>) -> Result<Vec<&'static str>, String> {
    match target {
        Some("story-team") => Ok(vec!["story-team"]),
        Some("claude") => Ok(vec!["claude"]),
        Some("all") => Ok(vec!["story-team", "claude"]),
        _ => Err("unknown agent group".into()),
    }
}

/// Turns a request from the front desk into steps from the fixed lists, or refuses it.
pub fn plan(job: &Job) -> Result<Vec<Step>, String> {
    match job.kind.as_str() {
        "action" => {
            let action = job.action.clone().unwrap_or_default();
            if !actions::ACTIONS.contains(&action.as_str()) {
                return Err(format!("unknown action: {action}"));
            }
            let workers = workers_for(job.target.as_deref())?;
            if workers.len() > 1 && (action == "start" || action == "stop") {
                return Err("start and stop work on one agent group at a time".into());
            }
            Ok(workers.into_iter().map(|w| Step::Action(w, action.clone())).collect())
        }
        "update" => Ok(workers_for(job.target.as_deref())?.into_iter().map(Step::Update).collect()),
        "read-projects" => Ok(vec![Step::ReadProjects]),
        "set-projects" => {
            let repos = job.repos.clone().unwrap_or_default();
            if repos.is_empty() || repos.len() > 30 || !repos.iter().all(|r| projects::valid_name(r)) {
                return Err("that project list isn't valid".into());
            }
            Ok(vec![Step::SetProjects(repos)])
        }
        other => Err(format!("unknown request: {other}")),
    }
}

fn group_name(worker: &str) -> &'static str {
    if worker == "claude" { "Claude agent" } else { "Story team" }
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "This computer".into())
        .chars()
        .take(60)
        .collect()
}

impl FrontDesk {
    pub fn new(config_dir: PathBuf, version: String) -> Self {
        let settings_path = config_dir.join("front-desk.json");
        let settings = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        FrontDesk {
            state: Arc::new(Mutex::new(State { settings, ..Default::default() })),
            settings_path,
            config_dir,
            version,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, settings: &Settings) -> Result<(), String> {
        if let Some(dir) = self.settings_path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
        std::fs::write(&self.settings_path, text).map_err(|e| format!("couldn't save the settings: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.settings_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    pub fn info(&self) -> Info {
        let state = self.lock();
        Info {
            url: state.settings.url.clone(),
            connected: state.settings.token.is_some(),
            last_check_in_secs: state.last_ok.map(|t| t.elapsed().as_secs()),
            problem: state.problem.clone(),
            pairing: state.pairing.clone().filter(|p| p.expires > Instant::now()),
            working_on: state.working_on,
        }
    }

    /// The pairing page to open in a browser, if a pairing is under way.
    pub fn pairing_page(&self) -> Option<String> {
        self.lock().pairing.as_ref().map(|p| p.verify_url.clone())
    }

    pub fn set_url(&self, input: &str) -> Result<String, String> {
        let url = clean_url(input)?;
        let mut state = self.lock();
        let mut settings = state.settings.clone();
        if settings.url.as_deref() != Some(url.as_str()) {
            // A new address needs a new connection.
            settings.token = None;
            state.pairing = None;
        }
        settings.url = Some(url.clone());
        self.save(&settings)?;
        state.settings = settings;
        state.problem = None;
        Ok(url)
    }

    pub fn disconnect(&self) -> Result<(), String> {
        let (url, token) = {
            let state = self.lock();
            (state.settings.url.clone(), state.settings.token.clone())
        };
        if let (Some(url), Some(token)) = (url, token) {
            // Tell the front desk too, so a copied key can't be used. Best effort.
            let _ = http().post(&format!("{url}/app/disconnect")).set("Authorization", &format!("Bearer {token}")).send_json(json!({}));
        }
        let mut state = self.lock();
        let mut settings = state.settings.clone();
        settings.token = None;
        self.save(&settings)?;
        state.settings = settings;
        state.pairing = None;
        Ok(())
    }

    /// Asks the front desk for a code to type on the pairing page, then waits for it to be approved.
    pub fn start_pairing(&self) -> Result<Pairing, String> {
        let url = self.lock().settings.url.clone().ok_or("Paste the front desk's address first.")?;
        let answer: Value = http()
            .post(&format!("{url}/app/pair/start"))
            .send_json(json!({ "name": computer_name() }))
            .map_err(|e| format!("couldn't reach the front desk: {e}"))?
            .into_json()
            .map_err(|e| e.to_string())?;
        let field = |name: &str| answer.get(name).and_then(Value::as_str).map(str::to_string);
        let verify_url = field("verify_url").unwrap_or_default();
        // Only ever open the pairing page on the front desk's own address.
        if verify_url != format!("{url}/pair") {
            return Err("the front desk sent an unexpected pairing page".into());
        }
        let pairing = Pairing {
            user_code: field("user_code").ok_or("the front desk didn't send a code")?,
            device_code: field("device_code").ok_or("the front desk didn't send a code")?,
            verify_url,
            interval: answer.get("interval").and_then(Value::as_u64).unwrap_or(5).clamp(2, 30),
            expires: Instant::now() + Duration::from_secs(answer.get("expires_in").and_then(Value::as_u64).unwrap_or(900)),
        };
        self.lock().pairing = Some(pairing.clone());
        let desk = self.clone();
        let waiting = pairing.clone();
        std::thread::spawn(move || desk.wait_for_pairing(&url, waiting));
        Ok(pairing)
    }

    fn wait_for_pairing(&self, url: &str, pairing: Pairing) {
        while Instant::now() < pairing.expires {
            std::thread::sleep(Duration::from_secs(pairing.interval));
            // Stop if the person started over or disconnected.
            if self.lock().pairing.as_ref().map(|p| p.device_code != pairing.device_code).unwrap_or(true) {
                return;
            }
            let answer: Value = match http().post(&format!("{url}/app/pair/poll")).send_json(json!({ "device_code": pairing.device_code })) {
                Ok(r) => r.into_json().unwrap_or(Value::Null),
                Err(_) => continue,
            };
            match answer.get("status").and_then(Value::as_str) {
                Some("approved") => {
                    let Some(token) = answer.get("token").and_then(Value::as_str) else { return };
                    let mut state = self.lock();
                    let mut settings = state.settings.clone();
                    settings.token = Some(token.to_string());
                    match self.save(&settings) {
                        Ok(()) => {
                            state.settings = settings;
                            state.problem = None;
                        }
                        Err(e) => state.problem = Some(e),
                    }
                    state.pairing = None;
                    return;
                }
                Some("expired") => break,
                _ => {}
            }
        }
        let mut state = self.lock();
        if state.pairing.as_ref().map(|p| p.device_code == pairing.device_code).unwrap_or(false) {
            state.pairing = None;
            state.problem = Some("The code expired before it was typed in. Press Connect to get a new one.".into());
        }
    }

    /// Runs forever in the background: checks in, hands over results and starts new requests.
    pub fn run_forever(self) {
        let mut snapshot_at: Option<Instant> = None;
        // The shared notes the agents already have; the front desk resends them when they change.
        let mut notes_version: Option<String> = None;
        loop {
            let (url, token) = {
                let state = self.lock();
                (state.settings.url.clone(), state.settings.token.clone())
            };
            let (Some(url), Some(token)) = (url, token) else {
                std::thread::sleep(Duration::from_secs(3));
                continue;
            };
            let mut body = json!({ "name": computer_name(), "platform": std::env::consts::OS, "app_version": self.version });
            if let Some(version) = &notes_version {
                body["notes_version"] = json!(version);
            }
            if snapshot_at.map(|t| t.elapsed() >= SNAPSHOT_EVERY).unwrap_or(true) {
                let snap = if agents::demo_mode() { agents::demo_from(&agents::DemoState::default()) } else { agents::snapshot() };
                snapshot_at = Some(Instant::now());
                body["snapshot"] = serde_json::to_value(snap).unwrap_or(Value::Null);
            }
            let results: Vec<JobResult> = std::mem::take(&mut self.lock().results);
            body["results"] = serde_json::to_value(&results).unwrap_or(json!([]));
            let wait = match http().post(&format!("{url}/app/sync")).set("Authorization", &format!("Bearer {token}")).send_json(body) {
                Ok(response) => {
                    let answer: Value = response.into_json().unwrap_or(Value::Null);
                    {
                        let mut state = self.lock();
                        state.last_ok = Some(Instant::now());
                        state.problem = None;
                    }
                    if let Some(list) = answer.get("notes").and_then(Value::as_array) {
                        let saved = if agents::demo_mode() { Ok(()) } else { notes::save(list) };
                        match saved {
                            Ok(()) => notes_version = answer.get("notes_version").and_then(Value::as_str).map(String::from),
                            Err(e) => self.lock().problem = Some(e),
                        }
                    }
                    for job in answer.get("jobs").and_then(Value::as_array).cloned().unwrap_or_default() {
                        if let Ok(job) = serde_json::from_value::<Job>(job) {
                            self.start_job(job);
                        }
                    }
                    answer.get("next_poll_seconds").and_then(Value::as_u64).unwrap_or(10).clamp(2, 60)
                }
                Err(ureq::Error::Status(401, _)) => {
                    let mut state = self.lock();
                    let mut settings = state.settings.clone();
                    settings.token = None;
                    let _ = self.save(&settings);
                    state.settings = settings;
                    state.problem = Some("The front desk no longer knows this computer. Press Connect to connect it again.".into());
                    3
                }
                Err(e) => {
                    // Keep the results for the next try.
                    let mut state = self.lock();
                    let mut kept = results;
                    kept.append(&mut state.results);
                    state.results = kept;
                    state.problem = Some(format!("Can't reach the front desk right now ({e}). Trying again."));
                    // Re-send the agent report once the connection is back.
                    snapshot_at = None;
                    15
                }
            };
            // Wait, but check in early when a result is ready to hand over.
            for _ in 0..wait {
                std::thread::sleep(Duration::from_secs(1));
                if !self.lock().results.is_empty() {
                    break;
                }
            }
        }
    }

    fn start_job(&self, job: Job) {
        let desk = self.clone();
        self.lock().working_on += 1;
        std::thread::spawn(move || {
            let (ok, message, data) = match plan(&job) {
                Ok(steps) => desk.run_steps(&steps),
                Err(e) => (false, e, None),
            };
            let mut state = desk.lock();
            state.working_on = state.working_on.saturating_sub(1);
            state.results.push(JobResult { id: job.id, ok, message, data });
        });
    }

    fn run_steps(&self, steps: &[Step]) -> (bool, String, Option<Value>) {
        let mut ok = true;
        let mut messages = Vec::new();
        let mut data = None;
        for step in steps {
            let outcome: Result<(String, Option<Value>), String> = if agents::demo_mode() {
                Ok((format!("{step:?} (demo, nothing ran)"), None))
            } else {
                match step {
                    Step::Action(worker, action) => actions::perform(worker, action)
                        .map(|m| (format!("{}: {}", group_name(worker), m), None))
                        .map_err(|e| format!("{}: {}", group_name(worker), e)),
                    Step::Update(worker) => match update::load(&update::settings_path(self.config_dir.clone())) {
                        None => Err("Open Agent Control on the computer and press Update once, so it knows where updates come from.".into()),
                        Some(settings) => update::run(worker, &settings, |_| {})
                            .map(|m| (format!("{}: {}", group_name(worker), m), None))
                            .map_err(|e| format!("{}: {}", group_name(worker), e)),
                    },
                    Step::ReadProjects => projects::read()
                        .map(|p| ("Read the project list.".to_string(), serde_json::to_value(p).ok())),
                    Step::SetProjects(repos) => projects::save(repos)
                        .map(|saved| (format!("The Claude agent now works on {}.", saved.join(", ")), Some(json!({ "repos": saved })))),
                }
            };
            match outcome {
                Ok((message, value)) => {
                    messages.push(message);
                    if value.is_some() {
                        data = value;
                    }
                }
                Err(e) => {
                    ok = false;
                    messages.push(e);
                }
            }
        }
        (ok, messages.join(" "), data)
    }
}

fn http() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(true)
        .timeout(Duration::from_secs(30))
        .user_agent("agent-control-app")
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(kind: &str, target: Option<&str>, action: Option<&str>) -> Job {
        Job { id: "j".into(), kind: kind.into(), target: target.map(Into::into), action: action.map(Into::into), repos: None }
    }

    #[test]
    fn addresses_must_be_https() {
        assert_eq!(clean_url(" https://desk.example.workers.dev/ ").unwrap(), "https://desk.example.workers.dev");
        assert!(clean_url("http://desk.example.workers.dev").is_err());
        assert!(clean_url("desk.example.workers.dev").is_err());
        assert!(clean_url("https://desk.example.workers.dev/mcp").is_err());
        assert!(clean_url("https://user@desk.example.workers.dev").is_err());
        assert_eq!(clean_url("http://localhost:8787").unwrap(), "http://localhost:8787");
    }

    #[test]
    fn requests_become_steps_from_the_fixed_list() {
        assert_eq!(plan(&job("action", Some("claude"), Some("pause"))).unwrap(), vec![Step::Action("claude", "pause".into())]);
        assert_eq!(
            plan(&job("action", Some("all"), Some("boost-on"))).unwrap(),
            vec![Step::Action("story-team", "boost-on".into()), Step::Action("claude", "boost-on".into())]
        );
        assert_eq!(plan(&job("update", Some("story-team"), None)).unwrap(), vec![Step::Update("story-team")]);
        assert_eq!(plan(&job("read-projects", None, None)).unwrap(), vec![Step::ReadProjects]);
    }

    #[test]
    fn anything_else_is_refused() {
        assert!(plan(&job("action", Some("claude"), Some("rm -rf /"))).is_err());
        assert!(plan(&job("action", Some("everyone"), Some("pause"))).is_err());
        assert!(plan(&job("action", Some("all"), Some("stop"))).is_err());
        assert!(plan(&job("shell", Some("claude"), None)).is_err());
        let mut bad = job("set-projects", None, None);
        bad.repos = Some(vec!["../etc".into()]);
        assert!(plan(&bad).is_err());
        bad.repos = Some(vec![]);
        assert!(plan(&bad).is_err());
    }

    /// Checks in with a running front desk. Needs DESK_URL and DESK_TOKEN, and AGENT_APP_DEMO=1.
    #[test]
    #[ignore]
    fn live_round_trip() {
        let dir = std::env::temp_dir().join(format!("frontdesk-live-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = Settings { url: Some(std::env::var("DESK_URL").unwrap()), token: Some(std::env::var("DESK_TOKEN").unwrap()) };
        std::fs::write(dir.join("front-desk.json"), serde_json::to_string(&settings).unwrap()).unwrap();
        let desk = FrontDesk::new(dir.clone(), "0.0.0-test".into());
        let runner = desk.clone();
        std::thread::spawn(move || runner.run_forever());
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(60) {
            std::thread::sleep(Duration::from_secs(1));
            let info = desk.info();
            eprintln!("{info:?}");
            if std::path::Path::new(&std::env::var("DESK_DONE").unwrap_or_default()).exists() {
                return;
            }
        }
        panic!("the front desk round trip didn't finish");
    }

    #[test]
    fn settings_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("frontdesk-test-{}", std::process::id()));
        let desk = FrontDesk::new(dir.clone(), "0.0.0".into());
        desk.set_url("https://desk.example.workers.dev").unwrap();
        let again = FrontDesk::new(dir.clone(), "0.0.0".into());
        assert_eq!(again.info().url.as_deref(), Some("https://desk.example.workers.dev"));
        assert!(!again.info().connected);
        let _ = std::fs::remove_dir_all(dir);
    }
}
