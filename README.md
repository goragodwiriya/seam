# Seam

**Fast file and folder comparison for Linux, with side-by-side editing.**

[Website](https://goragodwiriya.github.io/seam/) · [ภาษาไทย](README.th.md) · [Download](https://github.com/goragodwiriya/seam/releases/latest) · [Changelog](CHANGELOG.md)

Seam compares files and folders side by side. You can edit both sides, copy changes across with one click, merge three versions, and compare against any Git revision. It handles gigabyte-sized files and folder trees with tens of thousands of entries without freezing, and it works fully offline.

![Editing a comparison: curved links join each changed block, with arrows to copy blocks across](docs/images/edit.png)

## Features

- **Editable side-by-side view.** Both panes are editable. Curved links join changed blocks, and arrows copy a block across. Hold **Ctrl** to delete a block or **Shift** to insert it below the other side's block. Differences update as you type, and every action can be undone.
- **Large files.** The read-only **Split** and **Inline** views stream any file size from a memory-mapped snapshot. A pair of 1 GiB files opens in under 2 seconds.
- **Folder comparison.** The whole tree is shown as one list, with no pages. Seam reports scan progress and lets you cancel. Selected files and folders can be copied in either direction or moved to the Trash, either side can be synced to match the other, and you can filter by name or search file contents.
- **Smart equality options.** Files can count as *Equivalent* when they differ only in line endings, whitespace, letter case or blank lines. A quick mode trusts equal size and modification time.
- **Git.** Compare a file or folder with HEAD, a branch, a tag or a recent commit.
- **Three-way merge** with conflict highlighting and one-click "merge all non-conflicting changes". It also works as a `git mergetool`.
- **Previews** for images (side by side, or a pixel difference), audio, video, and a hex view for other binary files.
- **Comfortable to use.** One window with tabs, a menu bar, find and replace, unified patch export, and detection of files changed or deleted by other programs. Themes include Light, Dark and Monokai, and the interface is available in English and Thai.
- **File manager integration.** Right-click actions are installed for Nemo and GNOME Files (Nautilus).

<p>
  <img src="docs/images/folders.png" alt="Folder comparison" width="49%">
  <img src="docs/images/merge.png" alt="Three-way merge" width="49%">
</p>

## Install

Download `Seam_<version>_amd64.deb` from the [latest release](https://github.com/goragodwiriya/seam/releases/latest) and install it. The package targets Ubuntu 24.04 and derivatives (Linux Mint 22, Pop!_OS 24.04 and others) on x86-64, and it needs WebKitGTK 4.1.

```bash
sudo apt install ./Seam_1.2.2_amd64.deb
```

Open **Seam** from the application menu, or run it from a terminal:

```bash
seam                                  # empty window
seam old.txt new.txt                  # compare two files
seam ~/project-v1 ~/project-v2        # compare two folders
seam LOCAL BASE REMOTE --output OUT   # three-way merge
```

Want to try it straight away? This repository ships sample files:

```bash
seam docs/demo/shop-v1 docs/demo/shop-v2
seam docs/demo/merge/local.js docs/demo/merge/base.js docs/demo/merge/remote.js
```

## Using Seam

### Files

- **File → Open files…** (Ctrl+O), drag two files onto the window, or right-click them in the file manager.
- **View** switches between *Edit* (editable, files up to 32 MiB), *Split* and *Inline* (read-only, any size) and *Preview*. Images and other binary files open in Preview automatically.
- **F7 / Shift+F7** (or Alt+↓ / Alt+↑) jump between differences. **Alt+→ / Alt+←** copy the block at the cursor to the other side.
- The toolbar in the middle holds every button: each side has Save, then arrows that copy the current block (the one at the cursor, marked with a bar) to the other side and move to the previous or next difference; the double arrow replaces every difference. Past the last difference of a file opened from a folder comparison, Seam offers to save and then opens the next file that differs.
- **Ctrl+F / Ctrl+H** open find and replace, **Ctrl+S** saves the focused side, and **Ctrl+Shift+S** saves both.
- **View → Diff options…** can ignore whitespace, case, carriage returns, blank lines, or lines that match a regex.
- **File → Export patch…** writes a unified diff that works with `patch` and `git apply`.
- Seam watches open files. A pane without edits reloads by itself. A pane with edits shows a notice, and saving asks before overwriting a newer file on disk or recreating a deleted one.

### Folders

- **File → Open folders…** (Ctrl+Shift+O). Entries are matched by relative path. Click anywhere on a row to select it; double-click a file (or press Enter) to open it in a new tab. A file that exists on only one side opens against an empty file, so you can copy it across right away.
- **Folder → Show** chooses which statuses are listed (Identical, Changed, Left only, …).
- To act on entries, select rows (Ctrl/Shift-click, or Ctrl+A) and use the toolbar above the list, the **Folder** menu or the right-click menu. You can copy to either side, move to the Trash, open with the default application, show in the file manager, or compare with Git. Toolbar buttons that cannot act on the selection are disabled.
- Collapsed folders, the scroll position, the selection and the name filter survive a rescan and a reload of the window; they are kept until Seam quits.
- **Folder → Sync …** shows a plan (new, overwritten and deleted entries) before it writes anything.
- **Ctrl+F** filters names, and **Ctrl+Shift+F** searches file contents (plain text or regex).
- **Folder → Folder filters…** excludes names and paths such as `.git`, `node_modules` or `*.log`.

### Git

**File → Compare with Git revision…** (Ctrl+Shift+G) compares a working file or folder with HEAD, a branch, a tag, or one of the last 30 commits that touched it. The revision opens as a read-only copy.

To use Seam as your merge tool:

```bash
git config --global mergetool.seam.cmd 'seam "$LOCAL" "$BASE" "$REMOTE" --output "$MERGED"'
git config --global merge.tool seam
git mergetool
```

In merge-tool mode, Seam applies every non-conflicting change, marks conflicts in red, and exits when you close the window.

### Preferences

**Edit → Preferences…** (Ctrl+,) covers:

- the interface language
- editor font size, syntax highlighting, visible whitespace and the minimap
- watching open files and reloading them automatically
- default diff options for new tabs
- folder comparison: quick compare, and which differences count as *Equivalent*

### Tabs and windows

Seam runs as a single window. Comparisons opened later, from the file manager, the terminal or the folder view, appear as new tabs:

- **Ctrl+T** opens a new tab, and **Ctrl+W** (or a middle-click) closes one. The button next to **+** (or **File → Close all except folder comparisons**) closes every file tab and keeps the folder comparisons.
- **Ctrl+Tab** switches tabs.
- Set `SEAM_NEW_INSTANCE=1` to force a separate window.

## Building from source

You need Node.js 22, rustup (the toolchain is pinned in `rust-toolchain.toml`) and the Tauri system libraries. On Ubuntu 24.04:

```bash
sudo apt install build-essential pkg-config curl wget file libssl-dev \
  libwebkit2gtk-4.1-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev
npm ci
npm run tauri -- dev                     # run in development mode
npm run tauri -- build --bundles deb     # build the .deb into src-tauri/target/release/bundle/deb/
```

Checks:

```bash
npm run lint                                                    # TypeScript, formatting, translations
cargo test --release --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --release --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

To use a locally built binary with the file manager actions without installing the package, run `python3 integration/install-user.py`. It installs the program, a menu entry with its icon, and the file manager actions into `~/.local/share`, and reads the binary from `release/seam`, so copy `src-tauri/target/release/seam` there first. It refuses to run while the Debian package is installed, because the file manager would then show every item twice; `python3 integration/install-user.py --uninstall` removes a per-user install, for example after installing the package.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes how the engine, the views and the IPC commands fit together.

## Translations

Interface strings use their English text as the key, through `t()` in [src/i18n.ts](src/i18n.ts). The Thai text lives in [src/locales/th.ts](src/locales/th.ts). `npm run i18n:check` lists strings that are missing a translation. Contributions of other languages are welcome.

## License

[MIT](LICENSE) © 2026 Goragod Wiriya
