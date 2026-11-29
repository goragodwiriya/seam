import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleAlert,
  Columns2,
  FileMinus2,
  FilePlus2,
  FolderOpen,
  List,
  LoaderCircle,
  PencilLine,
  Plus,
  Settings2,
} from "lucide-react";
import {
  api,
  defaults,
  type Comparison,
  type DiffOptions,
  type FolderStatus,
  type Paths,
  type ScanProgress,
  type Side,
} from "./protocol";
import Workspace from "./Workspace";
import Folders, { freshMemory, type FolderHandle } from "./Folders";
import type { MergeHandle, MergeStats } from "./MergeEditor";
import { bytes, empty, native, save, saved, sideName } from "./util";

const MergeEditor = lazy(() => import("./MergeEditor"));
const Preview = lazy(() => import("./Preview"));
export type View = "edit" | "split" | "inline" | "preview";
const sides = ["left", "right"] as const;
/** Folder tabs rescan silently on focus only when the last scan was this quick. */
const QUICK_SCAN_MS = 1500;

/** A request from the window to this tab: open a pair, or set one side. */
export type TabRequestBody =
  | { kind: "pair"; paths: Paths; files?: boolean }
  | { kind: "assign"; side: Side; path: string };
export type TabRequest = TabRequestBody & { seq: number };
export interface TabInfo {
  paths: Paths;
  dirty: boolean;
  folder: boolean;
  /** What the tab shows, for enabling menu items. */
  kind: "empty" | "file" | "folder";
  view: View;
  editing: boolean;
  selected: number;
  showPaths: boolean;
}
/** Commands the window menus run on the visible tab. */
export interface TabCommands {
  merge: () => MergeHandle | undefined;
  folder: () => FolderHandle | undefined;
  setView: (view: View) => void;
  toggleOptions: () => void;
  togglePaths: () => void;
  swap: () => void;
  refresh: () => void;
  /** Next or previous difference in the read-only views. */
  nav: (forward: boolean) => void;
}
interface Props {
  id: number;
  active: boolean;
  theme: string;
  request?: TabRequest;
  hover?: Side;
  exclusions: string[];
  exclusionsVersion: number;
  statuses: FolderStatus[];
  onInfo: (id: number, info: TabInfo) => void;
  onRemember: (pair: Paths) => void;
  /** Opens a pair in another tab; `files` allows one side to be missing. */
  onOpen: (pair: Paths, files: boolean) => void;
  commands: React.MutableRefObject<Record<number, TabCommands>>;
}

export default function Tab(props: Props) {
  const { id, active, theme } = props;
  const [paths, setPaths] = useState<Paths>(empty);
  const [draft, setDraft] = useState<Paths>(empty);
  const [filePair, setFilePair] = useState(false);
  const [options, setOptions] = useState<DiffOptions>(defaults);
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState(false);
  const [view, setView] = useState<View>(() => {
    const v = saved<string>("view", "edit");
    return v === "split" || v === "inline" ? v : "edit";
  });
  const [showPaths, setShowPaths] = useState(false);
  /** The pair cannot be read as text: show the preview instead. */
  const [binary, setBinary] = useState(false);
  const [folderStatus, setFolderStatus] = useState({ selected: 0, text: "" });
  const mergeHandle = useRef<MergeHandle>();
  const folderHandle = useRef<FolderHandle>();
  const inline = view === "inline";
  const [mergePair, setMergePair] = useState<Paths>();
  const [mergeStats, setMergeStats] = useState<MergeStats>();
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const savedSince = useRef(false);
  const [comparison, setComparison] = useState<Comparison>();
  const summary = comparison?.kind === "file" ? comparison.summary : undefined;
  const folders =
    comparison?.kind === "folder" ? comparison.summary : undefined;
  const [chooseFolders, setChooseFolders] = useState(false);
  const folderMode = comparison ? !!folders : chooseFolders;
  const noun = folderMode ? "folder" : "file";
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState("");
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [progress, setProgress] = useState<ScanProgress>();
  const quietNext = useRef(false);
  const comparisonRef = useRef(comparison);
  comparisonRef.current = comparison;
  const lastScan = useRef({ ms: Infinity, at: 0 });
  const folderMemory = useRef(freshMemory());
  const input = useRef(paths);
  const revision = useRef(0);
  const current = useRef(props);
  current.current = props;

  async function discardOk() {
    if (!dirtyRef.current) return true;
    const ok = await ask("You have unsaved changes. Discard them?", {
      title: "Unsaved changes",
      kind: "warning",
      okLabel: "Discard",
      cancelLabel: "Keep editing",
    }).catch(() => false);
    if (ok) markDirty(false);
    return ok;
  }
  function markDirty(value: boolean) {
    dirtyRef.current = value;
    setDirty(value);
  }
  function chooseView(next: View) {
    if (next === view) return;
    if (next !== "edit" && savedSince.current) {
      savedSince.current = false;
      setRetry((n) => n + 1);
    }
    setView(next);
    if (next !== "preview") save("view", next);
  }
  function accept(pair: Paths, files = false) {
    void discardOk().then((ok) => {
      if (!ok) return;
      input.current = pair;
      folderMemory.current = freshMemory();
      setFilePair(files);
      setBinary(false);
      if (files && view !== "preview") setView("edit");
      setPaths(pair);
      setDraft(pair);
      setMenu(false);
    });
  }
  function assign(side: Side, path: string) {
    accept({ ...input.current, [side]: path });
  }
  async function browse(side: Side) {
    try {
      const result = await open({
        multiple: false,
        directory: folderMode,
        title: "Open " + sideName[side].toLowerCase() + " " + noun,
      });
      if (typeof result === "string") assign(side, result);
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    const r = props.request;
    if (!r) return;
    if (r.kind === "pair") accept(r.paths, !!r.files);
    else assign(r.side, r.path);
  }, [props.request?.seq]);
  useEffect(() => {
    props.onInfo(id, {
      paths,
      dirty,
      folder: folderMode,
      kind: folders ? "folder" : fileLoaded ? "file" : "empty",
      view: previewing ? "preview" : view,
      editing,
      selected: folderStatus.selected,
      showPaths,
    });
  });
  useEffect(() => {
    if (props.exclusionsVersion && folders) setRetry((n) => n + 1);
  }, [props.exclusionsVersion]);
  useEffect(() => {
    if (!menu) return;
    function down(e: PointerEvent) {
      if (e.target instanceof Element && !e.target.closest("[data-popover]"))
        setMenu(false);
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") setMenu(false);
    }
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);
  /** Rescans while the current result stays on screen. */
  function quietRefresh() {
    quietNext.current = true;
    setRetry((n) => n + 1);
  }
  function cancel() {
    revision.current++;
    setBusy(false);
    setProgress(undefined);
    setError("Comparison cancelled.");
    if (native) void api.clear(id).catch(() => {});
  }
  useEffect(() => {
    if (!native) return;
    const off = listen<[number, ScanProgress]>("scan-progress", ({ payload }) => {
      if (payload[0] === id) setProgress(payload[1]);
    });
    return () => void off.then((f) => f()).catch(() => {});
  }, [id]);
  // Folder tabs pick up changes made elsewhere when the user comes back.
  useEffect(() => {
    const check = () => {
      const scan = lastScan.current;
      if (
        current.current.active &&
        comparisonRef.current?.kind === "folder" &&
        scan.ms < QUICK_SCAN_MS &&
        Date.now() - scan.at > 3000 &&
        !document.hidden
      )
        quietRefresh();
    };
    if (active) check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [active]);
  useEffect(() => {
    const seq = ++revision.current;
    const quiet = quietNext.current && !!comparisonRef.current;
    quietNext.current = false;
    if (!quiet) setComparison(undefined);
    setCursor("");
    setError("");
    setProgress(undefined);
    if (filePair && paths.left && paths.right) setMergePair(paths);
    if (!paths.left || !paths.right) {
      if (native)
        void api.clear(id).catch((e) => {
          if (seq === revision.current) setError(String(e));
        });
      const path = paths.left || paths.right;
      if (native && path)
        void api
          .isFolder(path)
          .then((value) => {
            if (seq === revision.current) setChooseFolders(value);
          })
          .catch(() => {});
      setBusy(false);
      return;
    }
    if (quiet) setRefreshing(true);
    else setBusy(true);
    const started = performance.now();
    void api
      .compute({
        slot: id,
        pathA: paths.left,
        pathB: paths.right,
        options,
        excludePatterns: current.current.exclusions,
      })
      .then((result) => {
        if (seq !== revision.current) return;
        lastScan.current = { ms: performance.now() - started, at: Date.now() };
        setComparison(result);
        setMergePair(result.kind === "file" ? paths : undefined);
        setChooseFolders(result.kind === "folder");
        current.current.onRemember(paths);
      })
      .catch((e) => {
        if (seq !== revision.current) return;
        // Images and other binary files open in the preview instead.
        if (/binary file/i.test(String(e))) setBinary(true);
        else setError(String(e));
      })
      .finally(() => {
        if (seq === revision.current) {
          setBusy(false);
          setRefreshing(false);
        }
      });
    return () => {
      revision.current++;
    };
  }, [paths, options, retry]);

  const pairReady =
    !!mergePair && mergePair.left === paths.left && mergePair.right === paths.right;
  const previewing = !!paths.left && !!paths.right && !folders && (binary || (view === "preview" && pairReady));
  const editing = !previewing && view === "edit" && pairReady;
  const fileLoaded = !!summary || editing || previewing;
  const loaded = fileLoaded || !!folders;
  const stats = editing ? mergeStats : summary;
  const shownError = editing || previewing ? "" : error;
  props.commands.current[id] = {
    merge: () => (editing ? mergeHandle.current : undefined),
    folder: () => (folders ? folderHandle.current : undefined),
    setView: chooseView,
    toggleOptions: () => setMenu((m) => !m),
    togglePaths: () => setShowPaths((v) => !v),
    swap: () => accept({ left: paths.right, right: paths.left }, filePair),
    refresh: () => (folders ? quietRefresh() : setRetry((n) => n + 1)),
    nav: (forward) =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F7", shiftKey: !forward })),
  };
  const optionCount =
    Number(options.ignoreCase) +
    Number(options.ignoreCr) +
    Number(options.whitespace !== "exact") +
    Number(!!options.excludeRegex);
  const cursorText = (s: Side, n: number, c: number) =>
    setCursor(sideName[s] + " · Ln " + n.toLocaleString() + ", Col " + c);

  return (
    <div className="tab-page" hidden={!active}>
      <main className={loaded ? "compact" : undefined}>
        {!loaded && (
          <div className="heading">
            <div>
              <h1>{folderMode ? "Folder comparison" : "File comparison"}</h1>
              <p>
                {folderMode
                  ? "Compare folder contents by relative path."
                  : "Compare two local files, line by line."}
              </p>
            </div>
            {!folderMode && (
              <div className="mode" aria-label="Comparison layout">
                <button
                  aria-pressed={view === "edit"}
                  onClick={() => chooseView("edit")}
                  title="Editable side-by-side comparison with block copy"
                >
                  <PencilLine />
                  Edit
                </button>
                <button
                  aria-pressed={view === "split"}
                  onClick={() => chooseView("split")}
                  title="Read-only windowed view (any file size)"
                >
                  <Columns2 />
                  Split
                </button>
                <button aria-pressed={inline} onClick={() => chooseView("inline")}>
                  <List />
                  Inline
                </button>
              </div>
            )}
          </div>
        )}
        {(!loaded || showPaths) && (
          <div className="file-pair">
            {sides.map((side) => {
              const Icon = side === "left" ? FileMinus2 : FilePlus2;
              const info = summary?.[side];
              return (
                <section
                  className={
                    "file-card " +
                    side +
                    (active && props.hover === side ? " drag" : "")
                  }
                  key={side}
                >
                  <div className="file-label">
                    <span className="side-icon">
                      <Icon size={16} />
                    </span>
                    <h2>
                      {sideName[side]} {noun}
                    </h2>
                    {info && (
                      <span className="file-meta">
                        {bytes(info.bytes)} · {info.lines.toLocaleString()} lines
                      </span>
                    )}
                  </div>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      accept({ ...draft });
                    }}
                  >
                    <input
                      aria-label={sideName[side] + " " + noun + " path"}
                      value={draft[side]}
                      placeholder={"Enter " + noun + " path…"}
                      spellCheck={false}
                      onChange={(e) =>
                        setDraft({ ...draft, [side]: e.target.value })
                      }
                    />
                    {draft[side] !== paths[side] && (
                      <button
                        type="submit"
                        className="square"
                        title="Apply paths"
                        aria-label="Apply paths"
                      >
                        <Check />
                      </button>
                    )}
                    <button
                      type="button"
                      className="browse"
                      onClick={() => void browse(side)}
                    >
                      <FolderOpen />
                      Browse
                    </button>
                  </form>
                </section>
              );
            })}
          </div>
        )}
        {!loaded && (
          <div className="actions">
            <button
              disabled={!paths.left && !paths.right}
              onClick={() =>
                accept({ left: paths.right, right: paths.left }, filePair)
              }
            >
              <ArrowLeftRight />
              Swap sides
            </button>
            {!folderMode && (
              <button aria-expanded={menu} data-popover onClick={() => setMenu(!menu)}>
                <Settings2 />
                Diff options
                {optionCount > 0 && <span className="count">{optionCount}</span>}
                <ChevronDown size={13} />
              </button>
            )}
          </div>
        )}
        {menu && (
          <div className="popover options floating" data-popover>
            <h3>Diff options</h3>
            <label>
              Whitespace
              <select
                value={options.whitespace}
                onChange={(e) =>
                  setOptions({
                    ...options,
                    whitespace: e.target
                      .value as DiffOptions["whitespace"],
                  })
                }
              >
                <option value="exact">Compare exactly</option>
                <option value="trim">Trim line edges</option>
                <option value="ignore">Ignore all whitespace</option>
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={options.ignoreCase}
                onChange={(e) =>
                  setOptions({ ...options, ignoreCase: e.target.checked })
                }
              />
              Ignore case
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={options.ignoreCr}
                onChange={(e) =>
                  setOptions({ ...options, ignoreCr: e.target.checked })
                }
              />
              Ignore carriage returns
            </label>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOptions({ ...options, excludeRegex: filter });
                setMenu(false);
              }}
            >
              <label>
                Exclude lines matching regex
                <input
                  placeholder="e.g. ^# Generated"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </label>
              <button className="filled">Apply filter</button>
            </form>
          </div>
        )}
        {!folderMode && optionCount > 0 && (
          <div className="filter-note">
            <Settings2 size={14} />
            Showing comparison text with the selected options applied.
          </div>
        )}
        <div className="viewer">
          {previewing ? (
            <Suspense fallback={<div className="center-message">Opening preview…</div>}>
              <Preview key={paths.left + "\0" + paths.right} paths={paths} />
            </Suspense>
          ) : editing ? (
            <Suspense
              fallback={<div className="center-message">Opening editor…</div>}
            >
              <MergeEditor
                key={paths.left + "\0" + paths.right}
                active={active}
                paths={paths}
                options={options}
                theme={theme}
                onStats={setMergeStats}
                onDirty={markDirty}
                onSaved={() => (savedSince.current = true)}
                onFallback={(isBinary) => (isBinary ? setBinary(true) : chooseView("split"))}
                handle={mergeHandle}
                onCursor={cursorText}
              />
            </Suspense>
          ) : shownError ? (
            <div className="empty-state">
              <span className="state-icon">
                <CircleAlert />
              </span>
              <h2>Unable to compare the selected paths</h2>
              <p role="alert">{shownError}</p>
              <button
                className="outline"
                onClick={() => setRetry((n) => n + 1)}
              >
                Retry
              </button>
            </div>
          ) : busy ? (
            <div className="empty-state" role="status">
              <LoaderCircle className="spinner" />
              <h2>{progress?.phase === "compare" ? "Comparing contents…" : "Comparing…"}</h2>
              <p>
                {!progress
                  ? "Reading the selected paths."
                  : progress.phase === "scan"
                    ? progress.done.toLocaleString() + " entries scanned"
                    : progress.done.toLocaleString() +
                      " of " +
                      progress.total.toLocaleString() +
                      " same-size files read"}
              </p>
              <button className="outline" onClick={cancel}>
                Cancel
              </button>
            </div>
          ) : folders ? (
            <Folders
              key={paths.left + "\0" + paths.right}
              statuses={props.statuses}
              summary={folders}
              paths={paths}
              exclusions={props.exclusions}
              memory={folderMemory.current}
              refreshing={refreshing}
              onOpen={props.onOpen}
              refresh={quietRefresh}
              handle={folderHandle}
              onStatus={(selected, text) => setFolderStatus({ selected, text })}
            />
          ) : summary ? (
            <Workspace
              key={summary.session}
              active={active}
              summary={summary}
              inline={inline}
              theme={theme}
              onCursor={cursorText}
            />
          ) : (
            <div className="empty-state">
              <span className="empty-art" aria-hidden="true">
                <FileMinus2 className="sheet-a" />
                <FilePlus2 className="sheet-b" />
              </span>
              <h2>
                {paths.left || paths.right
                  ? "Choose the second " + noun
                  : "Open files or folders to compare"}
              </h2>
              <p>
                Drop a pair here, or choose the{" "}
                {paths.left ? "modified" : "original"} {noun}.
              </p>
              <button
                className="filled"
                onClick={() => void browse(paths.left ? "right" : "left")}
              >
                <Plus />
                Open {paths.left ? "modified" : "original"} {noun}
                <ArrowUpRight size={14} />
              </button>
            </div>
          )}
        </div>
      </main>
      <footer>
        <span className="status">
          <i className={busy ? "working" : shownError ? "bad" : ""} />
          {busy
            ? "Comparing"
            : shownError
              ? "Comparison error"
              : comparison || editing || previewing
                ? "Compared"
                : "Ready"}
        </span>
        {editing && mergeStats && (
          <span>
            {mergeStats.changes
              ? mergeStats.changes.toLocaleString() + (mergeStats.changes === 1 ? " difference" : " differences")
              : "No differences"}
          </span>
        )}
        {stats && !previewing && (
          <span className="stats">
            <b>+{stats.additions.toLocaleString()}</b>
            <b>−{stats.deletions.toLocaleString()}</b>
          </span>
        )}
        {summary && (
          <span className="encoding">
            {sides
              .map((s) => summary[s].encoding + " · " + summary[s].lineEnding)
              .join("  /  ")}
          </span>
        )}
        <span className="footer-right">
          {folders
            ? folderStatus.text +
              (folders.errors ? " · " + folders.errors.toLocaleString() + " unreadable" : "")
            : cursor || "Local files"}
        </span>
      </footer>
    </div>
  );
}
