use gtk::{prelude::*, FileChooserAction, FileChooserDialog, ResponseType};
use std::{
    io::{Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{App, AppHandle, Emitter, LogicalSize, Manager, State, Window, WindowEvent};

pub struct Launch {
    paths: Mutex<Vec<String>>,
    pick_second: bool,
    /// Where a three-way merge saves its result (`--output`, as git mergetool passes it).
    output: Option<String>,
    listener: Mutex<Option<UnixListener>>,
}

fn socket_path() -> PathBuf {
    // SAFETY: getuid has no preconditions.
    let name = format!("seam-{}.sock", unsafe { libc::getuid() });
    let preferred = std::env::var_os("XDG_RUNTIME_DIR").map(|dir| PathBuf::from(dir).join(&name));
    // Unix socket paths are limited to 108 bytes; fall back to /tmp for long runtime dirs.
    preferred
        .filter(|p| p.as_os_str().len() < 100)
        .unwrap_or_else(|| PathBuf::from("/tmp").join(name))
}

/// Request wire format: a "1" or "0" pick-second flag, then each path, all NUL-terminated.
fn encode(pick_second: bool, paths: &[String]) -> Vec<u8> {
    let mut out = vec![if pick_second { b'1' } else { b'0' }, 0];
    for p in paths {
        out.extend_from_slice(p.as_bytes());
        out.push(0);
    }
    out
}
fn decode(data: &[u8]) -> Option<(bool, Vec<String>)> {
    let mut parts = data.split(|b| *b == 0);
    let flag = parts.next()? == b"1";
    let paths = parts
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    Some((flag, paths))
}

impl Launch {
    /// Hands the request to a running Seam and returns `None`, or becomes the
    /// running instance. `SEAM_NEW_INSTANCE=1` always starts a separate one.
    pub fn claim() -> Option<Self> {
        let mut launch = Self::from_args();
        // A merge tool run must not return before the merge is done, so it
        // always gets its own window and process.
        if launch.output.is_some() || std::env::var_os("SEAM_NEW_INSTANCE").is_some() {
            return Some(launch);
        }
        let path = socket_path();
        if let Ok(mut stream) = UnixStream::connect(&path) {
            let paths = launch.paths.lock().map(|p| p.clone()).unwrap_or_default();
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let sent = stream
                .write_all(&encode(launch.pick_second, &paths))
                .and_then(|_| stream.shutdown(std::net::Shutdown::Write));
            let mut ack = [0u8; 1];
            if sent.is_ok() && stream.read_exact(&mut ack).is_ok() {
                return None;
            }
        }
        // No live instance answered: the socket is stale or absent.
        let _ = std::fs::remove_file(&path);
        launch.listener = Mutex::new(UnixListener::bind(&path).ok());
        Some(launch)
    }
    fn from_args() -> Self {
        Self::parse(std::env::args_os().skip(1).collect())
    }
    /// `[--context-uris] [--] A [B [C]] [-o|--output[=]OUT]`: two paths compare,
    /// three paths (local, base, remote) open a three-way merge.
    fn parse(args: Vec<std::ffi::OsString>) -> Self {
        let mut args = args.into_iter().peekable();
        let context = args.peek().is_some_and(|arg| arg == "--context-uris");
        if context {
            args.next();
        }
        let mut output = None;
        let mut positional = Vec::new();
        let mut literal = false;
        while let Some(arg) = args.next() {
            let text = arg.to_string_lossy();
            if !literal && arg == "--" {
                literal = true;
            } else if !literal && (arg == "-o" || arg == "--output") {
                output = args.next();
            } else if let Some(value) = text.strip_prefix("--output=").filter(|_| !literal) {
                output = Some(value.into());
            } else {
                positional.push(arg);
            }
        }
        let absolute = |arg: std::ffi::OsString| -> Option<String> {
            let path = if context {
                gtk::gio::File::for_uri(arg.to_str()?).path()?
            } else {
                std::path::absolute(arg).ok()?
            };
            Some(path.to_string_lossy().into_owned())
        };
        let paths: Vec<_> = positional
            .into_iter()
            .take(3)
            .filter_map(absolute)
            .collect();
        Self {
            pick_second: context && paths.len() == 1,
            paths: Mutex::new(paths),
            output: output
                .and_then(|o| std::path::absolute(o).ok())
                .map(|p| p.to_string_lossy().into_owned()),
            listener: Mutex::new(None),
        }
    }
}
#[tauri::command]
pub fn launch_output(state: State<'_, Launch>) -> Option<String> {
    state.output.clone()
}
#[tauri::command]
pub fn launch_paths(state: State<'_, Launch>) -> Result<Vec<String>, String> {
    state
        .paths
        .lock()
        .map(|p| p.clone())
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn is_folder(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::metadata(&path)
            .map(|m| m.is_dir())
            .map_err(|e| format!("{path}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
/// The locale the session runs in, from the usual environment variables.
pub fn system_locale_name() -> String {
    ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .find(|v| !v.is_empty() && v != "C" && v != "POSIX")
        .unwrap_or_default()
}
#[tauri::command]
pub fn system_locale() -> String {
    system_locale_name()
}
/// Interface language for native dialogs: the page passes its choice; startup uses the session locale.
fn is_thai(lang: Option<&str>) -> bool {
    lang.map_or_else(|| system_locale_name().starts_with("th"), |l| l == "th")
}

fn choose(
    app: &AppHandle,
    parent: &gtk::ApplicationWindow,
    folders: bool,
    first: Option<PathBuf>,
    thai: bool,
) {
    let title = match (first.is_some(), folders, thai) {
        (true, true, true) => "เลือกโฟลเดอร์อีกโฟลเดอร์",
        (true, false, true) => "เลือกไฟล์อีกไฟล์",
        (false, true, true) => "เลือกหนึ่งหรือสองโฟลเดอร์",
        (false, false, true) => "เลือกหนึ่งหรือสองไฟล์",
        (true, true, false) => "Choose the other folder",
        (true, false, false) => "Choose the other file",
        (false, true, false) => "Select one or two folders",
        (false, false, false) => "Select one or two files",
    };
    let dialog = FileChooserDialog::with_buttons(
        Some(title),
        Some(parent),
        if folders {
            FileChooserAction::SelectFolder
        } else {
            FileChooserAction::Open
        },
        &[
            (if thai { "ยกเลิก" } else { "Cancel" }, ResponseType::Cancel),
            (if thai { "เลือก" } else { "Select" }, ResponseType::Accept),
        ],
    );
    dialog.set_modal(true);
    dialog.set_select_multiple(first.is_none());
    if let Some(dir) = first.as_deref().and_then(Path::parent) {
        dialog.set_current_folder(dir);
    }
    let app = app.clone();
    dialog.connect_response(move |dialog, response| {
        if response == ResponseType::Accept {
            let mut paths: Vec<_> = first.iter().cloned().collect();
            paths.extend(dialog.filenames());
            if paths.len() > 2 {
                dialog.set_title(if thai {
                    "เลือกได้ไม่เกินสองรายการ"
                } else {
                    "Select at most two items"
                });
                return;
            }
            let selected: Vec<String> = paths
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let _ = app.emit("open-paths", selected);
        }
        dialog.close();
    });
    dialog.show();
}

/// The window's size before it was maximised, and whether it is maximised, kept between runs.
#[derive(Default)]
pub struct Geometry(Mutex<GeometryState>);
#[derive(Default, Clone, Copy)]
struct GeometryState {
    normal: Option<(f64, f64)>,
    maximized: bool,
}
fn geometry_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("window"))
}
/// "width height" in logical pixels, then "max" when the window was maximised.
fn parse_geometry(text: &str) -> Option<(f64, f64, bool)> {
    let mut parts = text.split_whitespace();
    let width: f64 = parts.next()?.parse().ok()?;
    let height: f64 = parts.next()?.parse().ok()?;
    let sane = |v: f64| (200.0..=20_000.0).contains(&v);
    (sane(width) && sane(height)).then_some((width, height, parts.next() == Some("max")))
}
fn restore_geometry(window: &tauri::WebviewWindow) {
    let saved = geometry_file(window.app_handle())
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| parse_geometry(&text));
    if let Some((width, height, maximized)) = saved {
        let _ = window.set_size(LogicalSize::new(width, height));
        if maximized {
            let _ = window.maximize();
        }
    }
}
/// Follows resizes, and writes the size when the window closes.
pub fn track_geometry(window: &Window, event: &WindowEvent) {
    let geometry = window.state::<Geometry>();
    match event {
        WindowEvent::Resized(size) if size.width > 0 && size.height > 0 => {
            let maximized = window.is_maximized().unwrap_or(false);
            let scale = window.scale_factor().unwrap_or(1.0);
            if let Ok(mut g) = geometry.0.lock() {
                g.maximized = maximized;
                if !maximized {
                    g.normal = Some((size.width as f64 / scale, size.height as f64 / scale));
                }
            }
        }
        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
            let state = geometry.0.lock().map(|g| *g).unwrap_or_default();
            if let (Some((width, height)), Some(path)) =
                (state.normal, geometry_file(window.app_handle()))
            {
                let text = format!(
                    "{} {}{}\n",
                    width.round(),
                    height.round(),
                    if state.maximized { " max" } else { "" }
                );
                let _ = std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")));
                let _ = std::fs::write(path, text);
            }
        }
        _ => {}
    }
}

pub fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let window = app
        .get_webview_window("main")
        .ok_or("Missing main window")?;
    // The window starts hidden so the remembered size applies before it is seen.
    restore_geometry(&window);
    window.show()?;
    let parent = window.gtk_window()?;
    let state = app.state::<Launch>();
    if let Some(listener) = state.listener.lock().ok().and_then(|mut l| l.take()) {
        let handle = app.handle().clone();
        std::thread::spawn(move || serve(listener, handle));
    }
    if state.pick_second {
        let first = state.paths.lock().unwrap().first().map(PathBuf::from);
        if let Some(path) = first {
            let app = app.handle().clone();
            gtk::glib::idle_add_local_once(move || {
                choose(&app, &parent, path.is_dir(), Some(path), is_thai(None))
            });
        }
    }
    Ok(())
}

/// Shows the native GTK chooser for one or two files or folders; the result
/// arrives in the page as an `open-paths` event.
#[tauri::command]
pub fn choose_paths(app: AppHandle, folders: bool, lang: Option<String>) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            if let Ok(parent) = window.gtk_window() {
                choose(&handle, &parent, folders, None, is_thai(lang.as_deref()));
            }
        }
    })
    .map_err(|e| e.to_string())
}

/// Opens a file with its default application, or shows it in the file manager.
#[tauri::command]
pub fn open_external(path: String, reveal: bool) -> Result<(), String> {
    let target = if reveal {
        Path::new(&path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(&path))
    } else {
        PathBuf::from(&path)
    };
    if !target.exists() {
        return Err(format!("{} does not exist", target.display()));
    }
    let uri = gtk::gio::File::for_path(&target).uri();
    gtk::gio::AppInfo::launch_default_for_uri(&uri, None::<&gtk::gio::AppLaunchContext>)
        .map_err(|e| e.to_string())
}

/// Receives paths from later launches (file manager actions, the terminal) and
/// opens them as a new tab in this window.
fn serve(listener: UnixListener, app: AppHandle) {
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut data = Vec::new();
        if stream.read_to_end(&mut data).is_err() {
            continue;
        }
        let Some((pick_second, paths)) = decode(&data) else {
            continue;
        };
        let _ = stream.write_all(b"k");
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(window) = handle.get_webview_window("main") else {
                return;
            };
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            if let Ok(gtk_window) = window.gtk_window() {
                gtk_window.present();
                if pick_second {
                    if let Some(first) = paths.first() {
                        let first = PathBuf::from(first);
                        choose(
                            &handle,
                            &gtk_window,
                            first.is_dir(),
                            Some(first),
                            is_thai(None),
                        );
                        return;
                    }
                }
            }
            if !paths.is_empty() {
                let _ = handle.emit("open-paths", paths);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn geometry_round_trips_and_rejects_nonsense() {
        assert_eq!(parse_geometry("1300 900\n"), Some((1300.0, 900.0, false)));
        assert_eq!(
            parse_geometry("1300 900 max\n"),
            Some((1300.0, 900.0, true))
        );
        assert_eq!(parse_geometry("0 900"), None);
        assert_eq!(parse_geometry("wide"), None);
    }
    #[test]
    fn parses_merge_tool_arguments() {
        let os = |v: &[&str]| v.iter().map(std::ffi::OsString::from).collect::<Vec<_>>();
        let l = Launch::parse(os(&["/l", "/b", "/r", "--output", "/m"]));
        assert_eq!(*l.paths.lock().unwrap(), ["/l", "/b", "/r"]);
        assert_eq!(l.output.as_deref(), Some("/m"));
        let l = Launch::parse(os(&["--output=/m", "/l", "/b", "/r"]));
        assert_eq!(l.output.as_deref(), Some("/m"));
        let l = Launch::parse(os(&["--", "/a", "--output=/x"]));
        let paths = l.paths.lock().unwrap().clone();
        assert_eq!(paths[0], "/a");
        assert!(paths[1].ends_with("--output=/x"), "after -- it is a path");
        assert!(l.output.is_none());
    }
    #[test]
    fn request_round_trip() {
        let paths = vec!["/a b/ไฟล์.txt".to_string(), "/c".to_string()];
        assert_eq!(decode(&encode(true, &paths)), Some((true, paths)));
        assert_eq!(decode(&encode(false, &[])), Some((false, vec![])));
    }
}
