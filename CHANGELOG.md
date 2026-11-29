# Changelog

## 1.0.0 — 2026-11-29

The first public release.

### Files
- Editable two-way view in the style of Meld. It has curved links between changed blocks and arrows to copy blocks across; Ctrl deletes a block and Shift inserts one. Differences update as you type, and every action can be undone.
- Read-only Split and Inline views for files of any size, using memory-mapped snapshots and a windowed diff.
- Diff options: whitespace (exact, trim, ignore), case, carriage returns, blank lines, and lines that match a regex.
- Find and replace, go to line, and unified patch export.
- Atomic saves that keep permissions and line endings. Open files are watched for changes and deletions by other programs, and saving asks before overwriting or recreating a file.
- Preview for images (side by side and pixel difference), audio, video, and a hex view for other binary files.

### Folders
- The whole tree is one virtualised list, with progress and cancel while scanning and parallel content comparison.
- Select entries to copy them in either direction or move them to the Trash. One-way sync shows its plan before running.
- Name filter, content search (plain text or regex), and a quick status filter in the menu.
- Options to treat files as *Equivalent* when they differ only in line endings, whitespace, case or blank lines, plus a quick compare by size and time.
- A file that exists on one side only opens against an empty file.

### Git and merging
- Compare files or folders with HEAD, branches, tags and recent commits.
- Three-way merge with conflict detection and "merge all non-conflicting changes". It works as a `git mergetool` with `--output`.

### Desktop
- A single window with tabs; later launches open as new tabs.
- Menu bar, keyboard shortcuts, and Light, Dark and Monokai themes.
- English and Thai interface, following the system locale.
- Right-click actions for Nemo and GNOME Files (Nautilus).
