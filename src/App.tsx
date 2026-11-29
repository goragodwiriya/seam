import { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import {
  Check,
  ChevronDown,
  FileDiff,
  Folder,
  History,
  Monitor,
  Moon,
  Palette,
  Plus,
  Settings2,
  Sun,
  X,
} from "lucide-react";
import { api, type Paths, type Side, type Theme } from "./protocol";
import FolderFilters, { patterns, readFilters } from "./FolderFilters";
import Tab, {
  type TabInfo,
  type TabRequest,
  type TabRequestBody,
} from "./Tab";
import { basename, empty, native, save, saved } from "./util";

type Menu = "recent" | "theme" | null;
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
});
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
  const [menu, setMenu] = useState<Menu>(null);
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
    setTabs((ts) =>
      ts.map((t) =>
        t.id === id &&
        (t.dirty !== info.dirty ||
          t.folder !== info.folder ||
          t.paths.left !== info.paths.left ||
          t.paths.right !== info.paths.right)
          ? { ...t, ...info }
          : t,
      ),
    );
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
      if (!e.ctrlKey || e.altKey) return;
      const list = tabsRef.current;
      const i = list.findIndex((t) => t.id === activeRef.current);
      if (e.key === "t" || e.key === "T") newTab();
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
  useEffect(() => {
    if (!menu) return;
    function down(e: PointerEvent) {
      if (e.target instanceof Element && !e.target.closest("[data-popover]"))
        setMenu(null);
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") setMenu(null);
    }
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);

  const toggle = (m: Menu) => setMenu(menu === m ? null : m);
  const chooseTheme = (t: Theme) => {
    setTheme(t);
    save("theme", t);
    setMenu(null);
  };
  return (
    <div className="app" data-theme={activeTheme}>
      <header className="app-tools">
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
        <div className="top-actions">
          <button
            onClick={() => {
              setMenu(null);
              setEditFilters(true);
            }}
          >
            <Settings2 />
            Folder filters
          </button>
          <div className="pop-anchor" data-popover>
            <button
              aria-expanded={menu === "recent"}
              onClick={() => toggle("recent")}
            >
              <History />
              Recent comparisons
              <ChevronDown size={13} />
            </button>
            {menu === "recent" && (
              <div className="popover recent">
                <h3>Recent comparisons</h3>
                {history.length ? (
                  history.map(([left, right]) => (
                    <button
                      key={JSON.stringify([left, right])}
                      title={left + " → " + right}
                      onClick={() => {
                        setMenu(null);
                        openPaths({ left, right });
                      }}
                    >
                      <FileDiff />
                      <span>
                        {basename(left)} → {basename(right)}
                        <small>
                          {left}
                          <br />
                          {right}
                        </small>
                      </span>
                    </button>
                  ))
                ) : (
                  <p>Completed comparisons will appear here.</p>
                )}
              </div>
            )}
          </div>
          <span className="divider" />
          <div className="pop-anchor" data-popover>
            <button
              className="square"
              aria-label="Appearance"
              title="Appearance"
              aria-expanded={menu === "theme"}
              onClick={() => toggle("theme")}
            >
              <Palette />
            </button>
            {menu === "theme" && (
              <div className="popover theme">
                <h3>Appearance</h3>
                {(["system", "light", "dark", "monokai"] as const).map(
                  (t, i) => {
                    const Icon = [Monitor, Sun, Moon, Palette][i];
                    return (
                      <button key={t} onClick={() => chooseTheme(t)}>
                        <Icon />
                        {t[0].toUpperCase() + t.slice(1)}
                        {theme === t && <Check className="push" />}
                      </button>
                    );
                  },
                )}
              </div>
            )}
          </div>
        </div>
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
