import { lang, resolveLang, setLang, t } from "./i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { homeDir } from "@tauri-apps/api/path";
import { listen } from "@tauri-apps/api/event";
import { CopyX, FileDiff, Folder, Plus, X } from "lucide-react";
import { api, type Paths, type Side, type Theme } from "./protocol";
import { MenuBar, SideActionIcon, type MenuDef } from "./Menu";
import FolderFilters, { patterns, readFilters } from "./FolderFilters";
import { forgetMemory } from "./Folders";
import Preferences from "./Preferences";
import { GitDialog, MergeDialog } from "./Dialogs";
import { readPrefs, savePrefs, type Prefs } from "./prefs";
import { statusNames } from "./FolderFilters";
import type { FolderStatus } from "./protocol";
import Tab, {
  type PairExtras,
  type TabCommands,
  type TabInfo,
  type TabRequest,
  type TabRequestBody,
} from "./Tab";
import { basename, empty, native, parentOf, save, saved } from "./util";

type Recent = [string, string];
interface TabState extends TabInfo {
  id: number;
  request?: TabRequest;
}
const blank = (id: number, request?: TabRequest): TabState => ({
  id,
  request,
  paths: empty,
  dirty: false,
  folder: false,
  kind: "empty",
  view: "edit",
  editing: false,
  selected: 0,
  three: false,
  deleted: false,
  files: false,
});
/** Tabs as stored for this session, so a reload of the window brings them back. */
interface StoredTab {
  id: number;
  paths: Paths;
  files: boolean;
  origin?: { tab: number; path: string };
}
const SESSION_KEY = "seam.tabs";
function restoreSession(): { tabs: TabState[]; active: number; seq: number } | undefined {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
    const list: StoredTab[] = Array.isArray(raw?.tabs) ? raw.tabs : [];
    if (!list.length) return undefined;
    let seq = 0;
    const tabs = list.map((x) =>
      blank(
        x.id,
        x.paths.left || x.paths.right
          ? { seq: ++seq, kind: "pair", paths: x.paths, files: x.files, origin: x.origin }
          : undefined,
      ),
    );
    const active = tabs.some((x) => x.id === raw.active) ? raw.active : tabs[0].id;
    return { tabs, active, seq };
  } catch {
    return undefined;
  }
}
function storeSession(tabs: TabState[], active: number) {
  // Three-way merges and Git revisions open temporary files: they are not brought back.
  const kept: StoredTab[] = tabs
    .filter((x) => !x.three && !x.labels?.left)
    .map((x) => ({ id: x.id, paths: x.paths, files: x.files, origin: x.origin }));
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ tabs: kept, active }));
  } catch {
    /* ignore */
  }
}
const sameInfo = (x: TabInfo, i: TabInfo) =>
  x.paths.left === i.paths.left &&
  x.paths.right === i.paths.right &&
  x.labels?.left === i.labels?.left &&
  x.origin?.tab === i.origin?.tab &&
  x.origin?.path === i.origin?.path &&
  (
    ["dirty", "folder", "kind", "view", "editing", "selected", "three", "deleted", "files"] as const
  ).every((k) => x[k] === i[k]);
function title(paths: Paths, x?: { three: boolean; labels?: Partial<Record<Side, string>> }) {
  if (x?.three) return t("Merge {name}", { name: basename(paths.right) });
  if (x?.labels?.left) return basename(paths.right) + " ↔ " + x.labels.left.split(" · ")[0];
  const [l, r] = [basename(paths.left), basename(paths.right)];
  if (!paths.left && !paths.right) return t("New comparison");
  if (!paths.left || !paths.right) return l || r;
  return l === r ? l : l + " ↔ " + r;
}

export default function App() {
  const [folderFilters, setFolderFilters] = useState(readFilters);
  const [editFilters, setEditFilters] = useState(false);
  const [exclusions, setExclusions] = useState(() => patterns(folderFilters.rules));
  const [exclusionsVersion, setExclusionsVersion] = useState(0);
  const [theme, setTheme] = useState<Theme>(() => saved("theme", "system"));
  const [systemDark, setSystemDark] = useState(
    () => matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const activeTheme = theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const commands = useRef<Record<number, TabCommands>>({});
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  const [systemLocale, setSystemLocale] = useState("");
  const [, setShownLang] = useState(lang());
  useEffect(() => {
    if (native)
      void api
        .systemLocale()
        .then(setSystemLocale)
        .catch(() => {});
  }, []);
  // Every component reads the language at render, so a state change re-renders the window.
  useEffect(() => {
    const next = resolveLang(prefs.language, systemLocale);
    setLang(next);
    setShownLang(next);
  }, [prefs.language, systemLocale]);
  const [editPrefs, setEditPrefs] = useState(false);
  const [gitFor, setGitFor] = useState<string>();
  const [mergeOpen, setMergeOpen] = useState(false);
  /** The path the Git dialog starts from: the working (right) side of the active tab. */
  const gitTarget = () => {
    const x = tabsRef.current.find((x) => x.id === activeRef.current);
    return x?.paths.right || x?.paths.left || "";
  };
  const [history, setHistory] = useState<Recent[]>(() => {
    const stored = saved<unknown>("recent", []);
    return Array.isArray(stored)
      ? stored
          .filter(
            (v): v is Recent =>
              Array.isArray(v) && v.length === 2 && v.every((p) => typeof p === "string"),
          )
          .slice(0, 8)
      : [];
  });
  const [restored] = useState(restoreSession);
  const [tabs, setTabs] = useState<TabState[]>(() => restored?.tabs ?? [blank(1)]);
  const [active, setActive] = useState(restored?.active ?? 1);
  const [hover, setHover] = useState<Side>();
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  const nextId = useRef(restored ? Math.max(...restored.tabs.map((x) => x.id)) + 1 : 2);
  const seq = useRef(restored?.seq ?? 0);
  useEffect(() => storeSession(tabs, active), [tabs, active]);

  const request = useCallback(
    (id: number, r: TabRequestBody) =>
      setTabs((ts) =>
        ts.map((x) => (x.id === id ? { ...x, request: { ...r, seq: ++seq.current } } : x)),
      ),
    [],
  );
  /** Opens a pair: focuses a tab that already shows it, reuses an empty active tab, or adds a tab. */
  const openPaths = useCallback(
    (pair: Paths, files = false, extras: PairExtras = {}) => {
      const list = tabsRef.current;
      const same = list.find(
        (x) => pair.left && x.paths.left === pair.left && x.paths.right === pair.right,
      );
      if (same) {
        setActive(same.id);
        return;
      }
      const current = list.find((x) => x.id === activeRef.current);
      if (current && !current.paths.left && !current.paths.right) {
        request(current.id, { kind: "pair", paths: pair, files, ...extras });
        return;
      }
      const id = nextId.current++;
      setTabs((ts) => [
        ...ts,
        blank(id, { seq: ++seq.current, kind: "pair", paths: pair, files, ...extras }),
      ]);
      setActive(id);
    },
    [request],
  );
  const newTab = useCallback(() => {
    const id = nextId.current++;
    setTabs((ts) => [...ts, blank(id)]);
    setActive(id);
  }, []);
  const closeTab = useCallback(async (id: number) => {
    const tab = tabsRef.current.find((x) => x.id === id);
    if (!tab) return;
    if (
      tab.dirty &&
      !(await ask(t("“{name}” has unsaved changes. Close it?", { name: title(tab.paths) }), {
        title: t("Unsaved changes"),
        kind: "warning",
        okLabel: t("Close without saving"),
        cancelLabel: t("Cancel"),
      }).catch(() => false))
    )
      return;
    if (native) void api.clear(id).catch(() => {});
    forgetMemory(id);
    const list = tabsRef.current;
    const index = list.findIndex((x) => x.id === id);
    let rest = list.filter((x) => x.id !== id);
    if (!rest.length) rest = [blank(nextId.current++)];
    setTabs(rest);
    if (activeRef.current === id) setActive(rest[Math.min(index, rest.length - 1)].id);
  }, []);
  /** Closes every tab that is not a folder comparison; one question covers unsaved edits. */
  const closeExceptFolders = useCallback(async () => {
    const closing = tabsRef.current.filter((x) => x.kind !== "folder");
    if (!closing.length) return;
    const unsaved = closing.filter((x) => x.dirty).length;
    if (
      unsaved &&
      !(await ask(t("{n} tab(s) have unsaved changes. Close them anyway?", { n: unsaved }), {
        title: t("Unsaved changes"),
        kind: "warning",
        okLabel: t("Close without saving"),
        cancelLabel: t("Cancel"),
      }).catch(() => false))
    )
      return;
    const ids = new Set(closing.map((x) => x.id));
    for (const id of ids) {
      if (native) void api.clear(id).catch(() => {});
      forgetMemory(id);
    }
    let rest = tabsRef.current.filter((x) => !ids.has(x.id));
    if (!rest.length) rest = [blank(nextId.current++)];
    setTabs(rest);
    if (ids.has(activeRef.current)) {
      // Go back to the folder the active file came from, when it is still open.
      const from = tabsRef.current.find((x) => x.id === activeRef.current)?.origin?.tab;
      setActive(rest.find((x) => x.id === from)?.id ?? rest[0].id);
    }
  }, []);
  const onInfo = useCallback((id: number, info: TabInfo) => {
    // Tabs report after every render; only a real change may update state.
    setTabs((ts) => {
      const i = ts.findIndex((x) => x.id === id);
      if (i < 0 || sameInfo(ts[i], info)) return ts;
      const next = [...ts];
      next[i] = { ...ts[i], ...info };
      return next;
    });
  }, []);
  const remember = useCallback((pair: Paths) => {
    setHistory((prev) => {
      const next = [
        [pair.left, pair.right] as Recent,
        ...prev.filter(([l, r]) => l !== pair.left || r !== pair.right),
      ].slice(0, 8);
      save("recent", next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!native) return;
    let alive = true;
    const pair = ([left, right]: string[]) => ({ left, right: right ?? "" });
    // Three paths open a three-way merge (local, base, remote), as git mergetool passes them.
    const launch = (p: string[], output?: string | null) => {
      if (p.length === 3)
        openPaths({ left: p[0], right: p[2] }, true, {
          three: { base: p[1], output: output || undefined },
        });
      else if (p[0]) openPaths(pair(p));
    };
    void Promise.all([api.launch(), api.launchOutput()])
      // After a reload the restored tabs already hold what was opened at launch.
      .then(([p, output]) => alive && !restored && launch(p, output))
      .catch(() => {});
    // Later launches (file manager actions, GTK open buttons) arrive here.
    const opened = listen<string[]>("open-paths", ({ payload }) => {
      if (alive && payload[0]) launch(payload);
    });
    const drops = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!alive) return;
      if (payload.type === "leave") {
        setHover(undefined);
        return;
      }
      const side =
        payload.position.x / window.devicePixelRatio < window.innerWidth / 2 ? "left" : "right";
      if (payload.type === "drop") {
        setHover(undefined);
        if (payload.paths.length >= 2)
          openPaths({ left: payload.paths[0], right: payload.paths[1] });
        else if (payload.paths[0])
          request(activeRef.current, {
            kind: "assign",
            side,
            path: payload.paths[0],
          });
      } else setHover(side);
    });
    const close = getCurrentWindow().onCloseRequested(async (e) => {
      const unsaved = tabsRef.current.filter((x) => x.dirty).length;
      if (
        unsaved &&
        !(await ask(t("{n} tab(s) have unsaved changes. Close Seam anyway?", { n: unsaved }), {
          title: t("Unsaved changes"),
          kind: "warning",
          okLabel: t("Close without saving"),
          cancelLabel: t("Cancel"),
        }).catch(() => false))
      )
        e.preventDefault();
    });
    return () => {
      alive = false;
      for (const off of [opened, drops, close]) void off.then((f) => f()).catch(() => {});
    };
  }, [openPaths, request]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      const tab = tabsRef.current.find((x) => x.id === activeRef.current);
      const cmd = commands.current[activeRef.current];
      // Shortcuts that work without Ctrl, or that Monaco would otherwise take.
      if (e.key === "F5" && tab?.kind !== "empty") {
        e.preventDefault();
        cmd?.refresh();
        return;
      }
      if (!e.ctrlKey || e.altKey) return;
      const list = tabsRef.current;
      const i = list.findIndex((x) => x.id === activeRef.current);
      const key = e.key.toLowerCase();
      if (key === "o") void api.choosePaths(e.shiftKey, lang()).catch(() => {});
      else if (key === "q")
        void getCurrentWindow()
          .close()
          .catch(() => {});
      else if (key === "s" && e.shiftKey) cmd?.merge()?.saveAll();
      else if (key === "f" && tab?.kind === "folder")
        e.shiftKey ? cmd?.folder()?.search() : cmd?.folder()?.filter();
      else if (key === "g" && e.shiftKey) setGitFor(gitTarget());
      else if (key === ",") setEditPrefs(true);
      else if (e.key === "x" || e.key === "T") newTab();
      else if (e.key === "w" || e.key === "W") void closeTab(activeRef.current);
      else if (e.key === "PageDown" || (e.key === "Tab" && !e.shiftKey))
        setActive(list[(i + 1) % list.length].id);
      else if (e.key === "PageUp" || (e.key === "Tab" && e.shiftKey))
        setActive(list[(i - 1 + list.length) % list.length].id);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [newTab, closeTab]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const toggleStatus = (status: FolderStatus) => {
    const statuses = folderFilters.statuses.includes(status)
      ? folderFilters.statuses.filter((s) => s !== status)
      : [...folderFilters.statuses, status];
    const next = { ...folderFilters, statuses };
    save("folderFilters", next);
    setFolderFilters(next);
  };
  const chooseTheme = (x: Theme) => {
    setTheme(x);
    save("theme", x);
  };
  const tab = tabs.find((x) => x.id === active);
  // The window title names what the visible tab compares, then where it lives.
  const [home, setHome] = useState("");
  useEffect(() => {
    if (native)
      void homeDir()
        .then((h) => setHome(h.replace(/\/+$/, "")))
        .catch(() => {});
  }, []);
  const windowTitle = (() => {
    if (!tab || (!tab.paths.left && !tab.paths.right)) return "Seam";
    const short = (p: string) =>
      home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p;
    const where = [
      ...new Set(
        (tab.labels?.left ? [tab.paths.right] : [tab.paths.left, tab.paths.right])
          .filter(Boolean)
          .map((p) => short(parentOf(p) || p)),
      ),
    ].join(" ↔ ");
    return (tab.dirty ? "● " : "") + title(tab.paths, tab) + " — " + where + " — Seam";
  })();
  useEffect(() => {
    if (native)
      void getCurrentWindow()
        .setTitle(windowTitle)
        .catch(() => {});
    else document.title = windowTitle;
  }, [windowTitle]);
  const cmd = () => commands.current[active];
  const canCloseOthers = tabs.some(
    (x) => x.kind !== "folder" && (tabs.length > 1 || x.kind !== "empty"),
  );
  const merge = () => cmd()?.merge();
  const folder = () => cmd()?.folder();
  const isFile = tab?.kind === "file";
  const isFolder = tab?.kind === "folder";
  const editing = !!tab?.editing;
  const run = (action: string) => () => merge()?.run(action);
  const menus: MenuDef[] = [
    {
      label: t("File"),
      items: [
        {
          label: t("Open files…"),
          shortcut: "Ctrl+O",
          disabled: !native,
          run: () => void api.choosePaths(false, lang()),
        },
        {
          label: t("Open folders…"),
          shortcut: "Ctrl+Shift+O",
          disabled: !native,
          run: () => void api.choosePaths(true, lang()),
        },
        {
          label: t("Recent"),
          items: history.map(([left, right]) => ({
            label: basename(left) + " → " + basename(right),
            run: () => openPaths({ left, right }),
          })),
        },
        { label: t("New tab"), shortcut: "Ctrl+T", run: newTab },
        "-",
        {
          label: t("Compare with Git revision…"),
          shortcut: "Ctrl+Shift+G",
          disabled: !native,
          run: () => setGitFor(gitTarget()),
        },
        { label: t("Three-way merge…"), disabled: !native, run: () => setMergeOpen(true) },
        "-",
        { label: t("Save"), shortcut: "Ctrl+S", disabled: !editing, run: () => merge()?.save() },
        {
          label: t("Save left"),
          disabled: !editing || !!tab?.three,
          run: () => merge()?.save("left"),
        },
        {
          label: t("Save right"),
          disabled: !editing || !!tab?.three,
          run: () => merge()?.save("right"),
        },
        {
          label: t("Save all"),
          shortcut: "Ctrl+Shift+S",
          disabled: !editing,
          run: () => merge()?.saveAll(),
        },
        {
          label: t("Export patch…"),
          disabled: !editing || !!tab?.three,
          run: () => merge()?.exportPatch(),
        },
        { label: t("Reload from disk"), disabled: !editing, run: () => cmd()?.reload() },
        "-",
        { label: t("Close tab"), shortcut: "Ctrl+W", run: () => void closeTab(active) },
        {
          label: t("Close all except folder comparisons"),
          disabled: !canCloseOthers,
          run: () => void closeExceptFolders(),
        },
        {
          label: t("Quit"),
          shortcut: "Ctrl+Q",
          disabled: !native,
          run: () => void getCurrentWindow().close(),
        },
      ],
    },
    {
      label: t("Edit"),
      items: [
        { label: t("Undo"), shortcut: "Ctrl+Z", disabled: !editing, run: run("undo") },
        { label: t("Redo"), shortcut: "Ctrl+Shift+Z", disabled: !editing, run: run("redo") },
        "-",
        {
          label: t("Find…"),
          shortcut: "Ctrl+F",
          disabled: !editing && !isFolder,
          run: isFolder ? () => folder()?.filter() : run("actions.find"),
        },
        {
          label: t("Replace…"),
          shortcut: "Ctrl+H",
          disabled: !editing,
          run: run("editor.action.startFindReplaceAction"),
        },
        {
          label: t("Find next"),
          shortcut: "F3",
          disabled: !editing,
          run: run("editor.action.nextMatchFindAction"),
        },
        {
          label: t("Find previous"),
          shortcut: "Shift+F3",
          disabled: !editing,
          run: run("editor.action.previousMatchFindAction"),
        },
        "-",
        {
          label: t("Go to line…"),
          shortcut: "Ctrl+G",
          disabled: !editing,
          run: run("editor.action.gotoLine"),
        },
        "-",
        { label: t("Preferences…"), shortcut: "Ctrl+,", run: () => setEditPrefs(true) },
      ],
    },
    {
      label: t("View"),
      items: [
        ...(
          [
            ["edit", t("Edit (side by side)")],
            ["split", t("Split (read-only, any size)")],
            ["inline", t("Inline (read-only)")],
            ["preview", t("Preview (images, binary)")],
          ] as const
        ).map(([v, label]) => ({
          label,
          checked: tab?.view === v,
          disabled: isFolder,
          run: () => cmd()?.setView(v),
        })),
        "-",
        { label: t("Diff options…"), disabled: isFolder, run: () => cmd()?.toggleOptions() },
        {
          label: t("Swap sides"),
          disabled: tab?.kind === "empty" || !!tab?.three,
          run: () => cmd()?.swap(),
        },
        {
          label: t("Refresh"),
          shortcut: "F5",
          disabled: tab?.kind === "empty",
          run: () => cmd()?.refresh(),
        },
        "-",
        {
          label: t("Theme"),
          items: (["system", "light", "dark", "monokai"] as const).map((x) => ({
            label: t(x[0].toUpperCase() + x.slice(1)),
            checked: theme === x,
            run: () => chooseTheme(x),
          })),
        },
      ],
    },
    {
      label: t("Changes"),
      items: [
        {
          label: t("Next difference"),
          shortcut: "F7",
          disabled: !isFile,
          run: () => (editing ? merge()?.next() : cmd()?.nav(true)),
        },
        {
          label: t("Previous difference"),
          shortcut: "Shift+F7",
          disabled: !isFile,
          run: () => (editing ? merge()?.prev() : cmd()?.nav(false)),
        },
        "-",
        {
          label: tab?.three ? t("Take Local block") : t("Copy block to right"),
          icon: !tab?.three && <SideActionIcon action="copy" side="right" />,
          shortcut: "Alt+→",
          disabled: !editing,
          run: () => merge()?.push("right"),
        },
        {
          label: tab?.three ? t("Take Remote block") : t("Copy block to left"),
          icon: !tab?.three && <SideActionIcon action="copy" side="left" />,
          shortcut: "Alt+←",
          disabled: !editing,
          run: () => merge()?.push("left"),
        },
        {
          label: t("Copy block to right, then next"),
          icon: <SideActionIcon action="next" side="right" />,
          disabled: !editing || !!tab?.three,
          run: () => merge()?.step?.("right", true),
        },
        {
          label: t("Copy block to left, then next"),
          icon: <SideActionIcon action="next" side="left" />,
          disabled: !editing || !!tab?.three,
          run: () => merge()?.step?.("left", true),
        },
        {
          label: t("Copy all to right"),
          icon: <SideActionIcon action="all" side="right" />,
          disabled: !editing || !!tab?.three,
          run: () => merge()?.pushAll?.("right"),
        },
        {
          label: t("Copy all to left"),
          icon: <SideActionIcon action="all" side="left" />,
          disabled: !editing || !!tab?.three,
          run: () => merge()?.pushAll?.("left"),
        },
        "-",
        {
          label: t("Next conflict"),
          disabled: !tab?.three,
          run: () => merge()?.nextConflict?.(true),
        },
        {
          label: t("Previous conflict"),
          disabled: !tab?.three,
          run: () => merge()?.nextConflict?.(false),
        },
        {
          label: t("Merge all non-conflicting changes"),
          disabled: !tab?.three,
          run: () => merge()?.mergeAll?.(),
        },
      ],
    },
    {
      label: t("Folder"),
      items: [
        {
          label: t("Copy selection to right"),
          icon: <SideActionIcon action="copy" side="right" />,
          disabled: !isFolder || !tab?.selected,
          run: () => folder()?.copy("left"),
        },
        {
          label: t("Copy selection to left"),
          icon: <SideActionIcon action="copy" side="left" />,
          disabled: !isFolder || !tab?.selected,
          run: () => folder()?.copy("right"),
        },
        {
          label: t("Delete selection on left…"),
          icon: <SideActionIcon action="delete" side="left" />,
          danger: true,
          disabled: !isFolder || !tab?.selected,
          run: () => folder()?.remove("left"),
        },
        {
          label: t("Delete selection on right…"),
          icon: <SideActionIcon action="delete" side="right" />,
          danger: true,
          disabled: !isFolder || !tab?.selected,
          run: () => folder()?.remove("right"),
        },
        "-",
        {
          label: t("Select all"),
          shortcut: "Ctrl+A",
          disabled: !isFolder,
          run: () => folder()?.selectAll(),
        },
        {
          label: t("Clear selection"),
          shortcut: "Esc",
          disabled: !isFolder || !tab?.selected,
          run: () => folder()?.clearSelection(),
        },
        {
          label: t("Filter names…"),
          shortcut: "Ctrl+F",
          disabled: !isFolder,
          run: () => folder()?.filter(),
        },
        {
          label: t("Search in file contents…"),
          shortcut: "Ctrl+Shift+F",
          disabled: !isFolder,
          run: () => folder()?.search(),
        },
        "-",
        {
          label: t("Show"),
          items: (Object.keys(statusNames) as FolderStatus[]).map((status) => ({
            label: statusNames[status],
            checked: folderFilters.statuses.includes(status),
            keepOpen: true,
            run: () => toggleStatus(status),
          })),
        },
        "-",
        {
          label: t("Sync left → right…"),
          icon: <SideActionIcon action="sync" side="right" />,
          disabled: !isFolder,
          run: () => folder()?.sync("left"),
        },
        {
          label: t("Sync right → left…"),
          icon: <SideActionIcon action="sync" side="left" />,
          disabled: !isFolder,
          run: () => folder()?.sync("right"),
        },
        "-",
        { label: t("Refresh"), shortcut: "F5", disabled: !isFolder, run: () => cmd()?.refresh() },
        { label: t("Folder filters…"), run: () => setEditFilters(true) },
        { label: t("Comparison options…"), run: () => setEditPrefs(true) },
      ],
    },
  ];
  return (
    <div className="app" data-theme={activeTheme}>
      <header className="app-tools">
        <MenuBar menus={menus} />
        <nav className="tabs" role="tablist" aria-label={t("Comparisons")}>
          {tabs.map((x) => (
            <div
              key={x.id}
              role="tab"
              aria-selected={x.id === active}
              className={"tab" + (x.id === active ? " active" : "")}
              title={
                x.paths.left || x.paths.right ? x.paths.left + "\n" + x.paths.right : undefined
              }
              onClick={() => setActive(x.id)}
              onAuxClick={(e) => e.button === 1 && void closeTab(x.id)}
            >
              {x.folder ? <Folder size={14} /> : <FileDiff size={14} />}
              <span className="tab-title">
                {x.deleted && (
                  <b className="tab-deleted" title={t("A file in this tab was deleted on disk")}>
                    ⚠{" "}
                  </b>
                )}
                {x.dirty && <b className="tab-dirty">● </b>}
                {title(x.paths, x)}
              </span>
              <button
                className="tab-close"
                aria-label={t("Close {name}", { name: title(x.paths, x) })}
                title={t("Close tab (Ctrl+W)")}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(x.id);
                }}
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <button
            className="square tab-new"
            title={t("New tab (Ctrl+T)")}
            aria-label={t("New tab")}
            onClick={newTab}
          >
            <Plus size={15} />
          </button>
          <button
            className="square tab-new"
            title={t("Close all except folder comparisons")}
            aria-label={t("Close all except folder comparisons")}
            disabled={!canCloseOthers}
            onClick={() => void closeExceptFolders()}
          >
            <CopyX size={15} />
          </button>
        </nav>
      </header>
      {tabs.map((x) => (
        <Tab
          key={x.id}
          id={x.id}
          active={x.id === active}
          theme={activeTheme}
          request={x.request}
          hover={hover}
          exclusions={exclusions}
          exclusionsVersion={exclusionsVersion}
          statuses={folderFilters.statuses}
          onInfo={onInfo}
          onRemember={remember}
          onOpen={(pair, files, extras) => openPaths(pair, files, extras)}
          onNeighbour={(tab, path, forward) =>
            commands.current[tab]?.folder()?.neighbour(path, forward) ?? Promise.resolve(undefined)
          }
          commands={commands}
          prefs={prefs}
          onGit={(path) => setGitFor(path)}
        />
      ))}
      {editPrefs && (
        <Preferences
          value={prefs}
          onClose={() => setEditPrefs(false)}
          onApply={(next) => {
            if (JSON.stringify(next.folder) !== JSON.stringify(prefs.folder))
              setExclusionsVersion((v) => v + 1);
            savePrefs(next);
            setPrefs(next);
            setEditPrefs(false);
          }}
        />
      )}
      {gitFor !== undefined && (
        <GitDialog
          initial={gitFor}
          onClose={() => setGitFor(undefined)}
          onCompare={(pair, labels) => {
            setGitFor(undefined);
            openPaths(pair, true, { labels, readOnly: { left: true } });
          }}
        />
      )}
      {mergeOpen && (
        <MergeDialog
          onClose={() => setMergeOpen(false)}
          onOpen={(local, base, remote, output) => {
            setMergeOpen(false);
            openPaths({ left: local, right: remote }, true, {
              three: { base, output: output || undefined },
            });
          }}
        />
      )}
      {editFilters && (
        <FolderFilters
          value={folderFilters}
          onClose={() => setEditFilters(false)}
          onApply={(next) => {
            const enabled = patterns(next.rules);
            if (JSON.stringify(enabled) !== JSON.stringify(exclusions)) {
              setExclusions(enabled);
              setExclusionsVersion((v) => v + 1);
            }
            save("folderFilters", next);
            setFolderFilters(next);
            setEditFilters(false);
          }}
        />
      )}
    </div>
  );
}
