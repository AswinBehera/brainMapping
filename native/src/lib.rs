// brainMapping, the native app. Rust owns the map (SQLite), the layout and the contact
// sheets; the window only draws. The Node CLI (ingest, sorting passes) and the MCP keep
// writing to the same database; the app notices and redraws.

mod atlas;
mod echo;
mod http;
mod layout;
mod store;

use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use store::Brain;
use tauri::{Emitter, Manager, State};

type Shared = Arc<Brain>;

/// The data folder: BRAIN_DATA, else the project's own data/ (this is a personal tool).
fn data_dir() -> PathBuf {
    std::env::var("BRAIN_DATA")
        .ok()
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../data")))
        .canonicalize()
        .unwrap_or_else(|_| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../data")))
}

/// Everything the board draws, laid out.
#[tauri::command]
async fn board(b: State<'_, Shared>) -> Result<Value, String> {
    let b = b.inner().clone();
    tauri::async_runtime::spawn_blocking(move || layout::board(&b)).await.map_err(|e| e.to_string())?
}

/// The API, from the window: same routes as HTTP.
#[tauri::command]
async fn api(b: State<'_, Shared>, method: String, path: String, body: Option<Value>) -> Result<Value, String> {
    let b = b.inner().clone();
    let (code, v) = tauri::async_runtime::spawn_blocking(move || store::route(&b, &method, &path, body.unwrap_or(Value::Null)))
        .await
        .map_err(|e| e.to_string())?;
    if code == 200 { Ok(v) } else { Err(v.to_string()) }
}

/// The contact sheets, if they're ready (otherwise "atlas:ready" fires when they are).
#[tauri::command]
fn atlas(b: State<'_, Shared>) -> Option<Value> {
    let m = b.data.join("atlas/manifest.json");
    std::fs::read_to_string(m).ok().and_then(|s| serde_json::from_str(&s).ok())
}

/// A file from the data folder as raw bytes (contact sheets, thumbnails), so WebGL gets
/// same-origin pixels it's allowed to upload. Nothing outside data/ is served.
#[tauri::command]
async fn bytes(b: State<'_, Shared>, path: String) -> Result<tauri::ipc::Response, String> {
    let root = b.data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let p = std::path::Path::new(&path).canonicalize().map_err(|e| e.to_string())?;
        if !p.starts_with(&root) {
            return Err("outside the data folder".to_string());
        }
        std::fs::read(&p).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Test hook (only with BRAIN_DRIVE=<dir>): the window writes measurements to <dir>/out.json.
/// The saves nearest in meaning to `id` (needs `uv run scripts/embed.py` to have run).
#[tauri::command]
async fn near(b: State<'_, Shared>, id: String, k: Option<usize>) -> Result<Vec<(String, f32)>, String> {
    let b = b.inner().clone();
    tauri::async_runtime::spawn_blocking(move || echo::near(&b, &id, k.unwrap_or(8))).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn drive_out(text: String) -> Result<(), String> {
    let dir = std::env::var("BRAIN_DRIVE").map_err(|_| "BRAIN_DRIVE not set".to_string())?;
    std::fs::write(PathBuf::from(dir).join("out.json"), text).map_err(|e| e.to_string())
}

#[tauri::command]
fn paths(b: State<'_, Shared>) -> Value {
    json!({ "data": b.data, "media": b.data.join("media") })
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data = data_dir();
            let conn = store::open(&data.join("brain.db"))?;
            let brain: Shared = Arc::new(Brain { db: Mutex::new(conn), data: data.clone() });
            app.asset_protocol_scope().allow_directory(data.join("media"), true)?;
            app.asset_protocol_scope().allow_directory(data.join("atlas"), true)?;
            app.manage(brain.clone());

            // contact sheets in the background
            let h = app.handle().clone();
            let d = data.clone();
            std::thread::spawn(move || match atlas::build(&d) {
                Ok(m) => {
                    let _ = h.emit("atlas:ready", m);
                }
                Err(e) => eprintln!("brainMapping: atlas: {e}"),
            });

            // the change feed: anything that writes to the map (CLI, MCP, Boita) logs an event
            let h = app.handle().clone();
            let dbp = data.join("brain.db");
            std::thread::spawn(move || {
                let Ok(c) = rusqlite::Connection::open(&dbp) else { return };
                let mut last = store::last_event(&c);
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    let now = store::last_event(&c);
                    if now > last {
                        last = now;
                        let _ = h.emit("brain:changed", now);
                    }
                }
            });

            // BRAIN_DRIVE=<dir>: run <dir>/in.js in the window (for measuring), like Boita's BOITA_DRIVE
            if let Ok(dir) = std::env::var("BRAIN_DRIVE") {
                let h = app.handle().clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                    let script = PathBuf::from(&dir).join("in.js");
                    if let Ok(js) = std::fs::read_to_string(&script) {
                        let _ = std::fs::remove_file(&script);
                        if let Some(w) = h.get_webview_window("main") {
                            let _ = w.eval(js);
                        }
                    }
                });
            }

            let port = std::env::var("BRAIN_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(7461);
            std::thread::spawn(move || http::serve(brain, port));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![board, api, atlas, paths, drive_out, bytes, near])
        .run(tauri::generate_context!())
        .expect("error while running brainMapping");
}
