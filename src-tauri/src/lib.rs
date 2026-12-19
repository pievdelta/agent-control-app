mod actions;
mod agents;

use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, State, WindowEvent,
};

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

fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(Demo::default())
        .setup(|app| {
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
        .invoke_handler(tauri::generate_handler![agent_status, agent_action])
        .run(tauri::generate_context!())
        .expect("error while running Agent Control");
}
