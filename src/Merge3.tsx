import { plural, t, tError } from "./i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { message } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronUp, Save } from "lucide-react";
import { language, monaco, themeName } from "./monaco";
import { api, type DiffOptions } from "./protocol";
import { computeChunks, lineEdit, mapLine, type Chunk } from "./merge";
import type { MergeHandle, MergeStats } from "./MergeEditor";
import type { Prefs } from "./prefs";

type Ed = monaco.editor.IStandaloneCodeEditor;
type Pane = "left" | "middle" | "right";
type Mode = "copy" | "delete" | "insert";
const panes = ["left", "middle", "right"] as const;
const LINK = 56;
const BUTTON = 22;

export interface Merge3Paths {
  left: string;
  base: string;
  right: string;
  /** Where the result is saved; the base file when absent. */
  output?: string;
}
/**
 * A block between the merge result and one input. `left` holds the line range
 * in the middle pane, `right` the range in the input (as computeChunks returns
 * them for middle → input).
 */
interface Block extends Chunk {
  conflict: boolean;
}
interface Band {
  key: string;
  d: string;
  kind: string;
  y: number;
  index: number;
  empty: boolean;
}

function top(ed: Ed, line: number) {
  const count = ed.getModel()!.getLineCount();
  const y =
    line <= count
      ? ed.getTopForLineNumber(line)
      : ed.getTopForLineNumber(count) + ed.getOption(monaco.editor.EditorOption.lineHeight);
  return y - ed.getScrollTop();
}
const overlaps = (a: [number, number], b: [number, number]) =>
  a[0] === b[0] || (a[0] < b[1] && b[0] < a[1]);

/** Marks blocks where both inputs changed the same part of the result differently. */
function markConflicts(
  left: Chunk[],
  right: Chunk[],
  text: (pane: "left" | "right", range: [number, number]) => string,
): [Block[], Block[]] {
  const l: Block[] = left.map((c) => ({ ...c, conflict: false }));
  const r: Block[] = right.map((c) => ({ ...c, conflict: false }));
  for (const a of l)
    for (const b of r)
      if (overlaps(a.left, b.left)) {
        const same =
          a.left[0] === b.left[0] &&
          a.left[1] === b.left[1] &&
          text("left", a.right) === text("right", b.right);
        if (!same) a.conflict = b.conflict = true;
      }
  return [l, r];
}

/** Three-way merge: Local | result | Remote. Only the result is editable. */
export default function Merge3(props: {
  paths: Merge3Paths;
  active: boolean;
  theme: string;
  options: DiffOptions;
  prefs: Prefs;
  /** Merge the non-conflicting changes right after loading (merge tool mode). */
  autoMerge: boolean;
  onDirty: (dirty: boolean) => void;
  onStats: (stats: MergeStats | undefined) => void;
  /** Cursor moves, with the pane's display name (Local, Result or Remote). */
  onCursor: (pane: string, line: number, column: number) => void;
  handle: React.MutableRefObject<MergeHandle | undefined>;
}) {
  const current = useRef(props);
  current.current = props;
  const hosts = {
    left: useRef<HTMLDivElement>(null),
    middle: useRef<HTMLDivElement>(null),
    right: useRef<HTMLDivElement>(null),
  };
  const links = { left: useRef<HTMLDivElement>(null), right: useRef<HTMLDivElement>(null) };
  const editors = useRef<Partial<Record<Pane, Ed>>>({});
  const blocks = useRef<{ left: Block[]; right: Block[] }>({ left: [], right: [] });
  const [bands, setBands] = useState<{ left: Band[]; right: Band[] }>({ left: [], right: [] });
  const [height, setHeight] = useState(0);
  const [counts, setCounts] = useState({ changes: 0, conflicts: 0 });
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<Mode>("copy");
  const saved = useRef(0);
  const target = props.paths.output || props.paths.base;

  const frame = useRef(0);
  const draw = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const { left, middle, right } = editors.current;
      const h = links.left.current?.clientHeight ?? 0;
      if (!left || !middle || !right || !h) return;
      setHeight(h);
      const make = (side: "left" | "right"): Band[] => {
        const input = side === "left" ? left : right;
        const out: Band[] = [];
        blocks.current[side].forEach((c, index) => {
          // x = 0 is the left-hand pane of the strip.
          const [a, b] = side === "left" ? [input, middle] : [middle, input];
          const [ra, rb] = side === "left" ? [c.right, c.left] : [c.left, c.right];
          let a0 = top(a, ra[0]);
          let a1 = top(a, ra[1]);
          let b0 = top(b, rb[0]);
          let b1 = top(b, rb[1]);
          if (Math.max(a1, b1) < -2 || Math.min(a0, b0) > h + 2) return;
          if (a1 - a0 < 2) (a0 -= 1), (a1 = a0 + 2);
          if (b1 - b0 < 2) (b0 -= 1), (b1 = b0 + 2);
          const m = LINK / 2;
          const inputY = side === "left" ? a0 : b0;
          out.push({
            key: side + index,
            index,
            kind: c.conflict ? "conflict" : c.kind,
            d: `M0 ${a0} C${m} ${a0} ${m} ${b0} ${LINK} ${b0} L${LINK} ${b1} C${m} ${b1} ${m} ${a1} 0 ${a1} Z`,
            y: Math.min(Math.max(inputY, 0), h - BUTTON),
            empty: c.right[0] === c.right[1],
          });
        });
        return out;
      };
      setBands({ left: make("left"), right: make("right") });
    });
  }, []);

  const marks = useRef<Partial<Record<Pane, monaco.editor.IEditorDecorationsCollection>>>({});
  const decorate = useCallback(() => {
    const list: Record<Pane, monaco.editor.IModelDeltaDecoration[]> = {
      left: [],
      middle: [],
      right: [],
    };
    const add = (pane: Pane, [s, e]: [number, number], kind: string) => {
      const ed = editors.current[pane];
      if (!ed) return;
      const lines = ed.getModel()!.getLineCount();
      const color = kind === "conflict" ? "#d65c5c" : kind === "change" ? "#5b8fd9" : "#62a85a";
      const ruler = { color, position: monaco.editor.OverviewRulerLane.Full };
      if (s === e) {
        const below = s > lines;
        list[pane].push({
          range: new monaco.Range(below ? lines : s, 1, below ? lines : s, 1),
          options: {
            isWholeLine: true,
            className: below ? "merge-gap-after" : "merge-gap-before",
            overviewRuler: ruler,
          },
        });
      } else
        list[pane].push({
          range: new monaco.Range(s, 1, e - 1, 1),
          options: {
            isWholeLine: true,
            className: "merge-line merge-" + kind,
            overviewRuler: ruler,
          },
        });
    };
    for (const side of ["left", "right"] as const)
      for (const c of blocks.current[side]) {
        const kind = c.conflict ? "conflict" : c.kind;
        add(side, c.right, kind);
        add("middle", c.left, kind);
      }
    for (const pane of panes) {
      const ed = editors.current[pane];
      if (!ed) continue;
      marks.current[pane] ??= ed.createDecorationsCollection();
      marks.current[pane]!.set(list[pane]);
    }
  }, []);

  const lines = (pane: Pane, [s, e]: [number, number]) => {
    const model = editors.current[pane]!.getModel()!;
    const out: string[] = [];
    for (let i = s; i < e; i++) out.push(model.getLineContent(i));
    return out;
  };
  const recompute = useCallback(() => {
    const { left, middle, right } = editors.current;
    if (!left || !middle || !right) return;
    const m = middle.getModel()!.getLinesContent();
    const opts = current.current.options;
    const [l, r] = markConflicts(
      computeChunks(m, left.getModel()!.getLinesContent(), opts).chunks,
      computeChunks(m, right.getModel()!.getLinesContent(), opts).chunks,
      (pane, range) => lines(pane, range).join("\n"),
    );
    blocks.current = { left: l, right: r };
    const conflicts = new Set([...l, ...r].filter((c) => c.conflict).map((c) => c.left.join(":")))
      .size;
    setCounts({ changes: l.length + r.length, conflicts });
    current.current.onStats({
      changes: l.length + r.length,
      additions: [...l, ...r].reduce((n, c) => n + c.right[1] - c.right[0], 0),
      deletions: [...l, ...r].reduce((n, c) => n + c.left[1] - c.left[0], 0),
    });
    decorate();
    draw();
  }, [decorate, draw]);

  /** Replaces lines [s, e) of the result, as one undo step. */
  const replace = (range: [number, number], content: string[]) => {
    const ed = editors.current.middle!;
    const model = ed.getModel()!;
    const edit = lineEdit(model, range[0], range[1], content, model.getEOL());
    ed.pushUndoStop();
    ed.executeEdits("seam-merge3", [
      { range: monaco.Range.lift(edit.range), text: edit.text, forceMoveMarkers: true },
    ]);
    ed.pushUndoStop();
    recompute();
  };
  const act = (side: "left" | "right", index: number, how: Mode) => {
    recompute();
    const c = blocks.current[side][index];
    if (!c) return;
    if (how === "delete") replace(c.left, []);
    else if (how === "insert") replace([c.left[1], c.left[1]], lines(side, c.right));
    else replace(c.left, lines(side, c.right));
  };
  /** Applies every block that does not conflict, bottom first so ranges stay valid. */
  const mergeAll = () => {
    recompute();
    const seen = new Set<string>();
    const todo = (["left", "right"] as const)
      .flatMap((side) => blocks.current[side].filter((c) => !c.conflict).map((c) => ({ side, c })))
      .filter(({ c }) => {
        const key = c.left.join(":");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => b.c.left[0] - a.c.left[0] || b.c.left[1] - a.c.left[1]);
    if (!todo.length) return 0;
    const ed = editors.current.middle!;
    const model = ed.getModel()!;
    const edits = todo.map(({ side, c }) => {
      const e = lineEdit(model, c.left[0], c.left[1], lines(side, c.right), model.getEOL());
      return { range: monaco.Range.lift(e.range), text: e.text, forceMoveMarkers: true };
    });
    ed.pushUndoStop();
    ed.executeEdits("seam-merge3", edits);
    ed.pushUndoStop();
    recompute();
    return todo.length;
  };
  const go = (forward: boolean, conflictsOnly = false) => {
    const ed = editors.current.middle;
    if (!ed) return;
    const starts = [
      ...new Set(
        [...blocks.current.left, ...blocks.current.right]
          .filter((c) => !conflictsOnly || c.conflict)
          .map((c) => c.left[0]),
      ),
    ].sort((a, b) => a - b);
    if (!starts.length) return;
    const line = ed.getPosition()?.lineNumber ?? 1;
    const next = forward
      ? (starts.find((s) => s > line) ?? starts[0])
      : ([...starts].reverse().find((s) => s < line) ?? starts[starts.length - 1]);
    const n = Math.min(next, ed.getModel()!.getLineCount());
    ed.setPosition({ lineNumber: n, column: 1 });
    ed.revealLineInCenter(n, monaco.editor.ScrollType.Smooth);
    ed.focus();
  };
  /** On opening: the first conflict, or the first change when nothing conflicts. */
  const revealFirst = () => {
    const ed = editors.current.middle;
    const all = [...blocks.current.left, ...blocks.current.right];
    const conflicts = all.filter((c) => c.conflict);
    const pick = conflicts.length ? conflicts : all;
    if (!ed || !pick.length) return;
    const first = Math.min(...pick.map((c) => c.left[0]));
    const n = Math.max(1, Math.min(first, ed.getModel()!.getLineCount()));
    ed.setPosition({ lineNumber: n, column: 1 });
    ed.revealLineInCenterIfOutsideViewport(n, monaco.editor.ScrollType.Immediate);
  };
  const save = async () => {
    const ed = editors.current.middle;
    if (!ed) return;
    const model = ed.getModel()!;
    const version = model.getAlternativeVersionId();
    try {
      await api.saveText(target, model.getValue(), null);
      saved.current = version;
      setDirty(model.getAlternativeVersionId() !== version);
    } catch (e) {
      await message(tError(e), { title: t("Unable to save"), kind: "error" }).catch(() => {});
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    let alive = true;
    const disposables: monaco.IDisposable[] = [];
    let timer = 0;
    let release = 0;
    let syncing: Pane | null = null;
    const { left, base, right } = current.current.paths;
    Promise.all([left, base, right].map((p) => api.readText(p)))
      .then((files) => {
        if (!alive) return;
        const lang = language({ path: target, shebang: "" });
        const p = current.current.prefs.editor;
        panes.forEach((pane, i) => {
          const file = files[i];
          const model = monaco.editor.createModel(file.text, p.syntax ? lang : "plaintext");
          model.setEOL(
            file.crlf ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF,
          );
          const ed = monaco.editor.create(hosts[pane].current!, {
            model,
            readOnly: pane !== "middle",
            theme: themeName(current.current.theme),
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            stickyScroll: { enabled: false },
            wordWrap: "off",
            fontSize: p.fontSize,
            lineHeight: Math.round(p.fontSize * 1.6),
            folding: false,
            glyphMargin: false,
            lineDecorationsWidth: 4,
            renderLineHighlight: "none",
            renderWhitespace: p.renderWhitespace ? "all" : "none",
            guides: { indentation: false },
            unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
            occurrencesHighlight: "off",
            links: false,
            hover: { enabled: false },
            quickSuggestions: false,
            overviewRulerLanes: 1,
            scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
          });
          editors.current[pane] = ed;
          if (pane === "middle") saved.current = model.getAlternativeVersionId();
          disposables.push(
            model,
            ed,
            ed.onDidChangeCursorPosition((e) =>
              current.current.onCursor(
                t(pane === "middle" ? "Result" : pane === "left" ? "Local" : "Remote"),
                e.position.lineNumber,
                e.position.column,
              ),
            ),
            model.onDidChangeContent(() => {
              if (pane === "middle") setDirty(model.getAlternativeVersionId() !== saved.current);
              window.clearTimeout(timer);
              timer = window.setTimeout(recompute, 150);
              draw();
            }),
            ed.onDidLayoutChange(draw),
            ed.onDidScrollChange((e) => {
              draw();
              if ((syncing && syncing !== pane) || !(e.scrollTopChanged || e.scrollLeftChanged))
                return;
              syncing = pane;
              // The anchor slides from top to bottom with the scroll position.
              const lh = ed.getOption(monaco.editor.EditorOption.lineHeight);
              const h = ed.getLayoutInfo().height;
              const anchor =
                h * Math.min(1, Math.max(0, e.scrollTop / Math.max(1, ed.getScrollHeight() - h)));
              const line = (e.scrollTop + anchor) / lh + 1;
              const mid =
                pane === "middle"
                  ? line
                  : mapLine(blocks.current[pane as "left" | "right"], "right", line);
              for (const other of panes) {
                if (other === pane) continue;
                const tgt = editors.current[other];
                if (!tgt) continue;
                const l =
                  other === "middle"
                    ? mid
                    : mapLine(blocks.current[other as "left" | "right"], "left", mid);
                tgt.setScrollPosition(
                  { scrollTop: (l - 1) * lh - anchor, scrollLeft: e.scrollLeft },
                  monaco.editor.ScrollType.Immediate,
                );
              }
              cancelAnimationFrame(release);
              release = requestAnimationFrame(() => (syncing = null));
            }),
          );
          ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveRef.current());
        });
        setReady(true);
        recompute();
        if (current.current.autoMerge) mergeAll();
        revealFirst();
        editors.current.middle?.focus();
      })
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
      window.clearTimeout(timer);
      cancelAnimationFrame(release);
      cancelAnimationFrame(frame.current);
      disposables.reverse().forEach((d) => d.dispose());
      editors.current = {};
      marks.current = {};
      current.current.onStats(undefined);
      current.current.onDirty(false);
    };
  }, [recompute, draw]);

  useEffect(() => {
    if (ready) recompute();
  }, [props.options, ready, recompute]);
  useEffect(() => monaco.editor.setTheme(themeName(props.theme)), [props.theme]);
  useEffect(() => props.onDirty(dirty), [dirty]);
  useLayoutEffect(() => {
    const el = links.left.current;
    if (!el) return;
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    return () => observer.disconnect();
  }, [draw, ready]);
  useEffect(() => {
    const held = { ctrl: false, shift: false };
    const apply = () => setMode(held.ctrl ? "delete" : held.shift ? "insert" : "copy");
    const down = (e: KeyboardEvent) => {
      if (e.key === "Control") held.ctrl = true;
      else if (e.key === "Shift") held.shift = true;
      apply();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Control") held.ctrl = false;
      else if (e.key === "Shift") held.shift = false;
      apply();
    };
    const reset = () => ((held.ctrl = held.shift = false), apply());
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", reset);
    };
  }, []);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (!current.current.active) return;
      if (e.key === "F7" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp"))) {
        e.preventDefault();
        e.stopPropagation();
        go(e.key === "F7" ? !e.shiftKey : e.key === "ArrowDown");
      }
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, []);

  /** "Copy block to right" takes Local at the cursor, "to left" takes Remote. */
  const take = (side: "left" | "right") => {
    const line = editors.current.middle?.getPosition()?.lineNumber ?? 0;
    const i = blocks.current[side].findIndex((c) =>
      c.left[0] === c.left[1]
        ? line === c.left[0] || line === c.left[0] - 1
        : line >= c.left[0] && line < c.left[1],
    );
    if (i >= 0) act(side, i, "copy");
  };
  props.handle.current = {
    save: () => void save(),
    saveAll: () => void save(),
    run: (action) => {
      const ed = editors.current.middle;
      if (!ed) return;
      ed.focus();
      if (action === "undo" || action === "redo") ed.trigger("menu", action, null);
      else void ed.getAction(action)?.run();
    },
    next: () => go(true),
    prev: () => go(false),
    push: (to) => take(to === "right" ? "left" : "right"),
    exportPatch: () => {},
    mergeAll: () => mergeAll(),
    nextConflict: (forward) => go(forward, true),
  };

  if (error)
    return (
      <div className="center-message" role="alert">
        {t("Three-way merge unavailable: {error}", { error: tError(error) })}
      </div>
    );
  const name = (p: string) => p;
  return (
    <div className="workspace merge merge3">
      <div className="merge3-heads">
        <div className="merge-head">
          <span className="merge-path" title={props.paths.left}>
            <bdi>
              {t("Local")} · {name(props.paths.left)}
            </bdi>
          </span>
        </div>
        <span />
        <div className="merge-head">
          <span
            className={"merge-path" + (dirty ? " dirty" : "")}
            title={t("Saves to {path}", { path: target })}
          >
            <bdi>
              {dirty ? "● " : ""}
              {t("Result")} · {name(target)}
            </bdi>
          </span>
          <span className={"merge-conflicts" + (counts.conflicts ? " open" : "")}>
            {counts.conflicts
              ? plural(counts.conflicts, "{n} conflict", "{n} conflicts")
              : t("no conflicts")}
          </span>
          <button className="square" title={t("Previous change")} onClick={() => go(false)}>
            <ChevronUp size={15} />
          </button>
          <button className="square" title={t("Next change")} onClick={() => go(true)}>
            <ChevronDown size={15} />
          </button>
          <button
            className="square"
            disabled={!dirty}
            title={t("Save result (Ctrl+S)")}
            onClick={() => void save()}
          >
            <Save size={15} />
          </button>
        </div>
        <span />
        <div className="merge-head">
          <span className="merge-path" title={props.paths.right}>
            <bdi>
              {t("Remote")} · {name(props.paths.right)}
            </bdi>
          </span>
        </div>
      </div>
      <div className="merge3-body">
        <div className="merge-pane" ref={hosts.left} />
        {(["left", "right"] as const).map((side) => (
          <div
            key={side}
            className={"merge-link mode-" + mode}
            ref={links[side]}
            style={{ order: side === "left" ? 2 : 4 }}
          >
            <svg width={LINK} height={height} aria-hidden="true">
              {bands[side].map((b) => (
                <path key={b.key} d={b.d} className={"band band-" + b.kind} />
              ))}
            </svg>
            {bands[side].map((b) =>
              b.empty && mode !== "delete" ? null : (
                <button
                  key={b.key}
                  className={"block-action " + side + " " + mode}
                  style={{ top: b.y }}
                  title={
                    mode === "delete"
                      ? t("Remove this block from the result (Ctrl)")
                      : mode === "insert"
                        ? t("Add this block below the result's block (Shift)")
                        : t("Use this block in the result")
                  }
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) =>
                    act(side, b.index, e.ctrlKey ? "delete" : e.shiftKey ? "insert" : mode)
                  }
                >
                  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
                    {mode === "delete" ? (
                      <path d="M5 5 19 19M19 5 5 19" className="icon-x" />
                    ) : (
                      <path
                        transform={side === "right" ? "scale(-1 1) translate(-24 0)" : undefined}
                        d={
                          mode === "insert"
                            ? "M3 3h4v9h7V8l7 6-7 6v-4H3z"
                            : "M2 9h11V4l9 8-9 8v-5H2z"
                        }
                        className="icon-arrow"
                      />
                    )}
                  </svg>
                </button>
              ),
            )}
          </div>
        ))}
        <div className="merge-pane" ref={hosts.middle} style={{ order: 3 }} />
        <div className="merge-pane" ref={hosts.right} style={{ order: 5 }} />
      </div>
      {!ready && <div className="center-message merge-loading">{t("Reading files…")}</div>}
    </div>
  );
}
