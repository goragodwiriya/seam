mod desktop;
mod edit;
mod fileops;
mod engine;
mod exclusions;
use exclusions::Exclusions;
mod file;
mod folder;
use folder::{FolderDiff, FolderSummary, Listing, Progress, Status};
use serde::Serialize;
use std::path::Path;

use engine::{DiffOptions, FileDiffService, Hunk, Summary, Window};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone)]
enum Data {
    File(Arc<FileDiffService>),
    Folder(Arc<FolderDiff>),
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "summary", rename_all = "camelCase")]
enum Comparison {
    File(Summary),
    Folder(FolderSummary),
}

/// One comparison per tab. A new comparison in a slot replaces and cancels the
/// previous one in that slot only, so tabs work independently.
#[derive(Default)]
struct Sessions {
    next: AtomicU64,
    latest: Arc<Mutex<HashMap<u32, u64>>>,
    active: Mutex<HashMap<u32, (u64, Data)>>,
}

impl Sessions {
    fn get(&self, id: u64) -> Result<Data, String> {
        self.active
            .lock()
            .map_err(|e| e.to_string())?
            .values()
            .find(|(session, _)| *session == id)
            .map(|(_, data)| data.clone())
            .ok_or_else(|| "Comparison has been replaced".into())
    }
    fn file(&self, id: u64) -> Result<Arc<FileDiffService>, String> {
        match self.get(id)? {
            Data::File(diff) => Ok(diff),
            Data::Folder(_) => Err("Expected a file comparison".into()),
        }
    }
    fn is_latest(latest: &Mutex<HashMap<u32, u64>>, slot: u32, id: u64) -> bool {
        latest.lock().map(|m| m.get(&slot) == Some(&id)).unwrap_or(false)
    }
    async fn compare(
        &self,
        slot: u32,
        a: String,
        b: String,
        options: DiffOptions,
        folder_patterns: Option<Vec<String>>,
        report: impl Fn(Progress) + Send + Sync + 'static,
    ) -> Result<Comparison, String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        self.latest.lock().map_err(|e| e.to_string())?.insert(slot, id);
        self.active.lock().map_err(|e| e.to_string())?.remove(&slot);
        let latest = self.latest.clone();
        let data = tauri::async_runtime::spawn_blocking(move || -> Result<Data, String> {
            let dir = |p: &str| {
                std::fs::metadata(p)
                    .map(|m| m.is_dir())
                    .map_err(|e| format!("{p}: {e}"))
            };
            match (dir(&a)?, dir(&b)?) {
                (true, true) if folder_patterns.is_some() => {
                    Ok(Data::Folder(Arc::new(FolderDiff::scan(
                        Path::new(&a),
                        Path::new(&b),
                        &Exclusions::compile(folder_patterns.as_deref().unwrap_or_default())?,
                        || !Sessions::is_latest(&latest, slot, id),
                        &report,
                    )?)))
                }
                (false, false) => Ok(Data::File(Arc::new(FileDiffService::compute(
                    &a, &b, options,
                )?))),
                _ => Err("Choose two folders or two files of the same kind.".into()),
            }
        })
        .await
        .map_err(|e| e.to_string())??;
        let mut active = self.active.lock().map_err(|e| e.to_string())?;
        if !Sessions::is_latest(&self.latest, slot, id) {
            return Err("Comparison replaced".into());
        }
        let summary = match &data {
            Data::File(f) => Comparison::File(f.summary(id)),
            Data::Folder(f) => Comparison::Folder(f.summary(id)),
        };
        active.insert(slot, (id, data));
        Ok(summary)
    }
}

#[tauri::command]
async fn compare_paths(
    app: AppHandle,
    slot: Option<u32>,
    exclude_patterns: Option<Vec<String>>,
    path_a: String,
    path_b: String,
    options: DiffOptions,
    state: State<'_, Sessions>,
) -> Result<Comparison, String> {
    state
        .compare(
            slot.unwrap_or(0),
            path_a,
            path_b,
            options,
            Some(exclude_patterns.unwrap_or_default()),
            move |p| {
                let _ = app.emit("scan-progress", (slot.unwrap_or(0), p));
            },
        )
        .await
}

#[tauri::command]
async fn compute_diff(
    path_a: String,
    path_b: String,
    options: DiffOptions,
    state: State<'_, Sessions>,
) -> Result<Summary, String> {
    match state.compare(0, path_a, path_b, options, None, |_| {}).await? {
        Comparison::File(summary) => Ok(summary),
        Comparison::Folder(_) => Err("Expected files".into()),
    }
}
#[tauri::command]
fn validate_exclusions(patterns: Vec<String>) -> Result<(), String> {
    Exclusions::compile(&patterns).map(|_| ())
}

#[tauri::command]
async fn folder_listing(
    session: u64,
    start: usize,
    count: usize,
    statuses: Vec<Status>,
    collapsed: Vec<String>,
    query: Option<String>,
    state: State<'_, Sessions>,
) -> Result<Listing, String> {
    match state.get(session)? {
        Data::Folder(folder) => tauri::async_runtime::spawn_blocking(move || {
            folder.listing(start, count, &statuses, &collapsed, query.as_deref().unwrap_or(""))
        })
        .await
        .map_err(|e| e.to_string()),
        Data::File(_) => Err("Expected folders".into()),
    }
}
#[tauri::command]
fn clear_diff(slot: Option<u32>, state: State<'_, Sessions>) -> Result<(), String> {
    let slot = slot.unwrap_or(0);
    let mut active = state.active.lock().map_err(|e| e.to_string())?;
    // Bumping the slot's latest id cancels a scan still running there.
    let id = state.next.fetch_add(1, Ordering::SeqCst) + 1;
    state.latest.lock().map_err(|e| e.to_string())?.insert(slot, id);
    active.remove(&slot);
    Ok(())
}

#[tauri::command]
async fn read_window(
    session: u64,
    start: usize,
    count: usize,
    byte_offset: usize,
    state: State<'_, Sessions>,
) -> Result<Window, String> {
    let diff = state.file(session)?;
    tauri::async_runtime::spawn_blocking(move || diff.window(start, count, byte_offset))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn jump_diff(
    session: u64,
    row: usize,
    forward: bool,
    inclusive: bool,
    state: State<'_, Sessions>,
) -> Result<Option<Hunk>, String> {
    let diff = state.file(session)?;
    tauri::async_runtime::spawn_blocking(move || diff.jump(row, forward, inclusive))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn read_text(path: String) -> Result<edit::TextFile, String> {
    tauri::async_runtime::spawn_blocking(move || edit::read_text(&path))
        .await
        .map_err(|e| e.to_string())?
}
/// Raw bytes for image and media previews (sent as binary, not JSON).
#[tauri::command]
async fn read_bytes(path: String, limit: u64) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || edit::read_bytes(&path, limit))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}
#[tauri::command]
async fn file_stamps(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths.iter().map(|p| edit::file_stamp(p)).collect()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn save_text(path: String, text: String, expected: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || edit::save_text(&path, &text, expected.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn copy_entries(
    from: String,
    to: String,
    paths: Vec<String>,
    exclude_patterns: Vec<String>,
) -> Result<fileops::Report, String> {
    tauri::async_runtime::spawn_blocking(move || {
        fileops::copy_entries(&from, &to, &paths, &exclude_patterns)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn delete_entries(
    root: String,
    paths: Vec<String>,
    permanent: bool,
) -> Result<fileops::Report, String> {
    tauri::async_runtime::spawn_blocking(move || fileops::delete_entries(&root, &paths, permanent))
        .await
        .map_err(|e| e.to_string())?
}
fn main() {
    let Some(launch) = desktop::Launch::claim() else {
        // Another Seam window took the paths and opened them in a new tab.
        return;
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Sessions::default())
        .manage(launch)
        .setup(desktop::setup)
        .invoke_handler(tauri::generate_handler![
            compute_diff,
            clear_diff,
            read_window,
            jump_diff,
            compare_paths,
            folder_listing,
            validate_exclusions,
            read_text,
            save_text,
            file_stamps,
            read_bytes,
            desktop::choose_paths,
            desktop::open_external,
            copy_entries,
            delete_entries,
            desktop::launch_paths,
            desktop::is_folder
        ])
        .run(tauri::generate_context!())
        .expect("Unable to run Seam");
}
