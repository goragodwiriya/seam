import { t } from "./i18n";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ChevronsUpDown, Map as MapIcon } from "lucide-react";
import { api, type Side, type Summary } from "./protocol";
import type { Frame } from "./Editor";

const Editor = lazy(() => import("./Editor"));
const SIZE = 256;
export default function Workspace({
  active,
  summary,
  inline,
  theme,
  onCursor,
}: {
  active: boolean;
  summary: Summary;
  inline: boolean;
  theme: string;
  onCursor: (s: Side, n: number, col: number) => void;
}) {
  const [frame, setFrame] = useState<Frame>();
  const [row, setRow] = useState(0);
  const [change, setChange] = useState<number>();
  const [error, setError] = useState("");
  const latest = useRef(0);
  const pending = useRef<number>();
  const nav = useRef(0);
  const anchor = useRef(0);
  const selected = useRef<number>();
  const load = useCallback(
    async (target: number, navigate: boolean, start: number, byteOffset = 0) => {
      start = Math.max(0, Math.min(start, summary.rows - SIZE));
      if (!navigate && pending.current === start) return;
      const sequence = ++latest.current;
      pending.current = start;
      try {
        const page = await api.window({
          session: summary.session,
          start,
          count: SIZE,
          byteOffset,
        });
        if (sequence !== latest.current) return;
        const at = navigate ? target : Math.min(page.end - 1, Math.max(page.start, anchor.current));
        anchor.current = Math.max(0, at);
        setFrame({ page, anchor: anchor.current, navigate, sequence });
        setRow(anchor.current);
        setError("");
      } catch (e) {
        if (sequence === latest.current) setError(String(e));
      } finally {
        if (sequence === latest.current) pending.current = undefined;
      }
    },
    [summary],
  );
  const go = useCallback(
    (target: number, byteOffset = 0) => {
      target = Math.min(Math.max(0, summary.rows - 1), Math.max(0, target));
      anchor.current = target;
      setRow(target);
      void load(target, true, target - 64, byteOffset);
    },
    [summary, load],
  );
  const jump = useCallback(
    async (forward: boolean) => {
      const seq = ++nav.current;
      try {
        const h = await api.jump({
          session: summary.session,
          row: selected.current ?? anchor.current,
          forward,
          inclusive: selected.current === undefined,
        });
        if (h && seq === nav.current) {
          selected.current = h.row;
          setChange(h.index);
          go(h.row, h.byteOffset);
        }
      } catch (e) {
        if (seq === nav.current) setError(String(e));
      }
    },
    [go, summary],
  );
  // Open on the first difference, or at the top when the files match.
  useEffect(() => {
    if (summary.changes) void jump(true);
    else void load(0, true, 0);
    return () => {
      latest.current++;
      nav.current++;
    };
  }, [load, jump]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (!active) return;
      if (e.key === "F7" || (e.altKey && ["ArrowDown", "ArrowUp"].includes(e.key))) {
        e.preventDefault();
        void jump(e.key === "F7" ? !e.shiftKey : e.key === "ArrowDown");
      }
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [jump, active]);
  const manual = () => {
    nav.current++;
    selected.current = undefined;
    setChange(undefined);
  };
  const scroll = (at: number, near: -1 | 0 | 1) => {
    if (!frame) return;
    if (at !== anchor.current) manual();
    anchor.current = at;
    setRow(at);
    const p = frame.page;
    if (near < 0 && p.start > 0) void load(at, false, at - 160);
    if (near > 0 && p.end < summary.rows) void load(at, false, at - 48);
  };
  return (
    <div className="workspace">
      <div className="workbar">
        <div className="work-title">
          <ChevronsUpDown size={16} />
          <strong>{t("Differences")}</strong>
          <span className="count">{summary.changes.toLocaleString()}</span>
        </div>
        <div className="nav-controls">
          <span className="small muted">
            {change !== undefined
              ? t("{n} of {total}", { n: change + 1, total: summary.changes })
              : summary.changes
                ? ""
                : t("Files match with these options")}
          </span>
          <button
            disabled={!summary.changes}
            onClick={() => void jump(false)}
            title={t("Previous difference (Shift+F7 / Alt+Up)")}
          >
            <ChevronUp size={16} />
            {t("Previous")}
          </button>
          <button
            disabled={!summary.changes}
            onClick={() => void jump(true)}
            title={t("Next difference (F7 / Alt+Down)")}
          >
            {t("Next")}
            <ChevronDown size={16} />
          </button>
        </div>
      </div>
      <div className="editor-area">
        <div className="editor-host">
          {error ? (
            <div role="alert" className="center-message">
              {error}
              <button onClick={() => go(row)}>{t("Retry")}</button>
            </div>
          ) : frame ? (
            <Suspense fallback={<div className="center-message">{t("Opening editor…")}</div>}>
              <Editor
                frame={frame}
                summary={summary}
                theme={theme}
                inline={inline}
                onScroll={scroll}
                onCursor={onCursor}
              />
            </Suspense>
          ) : (
            <div className="center-message">{t("Reading lines…")}</div>
          )}
        </div>
        {summary.rows > 0 && (
          <div className="track">
            <div className="bins">
              {summary.overview.map((color, i) => (
                <i key={i} className={"bin b" + color} />
              ))}
            </div>
            <input
              id="globalRow"
              aria-label={t("Jump to comparison row")}
              type="range"
              min="0"
              max={Math.max(0, summary.rows - 1)}
              value={row}
              onChange={(e) => {
                manual();
                go(Number(e.target.value));
              }}
            />
          </div>
        )}
      </div>
      {frame && frame.page.maxLineBytes > 2048 && (
        <form
          className="byte-range"
          key={frame.page.byteOffset}
          onSubmit={(e) => {
            e.preventDefault();
            const value = Number(new FormData(e.currentTarget).get("byte"));
            const offset = Math.floor((value - 1) / 2048) * 2048;
            void load(anchor.current, true, frame.page.start, offset);
          }}
        >
          <label>
            {t("Long lines · start at byte")}{" "}
            <input
              type="number"
              name="byte"
              min={1}
              max={frame.page.maxLineBytes}
              defaultValue={frame.page.byteOffset + 1}
              required
            />
          </label>
          <span>{t("of {n}", { n: frame.page.maxLineBytes })}</span>
          <button className="outline">{t("Show range")}</button>
        </form>
      )}
      {summary.rows > 0 && (
        <div className="overview">
          <MapIcon size={15} />
          <label htmlFor="globalRow">{t("Comparison row")}</label>
          <span className="mono">
            {(row + 1).toLocaleString()} / {summary.rows.toLocaleString()}
          </span>
        </div>
      )}
    </div>
  );
}
