import { useEffect, useRef, useState } from "react";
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
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  type FolderEntry,
  type FolderListing,
  type FolderStatus,
  type FolderSummary,
  type Paths,
  type Report,
  type Side,
} from "./protocol";
import { statusNames } from "./FolderFilters";
import { sideName } from "./util";

/** Which sides a selected entry exists on. */
type Picked = Record<Side, boolean>;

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
  statuses,
  exclusions,
  onOpen,
}: {
  summary: FolderSummary;
  paths: Paths;
  refresh: () => void;
  statuses: FolderStatus[];
  exclusions: string[];
  onOpen: (pair: Paths, files: boolean) => void;
}) {
  const [selected, setSelected] = useState<Map<string, Picked>>(new Map());
  const [anchor, setAnchor] = useState<number>();
  const [working, setWorking] = useState("");
  const [start, setStart] = useState(0);
  const [collapsed, setCollapsed] = useState<number[]>([]);
  const [page, setPage] = useState<FolderListing>();
  const [error, setError] = useState("");
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    setError("");
    api
      .folderListing(summary.session, start, statuses, collapsed)
      .then((result) => {
        if (!current) return;
        if (start > 0 && start >= result.total) {
          setStart(Math.max(0, Math.floor((result.total - 1) / 100) * 100));
          return;
        }
        setPage(result);
      })
      .catch((e) => {
        if (current) setError(String(e));
      });
    return () => {
      current = false;
    };
  }, [summary.session, start, statuses, collapsed]);
  function go(offset: number) {
    setStart(offset);
    if (list.current) list.current.scrollTop = 0;
  }
  function toggle(id: number) {
    setCollapsed((ids) =>
      ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id],
    );
  }
  function open(path: string) {
    const join = (base: string) => base.replace(/\/$/, "") + "/" + path;
    onOpen({ left: join(paths.left), right: join(paths.right) }, true);
  }
  const picked = (e: FolderEntry): Picked => ({ left: !!e.left, right: !!e.right });
  /** Plain click selects one row, Ctrl toggles, Shift extends from the last clicked row. */
  function pick(index: number, e: { ctrlKey: boolean; shiftKey: boolean }, toggleOnly = false) {
    const rows = page?.rows ?? [];
    const entry = rows[index];
    if (!entry) return;
    setSelected((prev) => {
      const next = new Map(e.ctrlKey || e.shiftKey || toggleOnly ? prev : []);
      if (e.shiftKey && anchor !== undefined) {
        const [a, b] = [Math.min(anchor, index), Math.max(anchor, index)];
        for (const r of rows.slice(a, b + 1)) next.set(r.path, picked(r));
      } else if ((e.ctrlKey || toggleOnly) && next.has(entry.path)) next.delete(entry.path);
      else next.set(entry.path, picked(entry));
      return next;
    });
    if (!e.shiftKey) setAnchor(index);
  }
  const pageRows = page?.rows ?? [];
  const allOnPage = pageRows.length > 0 && pageRows.every((r) => selected.has(r.path));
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
      finish();
    } catch (e) {
      setError(String(e));
      setWorking("");
    }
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
      finish();
    } catch (e) {
      setError(String(e));
      setWorking("");
    }
  }
  function finish() {
    setWorking("");
    setSelected(new Map());
    refresh();
  }
  const total = page?.total ?? 0;
  return (
    <section className="folder-results">
      <div className="workbar">
        <div className="work-title">
          <strong>
            {summary.differences.toLocaleString()} differing{" "}
            {summary.differences === 1 ? "entry" : "entries"}
          </strong>
          {summary.excluded > 0 && (
            <span
              className="muted small"
              title="Matching files and folder roots skipped during the scan"
            >
              {summary.excluded.toLocaleString()} excluded
            </span>
          )}
        </div>
        <div className="nav-controls folder-actions">
          {selected.size > 0 && (
            <>
              <span className="small muted">{selected.size.toLocaleString()} selected</span>
              <button
                disabled={!!working || !count("left")}
                title="Copy the selected Original entries to Modified"
                onClick={() => void copy("left")}
              >
                Copy to Modified
                <ArrowRight size={15} />
              </button>
              <button
                disabled={!!working || !count("right")}
                title="Copy the selected Modified entries to Original"
                onClick={() => void copy("right")}
              >
                <ArrowLeft size={15} />
                Copy to Original
              </button>
              <button
                className="danger"
                disabled={!!working || !count("left")}
                title="Move the selected entries in Original to the Trash"
                onClick={() => void remove("left")}
              >
                <Trash2 size={14} />
                Delete in Original
              </button>
              <button
                className="danger"
                disabled={!!working || !count("right")}
                title="Move the selected entries in Modified to the Trash"
                onClick={() => void remove("right")}
              >
                <Trash2 size={14} />
                Delete in Modified
              </button>
              <button
                className="square"
                title="Clear selection (Esc)"
                aria-label="Clear selection"
                onClick={() => setSelected(new Map())}
              >
                <X size={14} />
              </button>
            </>
          )}
          {working && <span className="small muted">{working}</span>}
          <button onClick={refresh} disabled={!!working}>
            <RefreshCw size={14} />
            Refresh
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <div
        className="folder-list"
        ref={list}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") setSelected(new Map());
          else if (e.key === "a" && e.ctrlKey) {
            e.preventDefault();
            setSelected(new Map(pageRows.map((r) => [r.path, picked(r)])));
          }
        }}
      >
        <table
          className="paired-tree"
          aria-label="Side-by-side folder comparison"
        >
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
                  aria-label="Select all rows on this page"
                  checked={allOnPage}
                  onChange={(e) =>
                    setSelected((prev) => {
                      const next = new Map(prev);
                      for (const r of pageRows)
                        if (e.target.checked) next.set(r.path, picked(r));
                        else next.delete(r.path);
                      return next;
                    })
                  }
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
            {page?.rows.map((entry, index) => {
              const props = {
                entry,
                closed: collapsed.includes(entry.id),
                toggle: () => toggle(entry.id),
                open: () => open(entry.path),
              };
              return (
                <tr
                  key={entry.id}
                  className={
                    "tree-row " + entry.status + (selected.has(entry.path) ? " selected" : "")
                  }
                  aria-selected={selected.has(entry.path)}
                  data-path={entry.path}
                  onClick={(e) => {
                    if ((e.target as Element).closest("button, input, a")) return;
                    pick(index, e);
                  }}
                >
                  <td className="pick-cell">
                    <input
                      type="checkbox"
                      aria-label={"Select " + entry.path}
                      checked={selected.has(entry.path)}
                      onChange={() => {}}
                      onClick={(e) => pick(index, e, true)}
                    />
                  </td>
                  <SideCells {...props} side="left" />
                  <td className="tree-divider">
                    <span
                      className={"entry-status " + entry.status}
                      title={entry.detail ?? statusNames[entry.status]}
                    >
                      {statusNames[entry.status]}
                    </span>
                    {entry.detail && (
                      <small className="entry-detail">{entry.detail}</small>
                    )}
                  </td>
                  <SideCells {...props} side="right" />
                </tr>
              );
            })}
          </tbody>
        </table>
        {page && total === 0 && (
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
      <div className="workbar">
        <span>
          {total
            ? (start + 1).toLocaleString() +
              "–" +
              Math.min(total, start + 100).toLocaleString() +
              " of " +
              total.toLocaleString()
            : "0 entries"}
        </span>
        <div className="nav-controls">
          <button disabled={!start} onClick={() => go(start - 100)}>
            Previous page
          </button>
          <button
            disabled={start + 100 >= total}
            onClick={() => go(start + 100)}
          >
            Next page
          </button>
        </div>
      </div>
    </section>
  );
}
