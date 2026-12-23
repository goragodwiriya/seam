import { lang, t, tDetail, tError } from "./i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  File,
  FileDiff,
  Folder,
  FolderOpen,
  FolderSearch,
  Link2,
  RotateCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { ContextMenu, SideActionIcon, type MenuItem } from "./Menu";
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

/** Which sides a selected entry exists on, and whether it opens as a file pair. */
export type Picked = Record<Side, boolean> & { open?: boolean };
/** The filter bar as the user left it. */
interface FilterMemory {
  open: boolean;
  mode: "names" | "contents";
  query: string;
  needle: string;
  regex: boolean;
  caseSensitive: boolean;
}
/** View state kept by the tab so a rescan, or a reload of the window, does not lose it. */
export interface FolderMemory {
  collapsed: string[];
  scrollTop: number;
  selected: Map<string, Picked>;
  filter: FilterMemory;
  /** Writes the state to the session store, if this memory has one. */
  save: () => void;
}
export const freshMemory = (): FolderMemory => ({
  collapsed: [],
  scrollTop: 0,
  selected: new Map(),
  filter: { open: false, mode: "names", query: "", needle: "", regex: false, caseSensitive: false },
  save: () => {},
});
const memoryKey = (tab: number) => "seam.folder." + tab;
/**
 * Memory for folder tab `tab` showing `pair`, backed by sessionStorage: it survives a
 * reload of the window but not a restart of the app.
 */
export function sessionMemory(tab: number, pair: Paths): FolderMemory {
  const key = memoryKey(tab);
  const memory = freshMemory();
  try {
    const raw = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (raw && raw.left === pair.left && raw.right === pair.right) {
      if (Array.isArray(raw.collapsed)) memory.collapsed = raw.collapsed;
      if (typeof raw.scrollTop === "number") memory.scrollTop = raw.scrollTop;
      if (Array.isArray(raw.selected)) memory.selected = new Map(raw.selected);
      memory.filter = { ...memory.filter, ...raw.filter };
    }
  } catch {
    /* A damaged entry starts fresh. */
  }
  let timer = 0;
  memory.save = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      try {
        sessionStorage.setItem(
          key,
          JSON.stringify({
            left: pair.left,
            right: pair.right,
            collapsed: memory.collapsed,
            scrollTop: memory.scrollTop,
            selected: [...memory.selected],
            filter: memory.filter,
          }),
        );
      } catch {
        /* Storage full: the state still lives for this page. */
      }
    }, 200);
  };
  return memory;
}
export function forgetMemory(tab: number) {
  try {
    sessionStorage.removeItem(memoryKey(tab));
  } catch {
    /* ignore */
  }
}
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
  /** The differing file before or after `path`, as a pair to open. */
  neighbour: (path: string, forward: boolean) => Promise<{ path: string; pair: Paths } | undefined>;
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

const formats = new Map<string, Intl.DateTimeFormat>();
/** Short date and time in the interface language (Thai uses the Buddhist era). */
function formatDate(ms: number) {
  const tag = lang() === "th" ? "th-TH" : "en-GB";
  let f = formats.get(tag);
  if (!f)
    formats.set(
      tag,
      (f = new Intl.DateTimeFormat(tag, { dateStyle: "short", timeStyle: "short" })),
    );
  return f.format(ms);
}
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
}: {
  entry: FolderEntry;
  side: Side;
  closed: boolean;
  toggle: () => void;
}) {
  // An entry missing on this side shows the other side's name, struck through and faded,
  // so both halves keep the same tree shape (as Meld does).
  const own = entry[side];
  const item = own ?? entry[side === "left" ? "right" : "left"]!;
  const ghost = !own;
  const parts = entry.path.split("/");
  const isFolder = item.kind === "folder";
  const Icon = isFolder ? (closed ? Folder : FolderOpen) : item.kind === "link" ? Link2 : File;
  const label = parts[parts.length - 1];
  const content = (
    <>
      <Icon size={15} />
      <span>{label}</span>
    </>
  );
  return (
    <>
      <td
        className={"tree-cell" + (side === "right" ? " side-start" : "") + (ghost ? " absent" : "")}
        aria-label={ghost ? t("Absent on {side}", { side: sideName[side] }) : undefined}
      >
        <div style={{ paddingLeft: Math.min(parts.length - 1, 6) * 11 }}>
          {isFolder && entry.expandable ? (
            <button
              className="tree-toggle"
              tabIndex={ghost ? -1 : undefined}
              aria-label={t(closed ? "Expand {path}" : "Collapse {path}", { path: entry.path })}
              aria-expanded={!closed}
              onClick={toggle}
            >
              {closed ? <ChevronRight /> : <ChevronDown />}
            </button>
          ) : (
            <span className="tree-spacer" />
          )}
          <span
            className={"tree-name" + (entry.canOpen ? " file-link" : "")}
            title={
              entry.path +
              (entry.canOpen
                ? " · " +
                  (entry.left && entry.right
                    ? t("Double-click to open the file diff")
                    : t("Double-click to open against an empty file"))
                : "")
            }
          >
            {content}
          </span>
        </div>
      </td>
      {ghost ? (
        <>
          <td className="tree-size" />
          <td className="tree-date" />
        </>
      ) : (
        <>
          <td
            className="tree-size"
            title={item.size === null ? undefined : t("{n} bytes", { n: item.size })}
          >
            {size(item.size)}
          </td>
          <td
            className="tree-date"
            title={
              item.modifiedMs === null ? undefined : new Date(item.modifiedMs).toLocaleString()
            }
          >
            {item.modifiedMs === null ? "—" : formatDate(item.modifiedMs)}
          </td>
        </>
      )}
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
  /** Opens a file pair; `path` is relative to the compared folders. */
  onOpen: (pair: Paths, files: boolean, path: string) => void;
  handle: React.MutableRefObject<FolderHandle | undefined>;
  /** Selection size and status text for the window's menus and status bar. */
  onStatus: (selected: number, text: string) => void;
  /** Compare a path with a Git revision. */
  onGit: (path: string) => void;
}) {
  const [searchMode, setSearchMode] = useState(memory.filter.mode);
  const [needle, setNeedle] = useState(memory.filter.needle);
  const [searchOpts, setSearchOpts] = useState({
    regex: memory.filter.regex,
    caseSensitive: memory.filter.caseSensitive,
  });
  const [found, setFound] = useState<{ needle: string; count: number; gen: number }>();
  const [searching, setSearching] = useState(false);
  const [sync, setSync] = useState<{ from: Side; deleteExtra: boolean; plan?: SyncPlan }>();
  const [query, setQuery] = useState(memory.filter.query);
  const [filterOpen, setFilterOpen] = useState(memory.filter.open);
  useEffect(() => {
    memory.filter = { open: filterOpen, mode: searchMode, query, needle, ...searchOpts };
    memory.save();
  }, [filterOpen, searchMode, query, needle, searchOpts]);
  const filterInput = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: FolderEntry }>();
  const [selected, setSelectedState] = useState(memory.selected);
  const setSelected = (next: Map<string, Picked>) => {
    memory.selected = next;
    memory.save();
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
    summary.session +
    "|" +
    statuses.join(",") +
    "|" +
    collapsed.join("\n") +
    "|" +
    query.trim();
  const fresh = cache?.key === key;
  const total = cache?.total ?? 0;
  const first = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const last = Math.min(total, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const fromChunk = Math.floor(first / CHUNK);
  const toChunk = fresh
    ? Math.max(fromChunk, Math.floor(Math.max(0, last - 1) / CHUNK))
    : fromChunk;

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
    const observer = new ResizeObserver(() => setView((v) => ({ ...v, height: el.clientHeight })));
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
      memory.save();
      setView({ top: el.scrollTop, height: el.clientHeight });
    });
  };

  const rowAt = (i: number) => cache?.chunks.get(Math.floor(i / CHUNK))?.[i % CHUNK];
  function toggle(path: string) {
    const next = collapsed.includes(path)
      ? collapsed.filter((x) => x !== path)
      : [...collapsed, path];
    memory.collapsed = next;
    memory.save();
    setCollapsedState(next);
  }
  const pairOf = (path: string) => {
    const join = (base: string) => base.replace(/\/$/, "") + "/" + path;
    return { left: join(paths.left), right: join(paths.right) };
  };
  function open(path: string) {
    onOpen(pairOf(path), true, path);
  }
  const picked = (e: FolderEntry): Picked => ({
    left: !!e.left,
    right: !!e.right,
    open: e.canOpen,
  });
  /** Rows [a, b], from the cache when loaded, otherwise fetched. */
  const rowsBetween = useCallback(
    async (a: number, b: number) => {
      const rows: FolderEntry[] = [];
      for (let i = a; i <= b; i++) {
        const r = rowAt(i);
        if (!r) {
          const all = await api.folderListing(
            summary.session,
            a,
            b - a + 1,
            statuses,
            collapsed,
            nameQuery,
            foundOnly,
          );
          return all.rows;
        }
        rows.push(r);
      }
      return rows;
    },
    [cache, summary.session, statuses, collapsed, nameQuery, foundOnly],
  );
  /** Plain click selects one row, Ctrl toggles, Shift extends from the last clicked row. */
  async function pick(
    index: number,
    e: { ctrlKey: boolean; shiftKey: boolean },
    toggleOnly = false,
  ) {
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
  const describe = (items: string[]) =>
    items.length === 1 ? "“" + items[0] + "”" : t("{n} items", { n: items.length });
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
      t(
        "Copy {items} from {from} to {to}?\n\nExisting files in {to} are overwritten and folders are merged. Excluded names are skipped.",
        { items: describe(items), from: sideName[from], to: sideName[to] },
      ),
      {
        title: t("Copy to {side}", { side: sideName[to] }),
        kind: "warning",
        okLabel: t("Copy"),
        cancelLabel: t("Cancel"),
      },
    ).catch(() => false);
    if (!ok) return;
    setWorking(t("Copying…"));
    try {
      const report = await api.copyEntries(paths[from], paths[to], items, exclusions);
      if (report.failed.length)
        await message(
          t("{n} item(s) could not be copied:", { n: report.failed.length }) +
            "\n" +
            failures(report),
          {
            title: t("Copy incomplete"),
            kind: "error",
          },
        ).catch(() => {});
    } catch (e) {
      setError(String(e));
    }
    finish();
  }
  async function remove(side: Side) {
    const items = [...selected].filter(([, p]) => p[side]).map(([path]) => path);
    if (!items.length) return;
    const ok = await ask(
      t("Move {items} in {side} to the Trash?", { items: describe(items), side: sideName[side] }),
      {
        title: t("Delete from {side}", { side: sideName[side] }),
        kind: "warning",
        okLabel: t("Move to Trash"),
        cancelLabel: t("Cancel"),
      },
    ).catch(() => false);
    if (!ok) return;
    setWorking(t("Deleting…"));
    try {
      let report = await api.deleteEntries(paths[side], items, false);
      if (report.failed.length) {
        const permanent = await ask(
          report.failed.length +
            " item(s) could not be moved to the Trash:\n" +
            failures(report) +
            "\n\nDelete them permanently? This cannot be undone.",
          {
            title: t("Trash unavailable"),
            kind: "warning",
            okLabel: t("Delete permanently"),
            cancelLabel: t("Keep them"),
          },
        ).catch(() => false);
        if (permanent) {
          report = await api.deleteEntries(
            paths[side],
            report.failed.map(([p]) => p),
            true,
          );
          if (report.failed.length)
            await message(
              t("{n} item(s) could not be deleted:", { n: report.failed.length }) +
                "\n" +
                failures(report),
              {
                title: t("Delete incomplete"),
                kind: "error",
              },
            ).catch(() => {});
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
      const count = await api.folderSearch(
        summary.session,
        needle,
        searchOpts.regex,
        searchOpts.caseSensitive,
      );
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
    setWorking(t("Syncing…"));
    const failed: [string, string][] = [];
    try {
      const copies = [...plan.create, ...plan.overwrite];
      if (copies.length)
        failed.push(...(await api.copyEntries(paths[from], paths[to], copies, exclusions)).failed);
      if (deleteExtra && plan.delete.length) {
        let report = await api.deleteEntries(paths[to], plan.delete, false);
        if (report.failed.length) {
          const permanent = await ask(
            report.failed.length +
              " item(s) could not be moved to the Trash:\n" +
              failures(report) +
              "\n\nDelete them permanently? This cannot be undone.",
            {
              title: t("Trash unavailable"),
              kind: "warning",
              okLabel: t("Delete permanently"),
              cancelLabel: t("Keep them"),
            },
          ).catch(() => false);
          if (permanent)
            report = await api.deleteEntries(
              paths[to],
              report.failed.map(([p]) => p),
              true,
            );
          failed.push(...report.failed);
        }
      }
      if (failed.length)
        await message(
          t("{n} item(s) failed:", { n: failed.length }) + "\n" + failures({ done: 0, failed }),
          {
            title: t("Sync incomplete"),
            kind: "error",
          },
        ).catch(() => {});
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
    neighbour: async (path, forward) => {
      const next = await api
        .folderNeighbour(summary.session, path, forward, statuses)
        .catch(() => null);
      return next === null ? undefined : { path: next, pair: pairOf(next) };
    },
  };
  useEffect(() => {
    onStatus(
      selected.size,
      (working ? working + " · " : "") +
        t("{n} differing", { n: summary.differences }) +
        " · " +
        t(nameQuery || foundOnly ? "{n} matching" : "{n} rows", { n: total }) +
        (summary.excluded ? " · " + t("{n} excluded", { n: summary.excluded }) : "") +
        (selected.size ? " · " + t("{n} selected", { n: selected.size }) : ""),
    );
  }, [selected, working, total, query, summary]);
  /** Right-click acts on the selection when the row is part of it, otherwise on that row. */
  function contextItems(entry: FolderEntry): MenuItem[] {
    const join = (side: Side) => paths[side].replace(/\/$/, "") + "/" + entry.path;
    const inSelection = selected.has(entry.path) && selected.size > 1;
    const subject = inSelection ? t("{n} selected items", { n: selected.size }) : t("this item");
    const external = (side: Side, reveal: boolean) => () =>
      void api.openExternal(join(side), reveal).catch((e) => setError(String(e)));
    return [
      { label: t("Open comparison"), disabled: !entry.canOpen, run: () => open(entry.path) },
      {
        label: t("Open with default app"),
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: external(side, false) })),
      },
      {
        label: t("Show in file manager"),
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: external(side, true) })),
      },
      {
        label: t("Compare with Git revision…"),
        items: (["left", "right"] as const)
          .filter((side) => entry[side])
          .map((side) => ({ label: sideName[side], run: () => onGit(join(side)) })),
      },
      "-",
      {
        label: t("Copy {what} to {side}", { what: subject, side: sideName.right }),
        icon: <SideActionIcon action="copy" side="right" />,
        disabled: !!working || (!inSelection && !entry.left),
        run: () => void copy("left"),
      },
      {
        label: t("Copy {what} to {side}", { what: subject, side: sideName.left }),
        icon: <SideActionIcon action="copy" side="left" />,
        disabled: !!working || (!inSelection && !entry.right),
        run: () => void copy("right"),
      },
      "-",
      {
        label: t("Delete {what} in {side}…", { what: subject, side: sideName.left }),
        icon: <SideActionIcon action="delete" side="left" />,
        danger: true,
        disabled: !!working || (!inSelection && !entry.left),
        run: () => void remove("left"),
      },
      {
        label: t("Delete {what} in {side}…", { what: subject, side: sideName.right }),
        icon: <SideActionIcon action="delete" side="right" />,
        danger: true,
        disabled: !!working || (!inSelection && !entry.right),
        run: () => void remove("right"),
      },
    ];
  }

  // What the toolbar can do with the current selection.
  const chosen = [...selected];
  const single = chosen.length === 1 ? chosen[0] : undefined;
  const onSide = (side: Side) => chosen.some(([, p]) => p[side]);
  const openSide = (side: Side, reveal: boolean) => {
    if (!single) return;
    const path = paths[side].replace(/\/$/, "") + "/" + single[0];
    void api.openExternal(path, reveal).catch((e) => setError(String(e)));
  };
  const toolbar = (
    <div className="merge-heads toolbar folder-toolbar">
      {(["left", "right"] as const).map((side) => {
        const to: Side = side === "left" ? "right" : "left";
        const where = { side: sideName[side] };
        const tool = (
          key: string,
          label: string,
          disabled: boolean,
          run: () => void,
          icon: JSX.Element,
          danger = false,
        ) => (
          <button
            key={key}
            className={"square" + (danger ? " danger" : "")}
            disabled={disabled}
            title={label}
            aria-label={label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={run}
          >
            {icon}
          </button>
        );
        const items = [
          tool(
            "reveal",
            t("Show in file manager ({side})", where),
            !single?.[1][side],
            () => openSide(side, true),
            <FolderSearch size={15} />,
          ),
          tool(
            "external",
            t("Open with default app ({side})", where),
            !single?.[1][side],
            () => openSide(side, false),
            <ExternalLink size={15} />,
          ),
          tool(
            "delete",
            t("Delete the selection in {side}…", where),
            !!working || !onSide(side),
            () => void remove(side),
            <Trash2 size={15} />,
            true,
          ),
          tool(
            "copy",
            t("Copy the selection to {side}", { side: sideName[to] }),
            !!working || !onSide(side),
            () => void copy(side),
            side === "left" ? (
              <ArrowRight size={15} className="toward-right" />
            ) : (
              <ArrowLeft size={15} className="toward-left" />
            ),
          ),
        ];
        // Mirrored, so the copy buttons sit next to the middle.
        return (
          <div className={"merge-group " + side} key={side}>
            {side === "left" ? items : items.reverse()}
          </div>
        );
      })}
      <div className="merge-nav">
        <button
          className="square"
          disabled={!single?.[1].open}
          title={t("Open comparison (Enter, double-click)")}
          aria-label={t("Open comparison")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => single && open(single[0])}
        >
          <FileDiff size={15} />
        </button>
        <button
          className="square"
          disabled={refreshing || !!working}
          title={t("Refresh (F5)")}
          aria-label={t("Refresh")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={refresh}
        >
          <RotateCw size={15} />
        </button>
      </div>
    </div>
  );

  const rows: JSX.Element[] = [];
  for (let index = first; index < last; index++) {
    const entry = rowAt(index);
    if (!entry) {
      rows.push(
        <tr key={"pending-" + index} className="tree-row pending">
          <td colSpan={7} />
        </tr>,
      );
      continue;
    }
    const props = {
      entry,
      closed: collapsed.includes(entry.path),
      toggle: () => toggle(entry.path),
    };
    const isSelected = selected.has(entry.path);
    rows.push(
      <tr
        key={entry.path}
        className={"tree-row " + entry.status + (isSelected ? " selected" : "")}
        title={
          entry.status === "same" && entry.detail
            ? t("Equivalent") + " · " + tDetail(entry.detail)
            : entry.detail
              ? tDetail(entry.detail)
              : statusNames[entry.status]
        }
        aria-selected={isSelected}
        data-path={entry.path}
        onClick={(e) => {
          if ((e.target as Element).closest("button, input, a")) return;
          void pick(index, e);
        }}
        onDoubleClick={(e) => {
          if ((e.target as Element).closest("button, input, a")) return;
          window.getSelection()?.removeAllRanges();
          if (entry.canOpen) open(entry.path);
          else if (entry.expandable) toggle(entry.path);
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
            aria-label={t("Select {path}", { path: entry.path })}
            checked={isSelected}
            onChange={() => {}}
            onClick={(e) => void pick(index, e, true)}
          />
        </td>
        <SideCells {...props} side="left" />
        <SideCells {...props} side="right" />
      </tr>,
    );
  }
  return (
    <section className="folder-results">
      {toolbar}
      {filterOpen && (
        <div className="folder-filter">
          <div className="mode small" role="group" aria-label={t("Search in")}>
            <button aria-pressed={searchMode === "names"} onClick={() => setSearchMode("names")}>
              {t("Names")}
            </button>
            <button
              aria-pressed={searchMode === "contents"}
              onClick={() => setSearchMode("contents")}
            >
              {t("Contents")}
            </button>
          </div>
          <Search size={14} />
          {searchMode === "names" ? (
            <input
              ref={filterInput}
              placeholder={t("Filter by name or path…")}
              value={query}
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && closeFilter()}
            />
          ) : (
            <input
              ref={filterInput}
              placeholder={t("Text in files on either side… (Enter)")}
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
                  onChange={(e) =>
                    setSearchOpts({ ...searchOpts, caseSensitive: e.target.checked })
                  }
                />
                {t("Match case")}
              </label>
              <label className="check small">
                <input
                  type="checkbox"
                  checked={searchOpts.regex}
                  onChange={(e) => setSearchOpts({ ...searchOpts, regex: e.target.checked })}
                />
                {t("Regex")}
              </label>
              <button
                className="outline"
                disabled={!needle || searching}
                onClick={() => void runSearch()}
              >
                {t("Search")}
              </button>
            </>
          )}
          <span className="small muted">
            {searching
              ? t("Searching…")
              : searchMode === "contents" && found
                ? t("{n} files contain “{text}”", { n: found.count, text: found.needle })
                : searchMode === "names" && query.trim()
                  ? t("{n} matching rows", { n: total })
                  : ""}
          </span>
          <button
            className="square"
            title={t("Close (Esc)")}
            aria-label={t("Close filter")}
            onClick={closeFilter}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {refreshing && <div className="folder-progress" aria-label={t("Rescanning")} />}
      {error && (
        <p role="alert" className="folder-error">
          {tError(error)}
        </p>
      )}
      <div
        className="folder-list"
        ref={list}
        tabIndex={-1}
        onScroll={onScroll}
        onKeyDown={(e) => {
          if (e.key === "Escape") setSelected(new Map());
          else if (e.key === "Enter" && single?.[1].open) {
            e.preventDefault();
            open(single[0]);
          } else if (e.key === "Delete" && selected.size) {
            e.preventDefault();
            const sides = [...selected.values()];
            void remove(sides.some((p) => p.left) ? "left" : "right");
          } else if (e.key === "a" && e.ctrlKey) {
            e.preventDefault();
            void selectAll(true);
          }
        }}
      >
        <table
          className="paired-tree"
          aria-label={t("Side-by-side folder comparison")}
          aria-rowcount={total}
        >
          <colgroup>
            <col className="pick-col" />
            <col className="name-col" />
            <col className="size-col" />
            <col className="date-col" />
            <col className="name-col" />
            <col className="size-col" />
            <col className="date-col" />
          </colgroup>
          <thead>
            <tr>
              <th className="pick-cell">
                <input
                  type="checkbox"
                  aria-label={t("Select all rows")}
                  checked={total > 0 && selected.size >= total}
                  onChange={(e) => void selectAll(e.target.checked)}
                />
              </th>
              {/* The path bar above names each side, so the columns only need their labels. */}
              {["left", "right"].flatMap((side) =>
                ["Name", "Size", "Last modified"].map((label) => (
                  <th
                    key={side + label}
                    scope="col"
                    className={side === "right" && label === "Name" ? "side-start" : undefined}
                  >
                    {t(label)}
                  </th>
                )),
              )}
            </tr>
          </thead>
          <tbody>
            {first > 0 && (
              <tr className="spacer" aria-hidden="true">
                <td colSpan={7} style={{ height: first * ROW }} />
              </tr>
            )}
            {rows}
            {last < total && (
              <tr className="spacer" aria-hidden="true">
                <td colSpan={7} style={{ height: (total - last) * ROW }} />
              </tr>
            )}
          </tbody>
        </table>
        {fresh && total === 0 && (
          <div className="empty-state">
            <h2>
              {!summary.total
                ? summary.excluded
                  ? t("All entries excluded")
                  : t("Both folders are empty")
                : summary.differences === 0 && !statuses.includes("same")
                  ? t("Folders match")
                  : t("No entries match the selected statuses")}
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
  const total = plan
    ? plan.create.length + plan.overwrite.length + (state.deleteExtra ? plan.delete.length : 0)
    : 0;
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
          {items.length > 500 && (
            <li className="muted">{t("… {n} more", { n: items.length - 500 })}</li>
          )}
        </ul>
      </details>
    );
  return (
    <dialog
      className="filters-dialog sync-dialog"
      ref={dialog}
      onCancel={onCancel}
      aria-labelledby="sync-title"
    >
      <div className="filter-heading">
        <h2 id="sync-title">
          {t("Sync {from} → {to}", { from: sideName[state.from], to: sideName[to] })}
        </h2>
        <button aria-label={t("Close")} onClick={onCancel}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body">
        <p className="small muted">
          {t(
            "Makes {to} match {from} for the entries in this scan. Excluded names are skipped. Nothing is written until you press Sync.",
            { to: paths[to], from: paths[state.from] },
          )}
        </p>
        {!plan ? (
          <p>{t("Planning…")}</p>
        ) : (
          <>
            {group(t("Copy new"), plan.create)}
            {group(t("Overwrite changed"), plan.overwrite)}
            <label className="check">
              <input
                type="checkbox"
                checked={state.deleteExtra}
                onChange={(e) => onToggleDelete(e.target.checked)}
              />
              {t("Move entries that exist only in {side} to the Trash", { side: sideName[to] })}
            </label>
            {state.deleteExtra && group(t("Delete"), plan.delete, "danger")}
            {group(t("Skipped (unreadable)"), plan.unreadable, "muted")}
            {!total && <p>{t("{side} already matches.", { side: sideName[to] })}</p>}
          </>
        )}
      </div>
      <div className="filter-footer">
        <button onClick={onCancel}>{t("Cancel")}</button>
        <button className="filled" disabled={!plan || !total} onClick={onRun}>
          {total ? t("Sync {n} items", { n: total }) : t("Sync")}
        </button>
      </div>
    </dialog>
  );
}
