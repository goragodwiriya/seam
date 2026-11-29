import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  FolderOpen,
  Link2,
  Search,
  X,
} from "lucide-react";
import { ContextMenu, type MenuItem } from "./Menu";
import {
  api,
  type FolderEntry,
  type FolderStatus,
  type FolderSummary,
  type Paths,
  type Report,
  type Side,
  type SyncPlan,
} from "./protocol";
import { statusNames } from "./FolderFilters";
import { sideName } from "./util";

/** Which sides a selected entry exists on. */
export type Picked = Record<Side, boolean>;
/** View state kept by the tab so a rescan does not lose it. */
export interface FolderMemory {
  collapsed: string[];
  scrollTop: number;
  selected: Map<string, Picked>;
}
export const freshMemory = (): FolderMemory => ({
  collapsed: [],
  scrollTop: 0,
  selected: new Map(),
});
/** Commands the window menus call on the visible folder view. */
export interface FolderHandle {
  copy: (from: Side) => void;
  remove: (side: Side) => void;
  selectAll: () => void;
  clearSelection: () => void;
  filter: () => void;
  /** Opens content search in the filter bar. */
  search: () => void;
  /** One-way sync: make the other side match `from`. */
  sync: (from: Side) => void;
}
/** Rows have a fixed height so the full list can be virtualised. */
const ROW = 30;
const CHUNK = 400;
const OVERSCAN = 40;
interface Cache {
  key: string;
  total: number;
  chunks: Map<number, FolderEntry[]>;
}

const dates = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "short",
});
function size(n: number | null) {
  if (n === null) return "—";
  const scale = n < 1024 ? 0 : n < 1024 ** 2 ? 1 : n < 1024 ** 3 ? 2 : 3;
  return (
    (n / 1024 ** scale).toLocaleString(undefined, {
      maximumFractionDigits: 1,
    }) +
    " " +
    ["B", "KiB", "MiB", "GiB"][scale]
  );
}
function SideCells({
  entry,
  side,
  closed,
  toggle,
  open,
}: {
  entry: FolderEntry;
  side: Side;
  closed: boolean;
  toggle: () => void;
  open: () => void;
}) {
  const item = entry[side];
  if (!item)
    return (
      <td className="missing" colSpan={3} aria-label={"Absent on " + side}>
        —
      </td>
    );
  const parts = entry.path.split("/");
  const isFolder = item.kind === "folder";
  const Icon = isFolder
    ? closed
      ? Folder
      : FolderOpen
    : item.kind === "link"
      ? Link2
      : File;
  const label = parts[parts.length - 1];
  const content = (
    <>
      <Icon size={15} />
      <span>{label}</span>
    </>
  );
  return (
    <>
      <td className="tree-cell">
        <div style={{ paddingLeft: Math.min(parts.length - 1, 6) * 11 }}>
          {isFolder && entry.expandable ? (
            <button
              className="tree-toggle"
              aria-label={
                (closed ? "Expand " : "Collapse ") + entry.path + " on " + side
              }
              aria-expanded={!closed}
              onClick={toggle}
            >
              {closed ? <ChevronRight /> : <ChevronDown />}
            </button>
          ) : (
            <span className="tree-spacer" />
          )}
          {entry.canOpen ? (
            <button
              className="tree-name file-link"
              title={
                (entry.left && entry.right
                  ? "Open file diff · "
                  : "Open against an empty file · ") + entry.path
              }
              onClick={open}
            >
              {content}
            </button>
          ) : (
            <span className="tree-name" title={entry.path}>
              {content}
            </span>
          )}
        </div>
      </td>
      <td
        className="tree-size"
        title={item.size === null ? undefined : item.size + " bytes"}
      >
        {size(item.size)}
      </td>
      <td
        className="tree-date"
        title={
          item.modifiedMs === null
            ? undefined
            : new Date(item.modifiedMs).toLocaleString()
        }
      >
        {item.modifiedMs === null ? "—" : dates.format(item.modifiedMs)}
      </td>
    </>
  );
}
export default function Folders({
  summary,
  paths,
  refresh,
  refreshing,
  statuses,
  exclusions,
  memory,
  onOpen,
  handle,
  onStatus,
  onGit,
}: {
  summary: FolderSummary;
  paths: Paths;
  refresh: () => void;
  refreshing: boolean;
  statuses: FolderStatus[];
  exclusions: string[];
  memory: FolderMemory;
  onOpen: (pair: Paths, files: boolean) => void;
  handle: React.MutableRefObject<FolderHandle | undefined>;
  /** Selection size and status text for the window's menus and status bar. */
  onStatus: (selected: number, text: string) => void;
  /** Compare a path with a Git revision. */
  onGit: (path: string) => void;
}) {
  const [searchMode, setSearchMode] = useState<"names" | "contents">("names");
  const [needle, setNeedle] = useState("");
  const [searchOpts, setSearchOpts] = useState({ regex: false, caseSensitive: false });
  const [found, setFound] = useState<{ needle: string; count: number; gen: number }>();
  const [searching, setSearching] = useState(false);
  const [sync, setSync] = useState<{ from: Side; deleteExtra: boolean; plan?: SyncPlan }>();
  const [query, setQuery] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const filterInput = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FolderEntry }>();
  const [selected, setSelectedState] = useState(memory.selected);
  const setSelected = (next: Map<string, Picked>) => {
    memory.selected = next;
    setSelectedState(next);
  };
  const [collapsed, setCollapsedState] = useState(memory.collapsed);
  const [anchor, setAnchor] = useState<number>();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [cache, setCache] = useState<Cache>();
  const [view, setView] = useState({ top: memory.scrollTop, height: 800 });
  const list = useRef<HTMLDivElement>(null);
  const loading = useRef(new Set<string>());
  const foundOnly = searchMode === "contents" && !!found;
  const nameQuery = searchMode === "names" ? query.trim() : "";
  const key =
    (foundOnly ? "found" + found!.gen + "|" : "") +
    summary.session + "|" + statuses.join(",") + "|" + collapsed.join("\n") + "|" + query.trim();
  const fresh = cache?.key === key;
  const total = cache?.total ?? 0;
  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(total, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const fromChunk = Math.floor(first / CHUNK);
  const toChunk = fresh ? Math.max(fromChunk, Math.floor(Math.max(0, last - 1) / CHUNK)) : fromChunk;

  // Load the chunks around the viewport. Until the first chunk for a new
  // scan or filter arrives, the previous rows stay on screen.
  useEffect(() => {
    for (let c = fromChunk; c <= toChunk; c++) {
      if (fresh && cache.chunks.has(c)) continue;
      const id = key + "#" + c;
      if (loading.current.has(id)) continue;
      loading.current.add(id);
      api
        .folderListing(summary.session, c * CHUNK, CHUNK, statuses, collapsed, nameQuery, foundOnly)
        .then((result) => {
          setCache((prev) => {
            const base: Cache =
              prev?.key === key ? prev : { key, total: result.total, chunks: new Map() };
            const chunks = new Map(base.chunks);
            chunks.set(c, result.rows);
            return { key, total: result.total, chunks };
          });
          setError("");
        })
        .catch((e) => setError(String(e)))
        .finally(() => loading.current.delete(id));
    }
  }, [key, fromChunk, toChunk, fresh]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    el.scrollTop = memory.scrollTop;
    const observer = new ResizeObserver(() =>
      setView((v) => ({ ...v, height: el.clientHeight })),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const frame = useRef(0);
  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const el = list.current;
      if (!el) return;
      memory.scrollTop = el.scrollTop;
      setView({ top: el.scrollTop, height: el.clientHeight });
    });
  };

  const rowAt = (i: number) => cache?.chunks.get(Math.floor(i / CHUNK))?.[i % CHUNK];
  function toggle(path: string) {
    const next = collapsed.includes(path)
      ? collapsed.filter((x) => x !== path)
      : [...collapsed, path];
    memory.collapsed = next;
    setCollapsedState(next);
  }
  function open(path: string) {
    const join = (base: string) => base.replace(/\/$/, "") + "/" + path;
    onOpen({ left: join(paths.left), right: join(paths.right) }, true);
  }
  const picked = (e: FolderEntry): Picked => ({ left: !!e.left, right: !!e.right });
  /** Rows [a, b], from the cache when loaded, otherwise fetched. */
  const rowsBetween = useCallback(
    async (a: number, b: number) => {
      const rows: FolderEntry[] = [];
      for (let i = a; i <= b; i++) {
        const r = rowAt(i);
        if (!r) {
          const all = await api.folderListing(summary.session, a, b - a + 1, statuses, collapsed, nameQuery, foundOnly);
          return all.rows;
        }
        rows.push(r);
      }
      return rows;
    },
    [cache, summary.session, statuses, collapsed, nameQuery, foundOnly],
  );
  /** Plain click selects one row, Ctrl toggles, Shift extends from the last clicked row. */
  async function pick(index: number, e: { ctrlKey: boolean; shiftKey: boolean }, toggleOnly = false) {
    const entry = rowAt(index);
    if (!entry) return;
    const next = new Map(e.ctrlKey || e.shiftKey || toggleOnly ? selected : []);
    if (e.shiftKey && anchor !== undefined) {
      const rows = await rowsBetween(Math.min(anchor, index), Math.max(anchor, index));
      for (const r of rows) next.set(r.path, picked(r));
    } else if ((e.ctrlKey || toggleOnly) && next.has(entry.path)) next.delete(entry.path);
    else next.set(entry.path, picked(entry));
    setSelected(next);
    if (!e.shiftKey) setAnchor(index);
  }
  async function selectAll(on: boolean) {
    if (!on || !total) return setSelected(new Map());
    try {
      const rows = await rowsBetween(0, total - 1);
      setSelected(new Map(rows.map((r) => [r.path, picked(r)])));
    } catch (e) {
      setError(String(e));
    }
  }
  const count = (side: Side) => [...selected.values()].filter((p) => p[side]).length;
  const describe = (items: string[]) =>
    items.length === 1 ? "“" + items[0] + "”" : items.length.toLocaleString() + " items";
  const failures = (r: Report) =>
    r.failed
      .slice(0, 8)
      .map(([p, e]) => p + ": " + e)
      .join("\n") + (r.failed.length > 8 ? "\n…" : "");

  async function copy(from: Side) {
    const to: Side = from === "left" ? "right" : "left";
    const items = [...selected].filter(([, p]) => p[from]).map(([path]) => path);
    if (!items.length) return;
    const ok = await ask(
      "Copy " + describe(items) + " from " + sideName[from] + " to " + sideName[to] +
        "?\n\nExisting files in " + sideName[to] + " are overwritten and folders are merged. Excluded names are skipped.",
      { title: "Copy to " + sideName[to], kind: "warning", okLabel: "Copy", cancelLabel: "Cancel" },
    ).catch(() => false);
    if (!ok) return;
    setWorking("Copying…");
    try {
      const report = await api.copyEntries(paths[from], paths[to], items, exclusions);
      if (report.failed.length)
        await message(report.failed.length + " item(s) could not be copied:\n" + failures(report), {
          title: "Copy incomplete",
          kind: "error",
        }).catch(() => {});
    } catch (e) {
      setError(String(e));
    }
    finish();
  }
  async function remove(side: Side) {
    const items = [...selected].filter(([, p]) => p[side]).map(([path]) => path);
    if (!items.length) return;
    const ok = await ask("Move " + describe(items) + " in " + sideName[side] + " to the Trash?", {
      title: "Delete from " + sideName[side],
      kind: "warning",
      okLabel: "Move to Trash",
      cancelLabel: "Cancel",
    }).catch(() => false);
    if (!ok) return;
    setWorking("Deleting…");
    try {
      let report = await api.deleteEntries(paths[side], items, false);
      if (report.failed.length) {
        const permanent = await ask(
          report.failed.length + " item(s) could not be moved to the Trash:\n" + failures(report) +
            "\n\nDelete them permanently? This cannot be undone.",
          { title: "Trash unavailable", kind: "warning", okLabel: "Delete permanently", cancelLabel: "Keep them" },
        ).catch(() => false);
        if (permanent) {
          report = await api.deleteEntries(paths[side], report.failed.map(([p]) => p), true);
          if (report.failed.length)
            await message(report.failed.length + " item(s) could not be deleted:\n" + failures(report), {
              title: "Delete incomplete",
              kind: "error",
            }).catch(() => {});
        }
      }
    } catch (e) {
      setError(String(e));
    }
    finish();
  }
  function finish() {
    setWorking("");
    setSelected(new Map());
    refresh();
  }
  const openFilter = () => {
    setFilterOpen(true);
    requestAnimationFrame(() => filterInput.current?.select());
  };
  function closeFilter() {
    setQuery("");
    setFound(undefined);
    setFilterOpen(false);
    list.current?.focus();
  }
  const searchGen = useRef(0);
  async function runSearch() {
    if (!needle) return;
    setSearching(true);
    setError("");
    try {
      const count = await api.folderSearch(summary.session, needle, searchOpts.regex, searchOpts.caseSensitive);
      setFound({ needle, count, gen: ++searchGen.current });
    } catch (e) {
      if (!String(e).includes("replaced")) setError(String(e));
    } finally {
      setSearching(false);
    }
  }
  async function planSync(from: Side, deleteExtra: boolean) {
    setSync({ from, deleteExtra });
    try {
      const plan = await api.syncPlan(summary.session, from, deleteExtra);
      setSync({ from, deleteExtra, plan });
    } catch (e) {
      setSync(undefined);
      setError(String(e));
    }
  }
  async function runSync() {
    if (!sync?.plan) return;
    const { from, plan, deleteExtra } = sync;
    const to: Side = from === "left" ? "right" : "left";
    setSync(undefined);
    setWorking("Syncing…");
    const failed: [string, string][] = [];
    try {
      const copies = [...plan.create, ...plan.overwrite];
      if (copies.length) failed.push(...(await api.copyEntries(paths[from], paths[to], copies, exclusions)).failed);
      if (deleteExtra && plan.delete.length) {
        let report = await api.deleteEntries(paths[to], plan.delete, false);
        if (report.failed.length) {
          const permanent = await ask(
            report.failed.length + " item(s) could not be moved to the Trash:\n" + failures(report) +
              "\n\nDelete them permanently? This cannot be undone.",
            { title: "Trash unavailable", kind: "warning", okLabel: "Delete permanently", cancelLabel: "Keep them" },
          ).catch(() => false);
          if (permanent) report = await api.deleteEntries(paths[to], report.failed.map(([p]) => p), true);
          failed.push(...report.failed);
        }
      }
      if (failed.length)
        await message(failed.length + " item(s) failed:\n" + failures({ done: 0, failed }), {
          title: "Sync incomplete",
          kind: "error",
        }).catch(() => {});
    } catch (e) {
      setError(String(e));
    }
    finish();
  }

  handle.current = {
    copy: (from) => void copy(from),
    remove: (side) => void remove(side),
    selectAll: () => void selectAll(true),
    clearSelection: () => setSelected(new Map()),
    filter: () => {
      setSearchMode("names");
      openFilter();
    },
    search: () => {
      setSearchMode("contents");
      openFilter();
    },
    sync: (from) => void planSync(from, false),
  };
  useEffect(() => {
    onStatus(
      selected.size,
      (working ? working + " · " : "") +
        summary.differences.toLocaleString() +
        " differing · " +
        total.toLocaleString() +
        (nameQuery || foundOnly ? " matching" : " rows") +
        (summary.excluded ? " · " + summary.excluded.toLocaleString() + " excluded" : "") +
        (selected.size ? " · " + selected.size.toLocaleString() + " selected" : ""),
    );
  }, [selected, working, total, query, summary]);
  /** Right-click acts on the selection when the row is part of it, otherwise on that row. */
  function contextItems(entry: FolderEntry): MenuItem[] {
    const join = (side: Side) => paths[side].replace(/\/$/, "") + "/" + entry.path;
    const inSelection = selected.has(entry.path) && selected.size > 1;
    const subject = inSelection ? selected.size.toLocaleString() + " selected items" : "this item";
    const external = (side: Side, reveal: boolean) => () =>
      void api.openExternal(join(side), reveal).catch((e) => setError(String(e)));
    return [
      { label: "Open comparison", disabled: !entry.canOpen, run: () => open(entry.path) },
      {
        label: "Open with default app",
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: external(side, false) })),
      },
      {
        label: "Show in file manager",
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: external(side, true) })),
      },
      {
        label: "Compare with Git revision…",
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: () => onGit(join(side)) })),
      },
      "-",
      { label: "Copy " + subject + " to Modified", disabled: !!working || (!inSelection && !entry.left), run: () => void copy("left") },
      { label: "Copy " + subject + " to Original", disabled: !!working || (!inSelection && !entry.right), run: () => void copy("right") },
      "-",
      { label: "Delete " + subject + " in Original…", danger: true, disabled: !!working || (!inSelection && !entry.left), run: () => void remove("left") },
      { label: "Delete " + subject + " in Modified…", danger: true, disabled: !!working || (!inSelection && !entry.right), run: () => void remove("right") },
    ];
  }

  const rows: JSX.Element[] = [];
  for (let index = first; index < last; index++) {
    const entry = rowAt(index);
    if (!entry) {
      rows.push(
        <tr key={"pending-" + index} className="tree-row pending">
          <td colSpan={8} />
        </tr>,
      );
      continue;
    }
    const props = {
      entry,
      closed: collapsed.includes(entry.path),
      toggle: () => toggle(entry.path),
      open: () => open(entry.path),
    };
    const isSelected = selected.has(entry.path);
    rows.push(
      <tr
        key={entry.path}
        className={"tree-row " + entry.status + (isSelected ? " selected" : "")}
        aria-selected={isSelected}
        data-path={entry.path}
        onClick={(e) => {
          if ((e.target as Element).closest("button, input, a")) return;
          void pick(index, e);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!selected.has(entry.path)) {
            setSelected(new Map([[entry.path, picked(entry)]]));
            setAnchor(index);
          }
          setMenu({ x: e.clientX, y: e.clientY, entry });
        }}
      >
        <td className="pick-cell">
          <input
            type="checkbox"
            aria-label={"Select " + entry.path}
            checked={isSelected}
            onChange={() => {}}
            onClick={(e) => void pick(index, e, true)}
          />
        </td>
        <SideCells {...props} side="left" />
        <td className="tree-divider" title={entry.detail ?? statusNames[entry.status]}>
          <span className={"entry-status " + entry.status + (entry.status === "same" && entry.detail ? " equivalent" : "")}>
            {entry.status === "same" && entry.detail ? "Equivalent" : statusNames[entry.status]}
          </span>
        </td>
        <SideCells {...props} side="right" />
      </tr>,
    );
  }
  return (
    <section className="folder-results">
      {filterOpen && (
        <div className="folder-filter">
          <div className="mode small" role="group" aria-label="Search in">
            <button aria-pressed={searchMode === "names"} onClick={() => setSearchMode("names")}>
              Names
            </button>
            <button aria-pressed={searchMode === "contents"} onClick={() => setSearchMode("contents")}>
              Contents
            </button>
          </div>
          <Search size={14} />
          {searchMode === "names" ? (
            <input
              ref={filterInput}
              placeholder="Filter by name or path…"
              value={query}
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && closeFilter()}
            />
          ) : (
            <input
              ref={filterInput}
              placeholder="Text in files on either side… (Enter)"
              value={needle}
              spellCheck={false}
              onChange={(e) => setNeedle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch();
                else if (e.key === "Escape") closeFilter();
              }}
            />
          )}
          {searchMode === "contents" && (
            <>
              <label className="check small">
                <input
                  type="checkbox"
                  checked={searchOpts.caseSensitive}
                  onChange={(e) => setSearchOpts({ ...searchOpts, caseSensitive: e.target.checked })}
                />
                Match case
              </label>
              <label className="check small">
                <input
                  type="checkbox"
                  checked={searchOpts.regex}
                  onChange={(e) => setSearchOpts({ ...searchOpts, regex: e.target.checked })}
                />
                Regex
              </label>
              <button className="outline" disabled={!needle || searching} onClick={() => void runSearch()}>
                Search
              </button>
            </>
          )}
          <span className="small muted">
            {searching
              ? "Searching…"
              : searchMode === "contents" && found
                ? found.count.toLocaleString() + " files contain “" + found.needle + "”"
                : searchMode === "names" && query.trim()
                  ? total.toLocaleString() + " matching rows"
                  : ""}
          </span>
          <button className="square" title="Close (Esc)" aria-label="Close filter" onClick={closeFilter}>
            <X size={14} />
          </button>
        </div>
      )}
      {refreshing && <div className="folder-progress" aria-label="Rescanning" />}
      {error && <p role="alert" className="folder-error">{error}</p>}
      <div
        className="folder-list"
        ref={list}
        tabIndex={-1}
        onScroll={onScroll}
        onKeyDown={(e) => {
          if (e.key === "Escape") setSelected(new Map());
          else if (e.key === "Delete" && selected.size) {
            e.preventDefault();
            const sides = [...selected.values()];
            void remove(sides.some((p) => p.left) ? "left" : "right");
          } else if (e.key === "a" && e.ctrlKey) {
            e.preventDefault();
            void selectAll(true);
          }
        }}
      >
        <table className="paired-tree" aria-label="Side-by-side folder comparison" aria-rowcount={total}>
          <colgroup>
            <col className="pick-col" />
            <col className="name-col" />
            <col className="size-col" />
            <col className="date-col" />
            <col className="status-col" />
            <col className="name-col" />
            <col className="size-col" />
            <col className="date-col" />
          </colgroup>
          <thead>
            <tr>
              <th className="pick-cell" rowSpan={2}>
                <input
                  type="checkbox"
                  aria-label="Select all rows"
                  checked={total > 0 && selected.size >= total}
                  onChange={(e) => void selectAll(e.target.checked)}
                />
              </th>
              <th colSpan={3} scope="colgroup" title={paths.left}>
                Original · {paths.left.split("/").filter(Boolean).pop() || "/"}
              </th>
              <th className="tree-divider" rowSpan={2}>
                Status
              </th>
              <th colSpan={3} scope="colgroup" title={paths.right}>
                Modified · {paths.right.split("/").filter(Boolean).pop() || "/"}
              </th>
            </tr>
            <tr>
              {["Original", "Modified"].flatMap((side) =>
                ["Name", "Size", "Last modified"].map((label) => (
                  <th key={side + label} scope="col">
                    {label}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {first > 0 && (
              <tr className="spacer" aria-hidden="true">
                <td colSpan={8} style={{ height: first * ROW }} />
              </tr>
            )}
            {rows}
            {last < total && (
              <tr className="spacer" aria-hidden="true">
                <td colSpan={8} style={{ height: (total - last) * ROW }} />
              </tr>
            )}
          </tbody>
        </table>
        {fresh && total === 0 && (
          <div className="empty-state">
            <h2>
              {!summary.total
                ? summary.excluded
                  ? "All entries excluded"
                  : "Both folders are empty"
                : summary.differences === 0 && !statuses.includes("same")
                  ? "Folders match"
                  : "No entries match the selected statuses"}
            </h2>
          </div>
        )}
      </div>
      {sync && (
        <SyncDialog
          state={sync}
          paths={paths}
          onToggleDelete={(on) => void planSync(sync.from, on)}
          onCancel={() => setSync(undefined)}
          onRun={() => void runSync()}
        />
      )}
      {menu && (
        <ContextMenu at={menu} items={contextItems(menu.entry)} close={() => setMenu(undefined)} />
      )}
    </section>
  );
}

/** Shows what a one-way sync will do before anything is written. */
function SyncDialog({
  state,
  paths,
  onToggleDelete,
  onCancel,
  onRun,
}: {
  state: { from: Side; deleteExtra: boolean; plan?: SyncPlan };
  paths: Paths;
  onToggleDelete: (on: boolean) => void;
  onCancel: () => void;
  onRun: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const to: Side = state.from === "left" ? "right" : "left";
  const plan = state.plan;
  const total = plan ? plan.create.length + plan.overwrite.length + (state.deleteExtra ? plan.delete.length : 0) : 0;
  const group = (title: string, items: string[], tone = "") =>
    items.length > 0 && (
      <details open={items.length <= 30}>
        <summary className={tone}>
          {title} · {items.length.toLocaleString()}
        </summary>
        <ul>
          {items.slice(0, 500).map((p) => (
            <li key={p}>{p}</li>
          ))}
          {items.length > 500 && <li className="muted">… {(items.length - 500).toLocaleString()} more</li>}
        </ul>
      </details>
    );
  return (
    <dialog className="filters-dialog sync-dialog" ref={dialog} onCancel={onCancel} aria-labelledby="sync-title">
      <div className="filter-heading">
        <h2 id="sync-title">
          Sync {sideName[state.from]} → {sideName[to]}
        </h2>
        <button aria-label="Close" onClick={onCancel}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body">
        <p className="small muted">
          Makes <b>{paths[to]}</b> match <b>{paths[state.from]}</b> for the entries in this scan. Excluded names are
          skipped. Nothing is written until you press Sync.
        </p>
        {!plan ? (
          <p>Planning…</p>
        ) : (
          <>
            {group("Copy new", plan.create)}
            {group("Overwrite changed", plan.overwrite)}
            <label className="check">
              <input type="checkbox" checked={state.deleteExtra} onChange={(e) => onToggleDelete(e.target.checked)} />
              Move entries that exist only in {sideName[to]} to the Trash
            </label>
            {state.deleteExtra && group("Delete", plan.delete, "danger")}
            {group("Skipped (unreadable)", plan.unreadable, "muted")}
            {!total && <p>{sideName[to]} already matches.</p>}
          </>
        )}
      </div>
      <div className="filter-footer">
        <button onClick={onCancel}>Cancel</button>
        <button className="filled" disabled={!plan || !total} onClick={onRun}>
          Sync {total ? total.toLocaleString() + " items" : ""}
        </button>
      </div>
    </dialog>
  );
}
