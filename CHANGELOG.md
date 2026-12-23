# Changelog

## Unreleased

- `integration/install-user.py --uninstall` removes a per-user install, and the script refuses to install beside the Debian package: both copies of the file manager actions were loaded, so every Seam item appeared twice.

## 1.2.2 — 2026-12-23

- Arrows that act on one side point at the side that changes and take that side's colour (red for left, green for right): copy, delete and sync items in the Changes and Folder menus and the folder right-click menu, the copy buttons of the folder toolbar, the replace buttons of the edit toolbar, and the block arrows between the two editors.

## 1.2.1 — 2026-12-05

- In the folder view, an entry that exists on one side only also shows its name on the other side, faded and struck through, so both halves keep the same tree shape.

## 1.2.0 — 2026-12-04

- The folder view has a toolbar like the edit view: copy the selection to either side, move it to the Trash, open with the default app, show in the file manager, open the comparison and rescan. Buttons that cannot act on the selection are disabled.
- A click anywhere on a folder row selects it; a double-click (or Enter) opens the file comparison, or expands and collapses a folder.
- Collapsed folders, scroll position, selection and the name filter of each folder tab, and the open tabs themselves, are kept for the session: a rescan or a reload of the window no longer resets them.
- New button and File menu item: close all tabs except folder comparisons.

## 1.1.0 — 2026-11-29

- Files open on their first difference, in every view including three-way merge.
- The edit view shows a blue bar when the two files match, including after replacing every difference, with a reminder to save.
- Buttons in the middle toolbar copy the current block to the other side and move to the previous or next difference, or replace every difference. Past the last difference of a file opened from a folder comparison, Seam offers to save and opens the next file that differs.
- The path bar is read-only: click anywhere on a path to choose another file or folder, starting at that path. The path bar is always shown, each path over its own pane, and the edit view no longer repeats the paths.
- Menus and messages say left and right instead of Original and Modified.
- The window title names the files or folders being compared and where they are.
- The folder list drops the Status column; row colours show the status and the tooltip names it.
- The window remembers its size and whether it was maximised.
- `integration/install-user.py` also installs a menu entry and icon.
- The three-way merge status bar names the pane under the cursor (Local, Result or Remote).

## 1.0.0 — 2026-11-29

The first public release.

### Files
- Editable two-way view with curved links between changed blocks and arrows to copy blocks across; Ctrl deletes a block and Shift inserts one. Differences update as you type, and every action can be undone.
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
