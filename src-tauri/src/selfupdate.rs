//! Keeps Agent Control itself up to date from this repository's GitHub releases,
//! so it only has to be installed by hand once.
//!
//! On Windows it downloads the new installer and runs it in "passive" mode: a small
//! progress window, no questions, and the app opens again when it's done. On macOS
//! and Linux it says a new version is out and links to it.

use serde::{Deserialize, Serialize};
use std::io::Read;

pub const REPO: &str = "pievdelta/agent-control-app";
const MAX_INSTALLER: u64 = 200 * 1024 * 1024;

/// Uses the computer's own trusted certificates and proxy settings, so the check
/// works behind antivirus web protection or a proxy that a bundled list wouldn't trust.
fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(true)
        .timeout(std::time::Duration::from_secs(60))
        .user_agent("agent-control-app")
        .build()
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Available {
    pub version: String,
    pub page: String,
    pub installer: Option<String>,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    html_url: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}

/// Turns "v1.2.3" or "1.2.3" into numbers that compare correctly.
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.trim().trim_start_matches('v').split('.');
    let mut next = || parts.next()?.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok();
    Some((next()?, next()?, next()?))
}

fn release_prefix() -> String {
    format!("https://github.com/{REPO}/releases/download/")
}

/// Picks the Windows "setup.exe" installer, and only from this repo's own releases.
fn pick_installer(assets: &[Asset]) -> Option<String> {
    assets
        .iter()
        .find(|a| a.name.ends_with("-setup.exe") && a.browser_download_url.starts_with(&release_prefix()))
        .map(|a| a.browser_download_url.clone())
}

fn newer_than_current(body: &str, current: &str) -> Result<Option<Available>, String> {
    let release: Release = serde_json::from_str(body).map_err(|e| format!("couldn't read the release: {e}"))?;
    if release.draft || release.prerelease {
        return Ok(None);
    }
    let (Some(latest), Some(now)) = (parse_version(&release.tag_name), parse_version(current)) else {
        return Ok(None);
    };
    if latest <= now {
        return Ok(None);
    }
    let installer = if cfg!(target_os = "windows") { pick_installer(&release.assets) } else { None };
    Ok(Some(Available { version: release.tag_name.trim_start_matches('v').to_string(), page: release.html_url, installer }))
}

pub fn check(current: &str) -> Result<Option<Available>, String> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let response = agent().get(&url).set("Accept", "application/vnd.github+json").call();
    let body = match response {
        Ok(r) => r.into_string().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(404, _)) => return Ok(None), // no releases yet
        Err(e) => return Err(format!("couldn't check for a new version: {e}")),
    };
    newer_than_current(&body, current)
}

/// Downloads the installer and starts it. The caller then quits the app; the
/// installer replaces it and opens the new version.
pub fn install(available: &Available) -> Result<(), String> {
    let url = available.installer.as_deref().ok_or("this computer updates from the release page for now")?;
    if !url.starts_with(&release_prefix()) {
        return Err("that download isn't from this app's own releases".into());
    }
    let response = agent().get(url).call().map_err(|e| format!("download failed: {e}"))?;
    let mut bytes = Vec::new();
    response.into_reader().take(MAX_INSTALLER).read_to_end(&mut bytes).map_err(|e| format!("download failed: {e}"))?;
    if bytes.len() < 2 || &bytes[..2] != b"MZ" {
        return Err("the download wasn't a Windows installer".into());
    }
    let dir = std::env::temp_dir().join("agent-control-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("agent-control-{}-setup.exe", available.version));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    // /P: progress bar only, no questions. /UPDATE: keep settings. /R: open the app afterwards.
    std::process::Command::new(&path)
        .args(["/P", "/UPDATE", "/R"])
        .spawn()
        .map_err(|e| format!("couldn't start the installer: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Talks to GitHub for real; run with `cargo test -- --ignored live`.
    #[test]
    #[ignore]
    fn live_check_finds_a_newer_release() {
        let found = check("0.0.1").expect("check failed").expect("no release found");
        assert!(parse_version(&found.version).is_some());
    }

    fn release(tag: &str, assets: &str) -> String {
        format!(r#"{{"tag_name":"{tag}","html_url":"https://github.com/{REPO}/releases/tag/{tag}","draft":false,"prerelease":false,"assets":[{assets}]}}"#)
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(parse_version("v0.10.0") > parse_version("0.9.9"));
        assert_eq!(parse_version("1.2.3-beta"), Some((1, 2, 3)));
        assert_eq!(parse_version("nonsense"), None);
    }

    #[test]
    fn only_newer_releases_count() {
        assert!(newer_than_current(&release("v0.2.0", ""), "0.2.0").unwrap().is_none());
        assert!(newer_than_current(&release("v0.1.0", ""), "0.2.0").unwrap().is_none());
        let found = newer_than_current(&release("v0.3.0", ""), "0.2.0").unwrap().unwrap();
        assert_eq!(found.version, "0.3.0");
    }

    #[test]
    fn installer_must_come_from_this_repo() {
        let good = format!(r#"{{"name":"Agent Control_0.3.0_x64-setup.exe","browser_download_url":"https://github.com/{REPO}/releases/download/v0.3.0/a-setup.exe"}}"#);
        let bad = r#"{"name":"x-setup.exe","browser_download_url":"https://evil.example/x-setup.exe"}"#;
        let assets: Vec<Asset> = serde_json::from_str(&format!("[{good},{bad}]")).unwrap();
        assert!(pick_installer(&assets).unwrap().starts_with(&release_prefix()));
        let only_bad: Vec<Asset> = serde_json::from_str(&format!("[{bad}]")).unwrap();
        assert!(pick_installer(&only_bad).is_none());
    }

    #[test]
    fn drafts_are_ignored() {
        let body = release("v9.0.0", "").replace(r#""draft":false"#, r#""draft":true"#);
        assert!(newer_than_current(&body, "0.2.0").unwrap().is_none());
    }
}
