# Architecture

Seam is a [Tauri 2](https://v2.tauri.app/) application. The Rust backend in `src-tauri/` reads files, computes differences, scans folders and talks to the desktop (GTK, Git, the Trash). The React frontend in `src/` renders the views with [Monaco](https://microsoft.github.io/monaco-editor/) and calls the backend over Tauri IPC. Everything ships in the package, so Seam works offline.

## Source map

| Path | Role |
|---|---|
| `src-tauri/src/main.rs` | IPC commands and per-tab comparison sessions |
| `src-tauri/src/file.rs` | Private snapshots, memory mapping and line indexing for large files |
| `src-tauri/src/engine.rs` | Windowed line diff (Myers) for the Split and Inline views |
| `src-tauri/src/folder.rs` | Folder scan, parallel content comparison, listing, content search and sync plans |
| `src-tauri/src/fileops.rs` | Copy and delete (Trash) of folder entries |
| `src-tauri/src/edit.rs` | Whole-file read and atomic save for the Edit view, modification stamps |
| `src-tauri/src/git.rs` | Git refs and revision snapshots |
| `src-tauri/src/desktop.rs` | Command line, single-instance socket, GTK chooser, opening files externally |
| `src/App.tsx` | Window: menu bar, tabs, dialogs, shortcuts |
| `src/Tab.tsx` | One comparison: picks the view, runs the comparison, footer |
| `src/MergeEditor.tsx` | Editable two-way view |
| `src/Merge3.tsx` | Three-way merge |
| `src/Workspace.tsx`, `src/Editor.tsx` | Read-only windowed views on top of the Rust engine |
| `src/Folders.tsx` | Virtualised folder tree, selection, sync, search |
| `src/Preview.tsx` | Image, media and hex previews |
| `src/merge.ts`, `src/diff.worker.ts` | Block computation for the editable views (inline for small files, in a Web Worker for large ones) |
| `src/i18n.ts`, `src/locales/` | Interface translations |
| `integration/` | File manager actions (Nemo, Nautilus) and the per-user installer |

## Large files (Split and Inline views)

```mermaid
flowchart LR
    Rust["compare_paths"] --> Maps["Private snapshot + read-only mmap"]
    Maps --> Index["Line offsets, optional line filter"]
    Index --> Myers["Common prefix/suffix + Myers"]
    Myers --> Runs["Aligned runs and change index"]
    Runs -->|Summary + overview| React
    React -->|read_window / jump_diff| Runs
    Runs -->|Row and byte window| Monaco["Monaco diff editor (one page)"]
```

1. Rust checks the first 8 KiB for NUL bytes, copies each file into an unnamed temporary file and maps it with `memmap2`. Saving over or truncating the source later does not affect the mapping. Set `TMPDIR` to choose where the snapshots go.
2. The indexer stores the start offset of each line in a `Vec<usize>`, handling LF, CRLF and a final line without a newline. It validates UTF-8 in 4 MiB blocks and releases pages it has passed. Invalid UTF-8 is shown with replacement characters and reported as `UTF-8 (lossy)`. Exact comparison uses the original bytes.
3. The engine skips the common head and tail, hashes the remaining lines and runs Myers from the `similar` crate with a 5-second deadline. If the deadline is reached, changed regions may come out wider than the minimum. Results are stored as runs, with a change index used to jump between differences.
4. The page receives line counts, statistics and an overview of up to 160 bins. Monaco shows at most 256 rows at a time, and each line carries a slice of about 2 KiB (aligned to UTF-8 boundaries). Scrolling near either edge requests an overlapping page.
5. Every comparison belongs to a tab (`slot`). A newer comparison in the same tab cancels the previous one.

A pair of 1 GiB files, differing by one appended line (4,194,305 rows), opens and reaches its last page in about 1.75 s, with a peak Rust RSS of about 76 MiB (AMD Ryzen 5 7535HS). Reproduce it with `cargo test --release --locked --manifest-path src-tauri/Cargo.toml gigabyte_pair -- --ignored --nocapture`; it needs at least 5 GiB of free temporary space.

## Editable views

The Edit view and the three-way merge load whole files (UTF-8, up to 32 MiB) into Monaco models. Blocks are computed by Monaco's own line diff (`linesDiffComputers`) with Seam's options applied. Comparisons totalling up to 20,000 lines run inline; larger ones run in `diff.worker.ts`. Block actions always recompute against the current text before editing.

Saving writes a temporary file in the same folder and renames it over the target, keeping permissions and the line ending style. Each save first compares the file's modification stamp with the stamp it had when opened. If the file changed, the user is asked before it is overwritten. If it was deleted, the user is asked before it is recreated.

## Folders

The scan walks both trees once, collecting metadata. Files of equal size are then read in 128 KiB blocks on several threads (`SEAM_COMPARE_THREADS` overrides the thread count). With text options enabled, files whose bytes differ are also compared after normalisation and marked *Equivalent* when they match. The scan reports progress and checks for cancellation between entries.

`folder_listing` serves any row range of the visible tree. The visible set depends on the statuses shown, the collapsed folders (by path), the name filter and the content search, and it is cached so scrolling stays cheap. The frontend loads 400-row chunks around the viewport and renders only the rows near the screen.

## IPC commands

Types are in [src/protocol.ts](../src/protocol.ts) and handlers in [src-tauri/src/main.rs](../src-tauri/src/main.rs). Rows, change indexes and byte offsets start at 0; displayed line numbers start at 1.

| Command | Arguments | Result |
|---|---|---|
| `launch_paths` | none | Paths from the command line (up to three) |
| `launch_output` | none | `--output` of a three-way merge |
| `system_locale` | none | Session locale, e.g. `th_TH.UTF-8` |
| `compare_paths` | `slot, pathA, pathB, options, excludePatterns, folderOptions` | `file` or `folder` summary with a session id; emits `scan-progress` |
| `clear_diff` | `slot` | Releases a tab's session and cancels its scan |
| `read_window` | `session, start, count, byteOffset` | Rows `[start, end)` for both sides |
| `jump_diff` | `session, row, forward, inclusive` | The next or previous change, or `null` |
| `folder_listing` | `session, start, count, statuses, collapsed, query, foundOnly` | Visible rows and their total |
| `folder_neighbour` | `session, path, forward, statuses` | The next or previous differing file after `path` in tree order, or `null` |
| `folder_search` | `session, needle, regex, caseSensitive` | Number of files whose contents match |
| `sync_plan` | `session, from, deleteExtra` | Entries to create, overwrite and delete |
| `validate_exclusions` | `patterns` | Validates exclusion globs |
| `copy_entries` | `from, to, paths, excludePatterns` | Copies entries; returns done and failed |
| `delete_entries` | `root, paths, permanent` | Moves entries to the Trash, or deletes them |
| `read_text` | `path` | Whole text file (or `missing`) with its stamp and line ending |
| `save_text` | `path, text, expected` | Atomic save; `CONFLICT:` error when the stamp changed |
| `file_stamps` | `paths` | Modification stamps, `""` for missing files |
| `read_bytes` | `path, limit` | First bytes of a file, as binary |
| `git_info` | `path` | Repository root, relative path, branch, refs and recent commits |
| `git_snapshot` | `path, reference` | Extracts the path at a revision; returns the copy's path |
| `is_folder` | `path` | Whether a path is a folder |
| `choose_paths` | `folders, lang` | Opens the GTK chooser; the result arrives as `open-paths` |
| `open_external` | `path, reveal` | Opens with the default application or shows in the file manager |

## Desktop integration

- **Single instance.** The first process listens on `$XDG_RUNTIME_DIR/seam-<uid>.sock`. Later launches send their paths there and exit, and the running window opens them in a new tab. Three-way merges with `--output` always run in their own process, so `git mergetool` waits for them.
- **File managers.** `integration/` holds Nemo actions, a Nautilus extension and `seam-select`, which remembers the first item for "Compare with …". The Debian package installs them system-wide; `install-user.py` installs them for one user, together with a menu entry and the icon so docks match the `seam` window class. It refuses to run beside the package, since Nemo and Nautilus load both copies and show every item twice; `--uninstall` removes a per-user install.
- **Window size.** The size and maximised state are written to `window` in the app config folder when the window closes, and applied before it is first shown.
- **Git snapshots** are written under `$TMPDIR/seam-git-<uid>` and removed after a day.
