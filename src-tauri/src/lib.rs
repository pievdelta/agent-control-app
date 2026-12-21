mod actions;
mod agents;
mod frontdesk;
mod notes;
mod projects;
mod selfupdate;
mod update;
mod usage;

use serde::Serialize;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
struct Demo(Mutex<agents::DemoState>);

#[tauri::command]
async fn agent_status(demo: State<'_, Demo>) -> Result<agents::Snapshot, String> {
    if agents::demo_mode() {
        let state = demo.0.lock().map_err(|e| e.to_string())?;
        return Ok(agents::demo_from(&state));
    }
    tauri::async_runtime::spawn_blocking(agents::snapshot).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_action(worker: String, action: String, demo: State<'_, Demo>) -> Result<String, String> {
    if agents::demo_mode() {
        let mut state = demo.0.lock().map_err(|e| e.to_string())?;
        return actions::perform_demo(&mut state, &worker, &action);
    }
    tauri::async_runtime::spawn_blocking(move || actions::perform(&worker, &action))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct UpdateInfo {
    can_update: bool,
    repo: Option<String>,
    suggested: Option<String>,
}

fn update_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(update::settings_path(app.path().app_config_dir().map_err(|e| e.to_string())?))
}

#[tauri::command]
async fn update_info(app: AppHandle) -> Result<UpdateInfo, String> {
    if agents::demo_mode() {
        return Ok(UpdateInfo { can_update: true, repo: Some("someone/agents".into()), suggested: None });
    }
    let saved = update::load(&update_settings_path(&app)?).map(|s| s.repo);
    let suggested = if saved.is_none() && update::can_update() {
        tauri::async_runtime::spawn_blocking(update::detect_repo).await.ok().flatten()
    } else {
        None
    };
    Ok(UpdateInfo { can_update: update::can_update(), repo: saved, suggested })
}

#[tauri::command]
fn save_update_source(app: AppHandle, repo: String) -> Result<(), String> {
    update::save(&update_settings_path(&app)?, &update::UpdateSettings { repo })
}

#[tauri::command]
async fn agent_update(app: AppHandle, worker: String) -> Result<String, String> {
    actions::validate(&worker, "pause")?;
    let say = {
        let app = app.clone();
        let worker = worker.clone();
        move |text: &str| {
            let _ = app.emit("update-progress", (worker.clone(), text.to_string()));
        }
    };
    if agents::demo_mode() {
        for step in ["Pausing so nothing new starts…", "Waiting for the story in progress to be saved…", "Downloading the newest version and installing it…"] {
            say(step);
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        return Ok("Updated and running again (demo).".into());
    }
    let settings = update::load(&update_settings_path(&app)?).ok_or("Choose where updates come from first.")?;
    tauri::async_runtime::spawn_blocking(move || update::run(&worker, &settings, say))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn app_update_check(app: AppHandle) -> Result<Option<selfupdate::Available>, String> {
    let current = app.package_info().version.to_string();
    if agents::demo_mode() {
        return Ok(Some(selfupdate::Available { version: "0.3.0".into(), page: String::new(), installer: Some("demo".into()) }));
    }
    tauri::async_runtime::spawn_blocking(move || selfupdate::check(&current)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn app_update_install(app: AppHandle) -> Result<(), String> {
    if agents::demo_mode() {
        return Err("this is the demo, so nothing was installed".into());
    }
    let current = app.package_info().version.to_string();
    let available = tauri::async_runtime::spawn_blocking(move || selfupdate::check(&current))
        .await
        .map_err(|e| e.to_string())??
        .ok_or("You already have the newest version.")?;
    tauri::async_runtime::spawn_blocking(move || selfupdate::install(&available)).await.map_err(|e| e.to_string())??;
    // The installer takes over from here and reopens the app.
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[derive(Serialize)]
struct ProjectsInfo {
    story_repo: Option<String>,
    claude: projects::ClaudeProjects,
}

#[tauri::command]
async fn projects_info(app: AppHandle) -> Result<ProjectsInfo, String> {
    if agents::demo_mode() {
        return Ok(ProjectsInfo { story_repo: Some("someone/travel-site".into()), claude: projects::demo() });
    }
    let saved = update::load(&update_settings_path(&app)?).map(|s| s.repo);
    tauri::async_runtime::spawn_blocking(move || {
        let story_repo = saved.or_else(update::detect_repo);
        Ok(ProjectsInfo { story_repo, claude: projects::read()? })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_claude_projects(repos: Vec<String>) -> Result<Vec<String>, String> {
    if agents::demo_mode() {
        return Ok(repos);
    }
    tauri::async_runtime::spawn_blocking(move || projects::save(&repos)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn frontdesk_info(desk: State<'_, frontdesk::FrontDesk>) -> frontdesk::Info {
    desk.info()
}

#[tauri::command]
fn frontdesk_set_url(desk: State<'_, frontdesk::FrontDesk>, url: String) -> Result<String, String> {
    desk.set_url(&url)
}

/// Gets a code from the front desk and opens its pairing page in the browser.
#[tauri::command]
async fn frontdesk_connect(app: AppHandle) -> Result<frontdesk::Pairing, String> {
    let desk = app.state::<frontdesk::FrontDesk>().inner().clone();
    let pairing = tauri::async_runtime::spawn_blocking(move || desk.start_pairing()).await.map_err(|e| e.to_string())??;
    let _ = app.opener().open_url(&pairing.verify_url, None::<&str>);
    Ok(pairing)
}

#[tauri::command]
fn frontdesk_open_page(app: AppHandle, desk: State<'_, frontdesk::FrontDesk>) -> Result<(), String> {
    let page = desk.pairing_page().ok_or("Press Connect first.")?;
    app.opener().open_url(&page, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
async fn frontdesk_disconnect(app: AppHandle) -> Result<(), String> {
    let desk = app.state::<frontdesk::FrontDesk>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || desk.disconnect()).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn autostart_enabled(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    if enabled { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())
}

/// Turns on "start when I sign in" the first time the app runs, so it's there
/// after a restart. The person can switch it off in the window.
fn first_run_autostart(app: &AppHandle) {
    let Ok(dir) = app.path().app_config_dir() else { return };
    let marker = dir.join("first-run-done");
    if marker.exists() || agents::demo_mode() {
        return;
    }
    let _ = app.autolaunch().enable();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(marker, "");
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// On Windows, installs a newer release by itself: a few minutes after start, then every
/// three hours, but never while a chat request is running. The installer keeps the settings
/// and reopens the app, so the owner never has to be at the computer for an update.
fn auto_update(app: AppHandle, current: String, desk: frontdesk::FrontDesk) {
    if !cfg!(target_os = "windows") || agents::demo_mode() {
        return;
    }
    std::thread::sleep(std::time::Duration::from_secs(3 * 60));
    loop {
        if desk.info().working_on == 0 {
            if let Ok(Some(available)) = selfupdate::check(&current) {
                if available.installer.is_some() && selfupdate::install(&available).is_ok() {
                    app.exit(0);
                    return;
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_secs(3 * 60 * 60));
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(Demo::default())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--background"])))
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            first_run_autostart(app.handle());
            // Chat control: check in with the front desk in the background, once it's set up.
            let desk = frontdesk::FrontDesk::new(app.path().app_config_dir()?, app.package_info().version.to_string());
            app.manage(desk.clone());
            let idle_desk = desk.clone();
            std::thread::spawn(move || desk.run_forever());
            std::thread::spawn(usage::run_forever);
            // Keep the app itself up to date without anyone at the computer.
            let handle = app.handle().clone();
            let current = app.package_info().version.to_string();
            std::thread::spawn(move || auto_update(handle, current, idle_desk));
            // Started by "start when I sign in": stay in the tray instead of opening the window.
            if std::env::args().any(|a| a == "--background") {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            let open = MenuItem::with_id(app, "open", "Open Agent Control", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit (the agents keep running)", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("Agent Control")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the app in the tray, like other background apps.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            agent_status,
            agent_action,
            update_info,
            save_update_source,
            agent_update,
            autostart_enabled,
            set_autostart,
            app_update_check,
            app_update_install,
            app_version,
            projects_info,
            save_claude_projects,
            frontdesk_info,
            frontdesk_set_url,
            frontdesk_connect,
            frontdesk_open_page,
            frontdesk_disconnect
        ])
        .run(tauri::generate_context!())
        .expect("error while running Agent Control");
}

#[cfg(test)]
mod tests {
    /// Windows keeps copies of the window's files. Each version loads them under its own
    /// address, so an update always shows the new screens.
    #[test]
    fn window_files_are_loaded_under_the_current_version() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let version = conf["version"].as_str().unwrap();
        let tag = format!("?v={version}");
        assert_eq!(conf["app"]["windows"][0]["url"].as_str().unwrap(), format!("index.html{tag}"));
        let page = include_str!("../../ui/index.html");
        assert!(page.contains(&format!("style.css{tag}")), "style.css needs {tag}");
        assert!(page.contains(&format!("app.js{tag}")), "app.js needs {tag}");
    }
}
