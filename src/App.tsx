import { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { FileDiff, Folder, Plus, X } from "lucide-react";
import { api, type Paths, type Side, type Theme } from "./protocol";
import { MenuBar, type MenuDef } from "./Menu";
import FolderFilters, { patterns, readFilters } from "./FolderFilters";
import Tab, {
  type TabCommands,
  type TabInfo,
  type TabRequest,
  type TabRequestBody,
} from "./Tab";
import { basename, empty, native, save, saved } from "./util";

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
  showPaths: false,
});
const sameInfo = (t: TabInfo, i: TabInfo) =>
  t.paths.left === i.paths.left &&
  t.paths.right === i.paths.right &&
  (["dirty", "folder", "kind", "view", "editing", "selected", "showPaths"] as const).every((k) => t[k] === i[k]);
function title(paths: Paths) {
  const [l, r] = [basename(paths.left), basename(paths.right)];
  if (!paths.left && !paths.right) return "New comparison";
  if (!paths.left || !paths.right) return l || r;
  return l === r ? l : l + " ↔ " + r;
}

export default function App() {
  const [folderFilters, setFolderFilters] = useState(readFilters);
  const [editFilters, setEditFilters] = useState(false);
  const [exclusions, setExclusions] = useState(() =>
    patterns(folderFilters.rules),
  );
  const [exclusionsVersion, setExclusionsVersion] = useState(0);
  const [theme, setTheme] = useState<Theme>(() => saved("theme", "system"));
  const [systemDark, setSystemDark] = useState(
    () => matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const activeTheme =
    theme === "system" ? (systemDark ? "dark" : "light") : theme;
  const commands = useRef<Record<number, TabCommands>>({});
  const [history, setHistory] = useState<Recent[]>(() => {
    const stored = saved<unknown>("recent", []);
    return Array.isArray(stored)
      ? stored
          .filter(
            (v): v is Recent =>
              Array.isArray(v) &&
              v.length === 2 &&
              v.every((p) => typeof p === "string"),
          )
          .slice(0, 8)
      : [];
  });
  const [tabs, setTabs] = useState<TabState[]>(() => [blank(1)]);
  const [active, setActive] = useState(1);
  const [hover, setHover] = useState<Side>();
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  const nextId = useRef(2);
  const seq = useRef(0);

  const request = useCallback(
    (id: number, r: TabRequestBody) =>
      setTabs((ts) =>
        ts.map((t) =>
          t.id === id
            ? { ...t, request: { ...r, seq: ++seq.current } }
            : t,
        ),
      ),
    [],
  );
  /** Opens a pair: focuses a tab that already shows it, reuses an empty active tab, or adds a tab. */
  const openPaths = useCallback(
    (pair: Paths, files = false) => {
      const list = tabsRef.current;
      const same = list.find(
        (t) =>
          pair.left &&
          t.paths.left === pair.left &&
          t.paths.right === pair.right,
      );
      if (same) {
        setActive(same.id);
        return;
      }
      const current = list.find((t) => t.id === activeRef.current);
      if (current && !current.paths.left && !current.paths.right) {
        request(current.id, { kind: "pair", paths: pair, files });
        return;
      }
      const id = nextId.current++;
      setTabs((ts) => [
        ...ts,
        blank(id, { seq: ++seq.current, kind: "pair", paths: pair, files }),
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
    const tab = tabsRef.current.find((t) => t.id === id);
    if (!tab) return;
    if (
      tab.dirty &&
      !(await ask("“" + title(tab.paths) + "” has unsaved changes. Close it?", {
        title: "Unsaved changes",
        kind: "warning",
        okLabel: "Close without saving",
        cancelLabel: "Cancel",
      }).catch(() => false))
    )
      return;
    if (native) void api.clear(id).catch(() => {});
    const list = tabsRef.current;
    const index = list.findIndex((t) => t.id === id);
    let rest = list.filter((t) => t.id !== id);
    if (!rest.length) rest = [blank(nextId.current++)];
    setTabs(rest);
    if (activeRef.current === id)
      setActive(rest[Math.min(index, rest.length - 1)].id);
  }, []);
  const onInfo = useCallback((id: number, info: TabInfo) => {
    // Tabs report after every render; only a real change may update state.
    setTabs((ts) => {
      const i = ts.findIndex((t) => t.id === id);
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
    void api
      .launch()
      .then((p) => alive && p[0] && openPaths(pair(p)))
      .catch(() => {});
    // Later launches (file manager actions, GTK open buttons) arrive here.
    const opened = listen<string[]>("open-paths", ({ payload }) => {
      if (alive && payload[0]) openPaths(pair(payload));
    });
    const drops = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!alive) return;
      if (payload.type === "leave") {
        setHover(undefined);
        return;
      }
      const side =
        payload.position.x / window.devicePixelRatio < window.innerWidth / 2
          ? "left"
          : "right";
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
      const unsaved = tabsRef.current.filter((t) => t.dirty).length;
      if (
        unsaved &&
        !(await ask(
          unsaved + " tab(s) have unsaved changes. Close Seam anyway?",
          {
            title: "Unsaved changes",
            kind: "warning",
            okLabel: "Close without saving",
            cancelLabel: "Cancel",
          },
        ).catch(() => false))
      )
        e.preventDefault();
    });
    return () => {
      alive = false;
      for (const off of [opened, drops, close])
        void off.then((f) => f()).catch(() => {});
    };
  }, [openPaths, request]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      const tab = tabsRef.current.find((t) => t.id === activeRef.current);
      const cmd = commands.current[activeRef.current];
      // Shortcuts that work without Ctrl, or that Monaco would otherwise take.
      if (e.key === "F5" && tab?.kind === "folder") {
        e.preventDefault();
        cmd?.refresh();
        return;
      }
      if (!e.ctrlKey || e.altKey) return;
      const list = tabsRef.current;
      const i = list.findIndex((t) => t.id === activeRef.current);
      const key = e.key.toLowerCase();
      if (key === "o") void api.choosePaths(e.shiftKey).catch(() => {});
      else if (key === "q") void getCurrentWindow().close().catch(() => {});
      else if (key === "l") cmd?.togglePaths();
      else if (key === "s" && e.shiftKey) cmd?.merge()?.saveAll();
      else if (key === "f" && tab?.kind === "folder") cmd?.folder()?.filter();
      else if (e.key === "t" || e.key === "T") newTab();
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
  const chooseTheme = (t: Theme) => {
    setTheme(t);
    save("theme", t);
  };
  const tab = tabs.find((t) => t.id === active);
  const cmd = () => commands.current[active];
  const merge = () => cmd()?.merge();
  const folder = () => cmd()?.folder();
  const isFile = tab?.kind === "file";
  const isFolder = tab?.kind === "folder";
  const editing = !!tab?.editing;
  const run = (action: string) => () => merge()?.run(action);
  const menus: MenuDef[] = [
    {
      label: "File",
      items: [
        { label: "Open files…", shortcut: "Ctrl+O", disabled: !native, run: () => void api.choosePaths(false) },
        { label: "Open folders…", shortcut: "Ctrl+Shift+O", disabled: !native, run: () => void api.choosePaths(true) },
        {
          label: "Recent",
          items: history.map(([left, right]) => ({
            label: basename(left) + " → " + basename(right),
            run: () => openPaths({ left, right }),
          })),
        },
        { label: "New tab", shortcut: "Ctrl+T", run: newTab },
        "-",
        { label: "Save", shortcut: "Ctrl+S", disabled: !editing, run: () => merge()?.save() },
        { label: "Save Original", disabled: !editing, run: () => merge()?.save("left") },
        { label: "Save Modified", disabled: !editing, run: () => merge()?.save("right") },
        { label: "Save all", shortcut: "Ctrl+Shift+S", disabled: !editing, run: () => merge()?.saveAll() },
        { label: "Export patch…", disabled: !editing, run: () => merge()?.exportPatch() },
        "-",
        { label: "Close tab", shortcut: "Ctrl+W", run: () => void closeTab(active) },
        { label: "Quit", shortcut: "Ctrl+Q", disabled: !native, run: () => void getCurrentWindow().close() },
      ],
    },
    {
      label: "Edit",
      items: [
        { label: "Undo", shortcut: "Ctrl+Z", disabled: !editing, run: run("undo") },
        { label: "Redo", shortcut: "Ctrl+Shift+Z", disabled: !editing, run: run("redo") },
        "-",
        { label: "Find…", shortcut: "Ctrl+F", disabled: !editing && !isFolder, run: isFolder ? () => folder()?.filter() : run("actions.find") },
        { label: "Replace…", shortcut: "Ctrl+H", disabled: !editing, run: run("editor.action.startFindReplaceAction") },
        { label: "Find next", shortcut: "F3", disabled: !editing, run: run("editor.action.nextMatchFindAction") },
        { label: "Find previous", shortcut: "Shift+F3", disabled: !editing, run: run("editor.action.previousMatchFindAction") },
        "-",
        { label: "Go to line…", shortcut: "Ctrl+G", disabled: !editing, run: run("editor.action.gotoLine") },
      ],
    },
    {
      label: "View",
      items: [
        ...(
          [
            ["edit", "Edit (Meld style)"],
            ["split", "Split (read-only, any size)"],
            ["inline", "Inline (read-only)"],
            ["preview", "Preview (images, binary)"],
          ] as const
        ).map(([v, label]) => ({
          label,
          checked: tab?.view === v,
          disabled: isFolder,
          run: () => cmd()?.setView(v),
        })),
        "-",
        { label: "Diff options…", disabled: isFolder, run: () => cmd()?.toggleOptions() },
        { label: "Path bar", shortcut: "Ctrl+L", checked: !!tab?.showPaths, run: () => cmd()?.togglePaths() },
        { label: "Swap sides", disabled: tab?.kind === "empty", run: () => cmd()?.swap() },
        "-",
        {
          label: "Theme",
          items: (["system", "light", "dark", "monokai"] as const).map((t) => ({
            label: t[0].toUpperCase() + t.slice(1),
            checked: theme === t,
            run: () => chooseTheme(t),
          })),
        },
      ],
    },
    {
      label: "Changes",
      items: [
        { label: "Next difference", shortcut: "F7", disabled: !isFile, run: () => (editing ? merge()?.next() : cmd()?.nav(true)) },
        { label: "Previous difference", shortcut: "Shift+F7", disabled: !isFile, run: () => (editing ? merge()?.prev() : cmd()?.nav(false)) },
        "-",
        { label: "Copy block to Modified", shortcut: "Alt+→", disabled: !editing, run: () => merge()?.push("right") },
        { label: "Copy block to Original", shortcut: "Alt+←", disabled: !editing, run: () => merge()?.push("left") },
      ],
    },
    {
      label: "Folder",
      items: [
        { label: "Copy selection to Modified", disabled: !isFolder || !tab?.selected, run: () => folder()?.copy("left") },
        { label: "Copy selection to Original", disabled: !isFolder || !tab?.selected, run: () => folder()?.copy("right") },
        { label: "Delete selection in Original…", danger: true, disabled: !isFolder || !tab?.selected, run: () => folder()?.remove("left") },
        { label: "Delete selection in Modified…", danger: true, disabled: !isFolder || !tab?.selected, run: () => folder()?.remove("right") },
        "-",
        { label: "Select all", shortcut: "Ctrl+A", disabled: !isFolder, run: () => folder()?.selectAll() },
        { label: "Clear selection", shortcut: "Esc", disabled: !isFolder || !tab?.selected, run: () => folder()?.clearSelection() },
        { label: "Filter names…", shortcut: "Ctrl+F", disabled: !isFolder, run: () => folder()?.filter() },
        "-",
        { label: "Refresh", shortcut: "F5", disabled: !isFolder, run: () => cmd()?.refresh() },
        { label: "Folder filters…", run: () => setEditFilters(true) },
      ],
    },
  ];
  return (
    <div className="app" data-theme={activeTheme}>
      <header className="app-tools">
        <MenuBar menus={menus} />
        <nav className="tabs" role="tablist" aria-label="Comparisons">
          {tabs.map((t) => (
            <div
              key={t.id}
              role="tab"
              aria-selected={t.id === active}
              className={"tab" + (t.id === active ? " active" : "")}
              title={
                t.paths.left || t.paths.right
                  ? t.paths.left + "\n" + t.paths.right
                  : undefined
              }
              onClick={() => setActive(t.id)}
              onAuxClick={(e) => e.button === 1 && void closeTab(t.id)}
            >
              {t.folder ? <Folder size={14} /> : <FileDiff size={14} />}
              <span className="tab-title">
                {t.dirty && <b className="tab-dirty">● </b>}
                {title(t.paths)}
              </span>
              <button
                className="tab-close"
                aria-label={"Close " + title(t.paths)}
                title="Close tab (Ctrl+W)"
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTab(t.id);
                }}
              >
                <X size={13} />
              </button>
            </div>
          ))}
          <button
            className="square tab-new"
            title="New tab (Ctrl+T)"
            aria-label="New tab"
            onClick={newTab}
          >
            <Plus size={15} />
          </button>
        </nav>
      </header>
      {tabs.map((t) => (
        <Tab
          key={t.id}
          id={t.id}
          active={t.id === active}
          theme={activeTheme}
          request={t.request}
          hover={hover}
          exclusions={exclusions}
          exclusionsVersion={exclusionsVersion}
          statuses={folderFilters.statuses}
          onInfo={onInfo}
          onRemember={remember}
          onOpen={(pair, files) => openPaths(pair, files)}
          commands={commands}
        />
      ))}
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
