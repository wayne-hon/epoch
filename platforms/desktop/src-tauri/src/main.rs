// Epoch desktop shell.
//
// The web app owns all product logic; this shell only provides native affordances
// (window, tray, shortcuts, export). Keeping it thin means the desktop build can
// lag behind the web without forking behaviour.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                window.set_title("Epoch · Quant OS")?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Epoch");
}