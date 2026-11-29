import { plural, t, tError } from "./i18n";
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
import type { Merge3Paths } from "./Merge3";
import type { Prefs } from "./prefs";
import { bytes, empty, native, parentOf, save, saved, sideName, startingPath } from "./util";

const MergeEditor = lazy(() => import("./MergeEditor"));
const Preview = lazy(() => import("./Preview"));
const Merge3 = lazy(() => import("./Merge3"));
export type View = "edit" | "split" | "inline" | "preview";
const sides = ["left", "right"] as const;
/** Folder tabs rescan silently on focus only when the last scan was this quick. */
const QUICK_SCAN_MS = 1500;

/** A request from the window to this tab: open a pair, or set one side. */
export interface PairExtras {
  /** Three-way merge: the common ancestor and where to save the result. */
  three?: { base: string; output?: string };
  /** Display names instead of paths (Git revisions). */
  labels?: Partial<Record<Side, string>>;
  /** Sides that are temporary copies and must not be edited. */
  readOnly?: Partial<Record<Side, boolean>>;
  /** The folder tab this file pair was opened from, and its path relative to those folders. */
  origin?: { tab: number; path: string };
}
export type TabRequestBody =
  | ({ kind: "pair"; paths: Paths; files?: boolean } & PairExtras)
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
  three: boolean;
  /** An open file was deleted by another program. */
  deleted: boolean;
  labels?: Partial<Record<Side, string>>;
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
  /** Reloads open files from disk, or rescans folders. */
  reload: () => void;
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
  onOpen: (pair: Paths, files: boolean, extras?: PairExtras) => void;
  /** The differing file before or after `path` in folder tab `tab`. */
  onNeighbour: (
    tab: number,
    path: string,
    forward: boolean,
  ) => Promise<{ path: string; pair: Paths } | undefined>;
  commands: React.MutableRefObject<Record<number, TabCommands>>;
  prefs: Prefs;
  onGit: (path: string) => void;
}

export default function Tab(props: Props) {
  const { id, active, theme } = props;
  const [paths, setPaths] = useState<Paths>(empty);
  const [draft, setDraft] = useState<Paths>(empty);
  const [filePair, setFilePair] = useState(false);
  const [options, setOptions] = useState<DiffOptions>(() => ({ ...defaults, ...props.prefs.diff }));
  const [extras, setExtras] = useState<PairExtras>({});
  const extrasRef = useRef(extras);
  extrasRef.current = extras;
  const [deleted, setDeleted] = useState(false);
  const [filter, setFilter] = useState("");
  const [menu, setMenu] = useState(false);
  const [view, setView] = useState<View>(() => {
    const v = saved<string>("view", "edit");
    return v === "split" || v === "inline" ? v : "edit";
  });
  const [showPaths, setShowPaths] = useState(() => saved("showPaths", false));
  function togglePaths() {
    setShowPaths((v) => {
      save("showPaths", !v);
      return !v;
    });
  }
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
  const folders = comparison?.kind === "folder" ? comparison.summary : undefined;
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
    const ok = await ask(t("You have unsaved changes. Discard them?"), {
      title: t("Unsaved changes"),
      kind: "warning",
      okLabel: t("Discard"),
      cancelLabel: t("Keep editing"),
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
  function accept(pair: Paths, files = false, more: PairExtras = {}) {
    void discardOk().then((ok) => {
      if (!ok) return;
      input.current = pair;
      setExtras(more);
      extrasRef.current = more;
      setDeleted(false);
      folderMemory.current = freshMemory();
      setFilePair(files);
      setBinary(false);
      if (files && view !== "preview") setView("edit");
      setPaths(pair);
      setDraft(pair);
      setMenu(false);
    });
  }
  /**
   * Replaces this pair with the differing file before or after it in the folder tab it came
   * from. The editor has already dealt with unsaved edits. False when there is none.
   */
  async function openNeighbour(forward: boolean) {
    const origin = extrasRef.current.origin;
    if (!origin) return false;
    const found = await props.onNeighbour(origin.tab, origin.path, forward);
    if (!found) return false;
    markDirty(false);
    accept(found.pair, true, { origin: { tab: origin.tab, path: found.path } });
    return true;
  }
  function assign(side: Side, path: string) {
    accept({ ...input.current, [side]: path });
  }
  async function browse(side: Side) {
    try {
      const other = draft[side === "left" ? "right" : "left"];
      const defaultPath = draft[side].trim()
        ? await startingPath(draft[side], folderMode)
        : await startingPath(parentOf(other), true);
      const result = await open({
        multiple: false,
        directory: folderMode,
        defaultPath,
        title: t(folderMode ? "Open {side} folder" : "Open {side} file", { side: sideName[side] }),
      });
      if (typeof result === "string") assign(side, result);
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    const r = props.request;
    if (!r) return;
    if (r.kind === "pair")
      accept(r.paths, !!r.files, {
        three: r.three,
        labels: r.labels,
        readOnly: r.readOnly,
        origin: r.origin,
      });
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
      three: !!extras.three,
      deleted,
      labels: extras.labels,
    });
  });
  useEffect(() => {
    if (props.exclusionsVersion && folders) setRetry((n) => n + 1);
  }, [props.exclusionsVersion]);
  useEffect(() => {
    if (!menu) return;
    function down(e: PointerEvent) {
      if (e.target instanceof Element && !e.target.closest("[data-popover]")) setMenu(false);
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
    setError(t("Comparison cancelled."));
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
        current.current.prefs.folder.autoRescan &&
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
    if (extrasRef.current.three) {
      setBusy(false);
      return;
    }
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
        folderOptions: current.current.prefs.folder,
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

  const pairReady = !!mergePair && mergePair.left === paths.left && mergePair.right === paths.right;
  const merging = !!extras.three && !!paths.left && !!paths.right;
  const previewing =
    !merging &&
    !!paths.left &&
    !!paths.right &&
    !folders &&
    (binary || (view === "preview" && pairReady));
  const editing = merging || (!previewing && view === "edit" && pairReady);
  const fileLoaded = !!summary || editing || previewing;
  const loaded = fileLoaded || !!folders;
  const stats = editing ? mergeStats : summary;
  const shownError = editing || previewing ? "" : error;
  props.commands.current[id] = {
    merge: () => (editing ? mergeHandle.current : undefined),
    folder: () => (folders ? folderHandle.current : undefined),
    setView: chooseView,
    toggleOptions: () => setMenu((m) => !m),
    togglePaths,
    swap: () => accept({ left: paths.right, right: paths.left }, filePair),
    refresh: () =>
      folders ? quietRefresh() : editing ? mergeHandle.current?.reload?.() : setRetry((n) => n + 1),
    reload: () =>
      folders ? quietRefresh() : editing ? mergeHandle.current?.reload?.() : setRetry((n) => n + 1),
    nav: (forward) =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F7", shiftKey: !forward })),
  };
  const optionCount =
    Number(options.ignoreCase) +
    Number(options.ignoreCr) +
    Number(options.whitespace !== "exact") +
    Number(!!options.excludeRegex);
  const cursorText = (s: Side, n: number, c: number) =>
    setCursor(t("{side} · Ln {line}, Col {col}", { side: sideName[s], line: n, col: c }));

  return (
    <div className="tab-page" hidden={!active}>
      <main className={loaded ? "compact" : undefined}>
        {!loaded && (
          <div className="heading">
            <div>
              <h1>{folderMode ? t("Folder comparison") : t("File comparison")}</h1>
              <p>
                {folderMode
                  ? t("Compare folder contents by relative path.")
                  : t("Compare two local files, line by line.")}
              </p>
            </div>
            {!folderMode && (
              <div className="mode" aria-label={t("Comparison layout")}>
                <button
                  aria-pressed={view === "edit"}
                  onClick={() => chooseView("edit")}
                  title={t("Editable side-by-side comparison with block copy")}
                >
                  <PencilLine />
                  {t("Edit")}
                </button>
                <button
                  aria-pressed={view === "split"}
                  onClick={() => chooseView("split")}
                  title={t("Read-only windowed view (any file size)")}
                >
                  <Columns2 />
                  {t("Split")}
                </button>
                <button aria-pressed={inline} onClick={() => chooseView("inline")}>
                  <List />
                  {t("Inline")}
                </button>
              </div>
            )}
          </div>
        )}
        {(!loaded || showPaths) && (
          <div className={"file-pair" + (folders ? " folders" : "")}>
            {sides.map((side) => {
              const Icon = side === "left" ? FileMinus2 : FilePlus2;
              const info = summary?.[side];
              return (
                <section
                  className={"file-card " + side + (active && props.hover === side ? " drag" : "")}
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
                      aria-label={t(folderMode ? "{side} folder path" : "{side} file path", {
                        side: sideName[side],
                      })}
                      value={draft[side]}
                      placeholder={folderMode ? t("Enter folder path…") : t("Enter file path…")}
                      spellCheck={false}
                      onChange={(e) => setDraft({ ...draft, [side]: e.target.value })}
                    />
                    {draft[side] !== paths[side] && (
                      <button
                        type="submit"
                        className="square"
                        title={t("Apply paths")}
                        aria-label={t("Apply paths")}
                      >
                        <Check />
                      </button>
                    )}
                    <button type="button" className="browse" onClick={() => void browse(side)}>
                      <FolderOpen />
                      {t("Browse")}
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
              onClick={() => accept({ left: paths.right, right: paths.left }, filePair)}
            >
              <ArrowLeftRight />
              {t("Swap sides")}
            </button>
            {!folderMode && (
              <button aria-expanded={menu} data-popover onClick={() => setMenu(!menu)}>
                <Settings2 />
                {t("Diff options")}
                {optionCount > 0 && <span className="count">{optionCount}</span>}
                <ChevronDown size={13} />
              </button>
            )}
          </div>
        )}
        {menu && (
          <div className="popover options floating" data-popover>
            <h3>{t("Diff options")}</h3>
            <label>
              {t("Whitespace")}
              <select
                value={options.whitespace}
                onChange={(e) =>
                  setOptions({
                    ...options,
                    whitespace: e.target.value as DiffOptions["whitespace"],
                  })
                }
              >
                <option value="exact">{t("Compare exactly")}</option>
                <option value="trim">{t("Trim line edges")}</option>
                <option value="ignore">{t("Ignore all whitespace")}</option>
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={options.ignoreCase}
                onChange={(e) => setOptions({ ...options, ignoreCase: e.target.checked })}
              />
              {t("Ignore case")}
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={options.ignoreCr}
                onChange={(e) => setOptions({ ...options, ignoreCr: e.target.checked })}
              />
              {t("Ignore carriage returns")}
            </label>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setOptions({ ...options, excludeRegex: filter });
                setMenu(false);
              }}
            >
              <label>
                {t("Exclude lines matching regex")}
                <input
                  placeholder={t("e.g. ^# Generated")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </label>
              <button className="filled">{t("Apply filter")}</button>
            </form>
          </div>
        )}
        {!folderMode && optionCount > 0 && (
          <div className="filter-note">
            <Settings2 size={14} />
            {t("Showing comparison text with the selected options applied.")}
          </div>
        )}
        <div className="viewer">
          {merging ? (
            <Suspense fallback={<div className="center-message">{t("Opening merge…")}</div>}>
              <Merge3
                key={paths.left + "\0" + extras.three!.base + "\0" + paths.right}
                paths={
                  {
                    left: paths.left,
                    base: extras.three!.base,
                    right: paths.right,
                    output: extras.three!.output,
                  } as Merge3Paths
                }
                active={active}
                theme={theme}
                options={options}
                prefs={props.prefs}
                autoMerge={!!extras.three!.output}
                onDirty={markDirty}
                onStats={setMergeStats}
                onCursor={cursorText}
                handle={mergeHandle}
              />
            </Suspense>
          ) : previewing ? (
            <Suspense fallback={<div className="center-message">{t("Opening preview…")}</div>}>
              <Preview key={paths.left + "\0" + paths.right} paths={paths} />
            </Suspense>
          ) : editing ? (
            <Suspense fallback={<div className="center-message">{t("Opening editor…")}</div>}>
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
                prefs={props.prefs}
                labels={extras.labels}
                readOnly={extras.readOnly}
                onDeleted={setDeleted}
                onEnd={openNeighbour}
                hasNeighbours={!!extras.origin}
              />
            </Suspense>
          ) : shownError ? (
            <div className="empty-state">
              <span className="state-icon">
                <CircleAlert />
              </span>
              <h2>{t("Unable to compare the selected paths")}</h2>
              <p role="alert">{tError(shownError)}</p>
              <button className="outline" onClick={() => setRetry((n) => n + 1)}>
                {t("Retry")}
              </button>
            </div>
          ) : busy ? (
            <div className="empty-state" role="status">
              <LoaderCircle className="spinner" />
              <h2>{progress?.phase === "compare" ? t("Comparing contents…") : t("Comparing…")}</h2>
              <p>
                {!progress
                  ? t("Reading the selected paths.")
                  : progress.phase === "scan"
                    ? t("{n} entries scanned", { n: progress.done })
                    : t("{done} of {total} files read", {
                        done: progress.done,
                        total: progress.total,
                      })}
              </p>
              <button className="outline" onClick={cancel}>
                {t("Cancel")}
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
              onOpen={(pair, files, path) =>
                props.onOpen(pair, files, { origin: { tab: id, path } })
              }
              refresh={quietRefresh}
              handle={folderHandle}
              onStatus={(selected, text) => setFolderStatus({ selected, text })}
              onGit={props.onGit}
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
                  ? folderMode
                    ? t("Choose the second folder")
                    : t("Choose the second file")
                  : t("Open files or folders to compare")}
              </h2>
              <p>
                {t("Drop a pair here, or choose the {which}.", {
                  which: t((paths.left ? "modified" : "original") + " " + noun),
                })}
              </p>
              <button className="filled" onClick={() => void browse(paths.left ? "right" : "left")}>
                <Plus />
                {t("Open {which}", {
                  which: t((paths.left ? "modified" : "original") + " " + noun),
                })}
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
            ? t("Comparing")
            : shownError
              ? t("Comparison error")
              : comparison || editing || previewing
                ? t("Compared")
                : t("Ready")}
        </span>
        {deleted && <span className="status-warning">{t("File deleted on disk")}</span>}
        {editing && mergeStats && (
          <span>
            {mergeStats.changes
              ? plural(mergeStats.changes, "{n} difference", "{n} differences")
              : t("No differences")}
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
            {sides.map((s) => summary[s].encoding + " · " + summary[s].lineEnding).join("  /  ")}
          </span>
        )}
        <span className="footer-right">
          {folders
            ? folderStatus.text +
              (folders.errors ? " · " + t("{n} unreadable", { n: folders.errors }) : "")
            : cursor || t("Local files")}
        </span>
      </footer>
    </div>
  );
}
