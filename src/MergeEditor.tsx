import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronUp,
  ChevronsUpDown,
  Redo2,
  Save,
  Undo2,
} from "lucide-react";
import { language, monaco, themeName } from "./monaco";
import { api, type DiffOptions, type Paths, type Side } from "./protocol";
import { chunkAt, computeChunks, lineEdit, mapLine, other, type Chunk } from "./merge";

type Ed = monaco.editor.IStandaloneCodeEditor;
type Mode = "copy" | "delete" | "insert";
interface Doc {
  path: string;
  stamp: string;
  saved: number;
  dirty: boolean;
  missing: boolean;
}
interface Band {
  index: number;
  kind: Chunk["kind"];
  d: string;
  leftY: number;
  rightY: number;
  leftEmpty: boolean;
  rightEmpty: boolean;
}
export interface MergeStats {
  additions: number;
  deletions: number;
  changes: number;
}
interface Props {
  /** Only the visible tab reacts to window-level shortcuts. */
  active: boolean;
  paths: Paths;
  options: DiffOptions;
  theme: string;
  onCursor: (side: Side, line: number, column: number) => void;
  onStats: (stats: MergeStats | undefined) => void;
  onDirty: (dirty: boolean) => void;
  onSaved: () => void;
  onFallback: () => void;
}

const LINK = 64;
const BUTTON = 22;
const sides = ["left", "right"] as const;
const sideName = { left: "Original", right: "Modified" };

function top(ed: Ed, line: number) {
  const count = ed.getModel()!.getLineCount();
  const y =
    line <= count
      ? ed.getTopForLineNumber(line)
      : ed.getTopForLineNumber(count) + ed.getOption(monaco.editor.EditorOption.lineHeight);
  return y - ed.getScrollTop();
}

export default function MergeEditor(props: Props) {
  const current = useRef(props);
  current.current = props;
  const hosts = { left: useRef<HTMLDivElement>(null), right: useRef<HTMLDivElement>(null) };
  const link = useRef<HTMLDivElement>(null);
  const editors = useRef<Partial<Record<Side, Ed>>>({});
  const chunks = useRef<Chunk[]>([]);
  const focused = useRef<Side>("left");
  const [docs, setDocs] = useState<Record<Side, Doc>>();
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [count, setCount] = useState(0);
  const [selected, setSelected] = useState<number>();
  const [bands, setBands] = useState<Band[]>([]);
  const [height, setHeight] = useState(0);
  const [mode, setMode] = useState<Mode>("copy");
  const [ready, setReady] = useState(false);

  // Geometry of the connecting bands between the two panes.
  const frame = useRef(0);
  const draw = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const { left, right } = editors.current;
      const h = link.current?.clientHeight ?? 0;
      if (!left || !right || !h) return;
      setHeight(h);
      const next: Band[] = [];
      chunks.current.forEach((c, index) => {
        let l0 = top(left, c.left[0]);
        let l1 = top(left, c.left[1]);
        let r0 = top(right, c.right[0]);
        let r1 = top(right, c.right[1]);
        if (Math.max(l1, r1) < -2 || Math.min(l0, r0) > h + 2) return;
        if (l1 - l0 < 2) l1 = l0 + 2;
        if (r1 - r0 < 2) r1 = r0 + 2;
        if (c.left[0] === c.left[1]) l0 -= 1, l1 -= 1;
        if (c.right[0] === c.right[1]) r0 -= 1, r1 -= 1;
        const m = LINK / 2;
        next.push({
          index,
          kind: c.kind,
          d: `M0 ${l0} C${m} ${l0} ${m} ${r0} ${LINK} ${r0} L${LINK} ${r1} C${m} ${r1} ${m} ${l1} 0 ${l1} Z`,
          leftY: Math.min(Math.max(l0, 0), h - BUTTON),
          rightY: Math.min(Math.max(r0, 0), h - BUTTON),
          leftEmpty: c.left[0] === c.left[1],
          rightEmpty: c.right[0] === c.right[1],
        });
      });
      setBands(next);
    });
  }, []);

  // Line and character highlights inside each editor.
  const marks = useRef<Partial<Record<Side, monaco.editor.IEditorDecorationsCollection>>>({});
  const decorate = useCallback(() => {
    for (const side of sides) {
      const ed = editors.current[side];
      if (!ed) continue;
      const lines = ed.getModel()!.getLineCount();
      const list: monaco.editor.IModelDeltaDecoration[] = [];
      for (const c of chunks.current) {
        const [s, e] = c[side];
        const ruler = {
          color: c.kind === "change" ? "#5b8fd9" : "#62a85a",
          position: monaco.editor.OverviewRulerLane.Full,
        };
        if (s === e) {
          const below = s > lines;
          list.push({
            range: new monaco.Range(below ? lines : s, 1, below ? lines : s, 1),
            options: {
              isWholeLine: true,
              className: below ? "merge-gap-after" : "merge-gap-before",
              overviewRuler: ruler,
            },
          });
          continue;
        }
        list.push({
          range: new monaco.Range(s, 1, e - 1, 1),
          options: {
            isWholeLine: true,
            className: "merge-line merge-" + c.kind,
            overviewRuler: ruler,
          },
        });
        for (const inner of c.inner) {
          const r = inner[side];
          if (r.startLineNumber === r.endLineNumber && r.startColumn === r.endColumn) continue;
          list.push({ range: r, options: { inlineClassName: "merge-inner-" + c.kind } });
        }
      }
      marks.current[side] ??= ed.createDecorationsCollection();
      marks.current[side]!.set(list);
    }
  }, []);

  const recompute = useCallback(() => {
    const { left, right } = editors.current;
    if (!left || !right) return;
    const result = computeChunks(
      left.getModel()!.getLinesContent(),
      right.getModel()!.getLinesContent(),
      current.current.options,
    );
    chunks.current = result.chunks;
    setCount(result.chunks.length);
    setNote(
      result.regexError
        ? "Invalid exclude regex: " + result.regexError
        : result.timedOut
          ? "Difference search timed out; some blocks may be wider than necessary."
          : "",
    );
    current.current.onStats({
      changes: result.chunks.length,
      additions: result.chunks.reduce((n, c) => n + c.right[1] - c.right[0], 0),
      deletions: result.chunks.reduce((n, c) => n + c.left[1] - c.left[0], 0),
    });
    decorate();
    draw();
  }, [decorate, draw]);

  // Load both files and create the editors.
  useEffect(() => {
    let alive = true;
    const disposables: monaco.IDisposable[] = [];
    let timer = 0;
    let syncing: Side | null = null;
    let release = 0;
    Promise.all(sides.map((s) => api.readText(current.current.paths[s])))
      .then((files) => {
        if (!alive) return;
        const state = {} as Record<Side, Doc>;
        sides.forEach((side, i) => {
          const file = files[i];
          const model = monaco.editor.createModel(
            file.text,
            language({
              path: file.path,
              shebang: file.text.startsWith("#!") ? file.text.slice(0, 256).split("\n")[0] : "",
            }),
          );
          model.setEOL(file.crlf ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
          const ed = monaco.editor.create(hosts[side].current!, {
            model,
            theme: themeName(current.current.theme),
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            stickyScroll: { enabled: false },
            wordWrap: "off",
            fontSize: 13,
            lineHeight: 21,
            folding: false,
            glyphMargin: false,
            lineDecorationsWidth: 4,
            overviewRulerBorder: false,
            overviewRulerLanes: 1,
            hideCursorInOverviewRuler: true,
            // Keep the panes quiet so the highlighted differences stand out.
            renderLineHighlight: "none",
            guides: { indentation: false, bracketPairs: false, highlightActiveIndentation: false },
            unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false },
            matchBrackets: "never",
            occurrencesHighlight: "off",
            selectionHighlight: false,
            links: false,
            colorDecorators: false,
            codeLens: false,
            lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.Off },
            hover: { enabled: false },
            quickSuggestions: false,
            suggestOnTriggerCharacters: false,
            parameterHints: { enabled: false },
            wordBasedSuggestions: "off",
            renderWhitespace: "none",
            renderControlCharacters: false,
            scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
          });
          editors.current[side] = ed;
          state[side] = {
            path: file.path,
            stamp: file.stamp,
            saved: model.getAlternativeVersionId(),
            dirty: false,
            missing: file.missing,
          };
          disposables.push(
            model,
            ed,
            ed.onDidFocusEditorText(() => (focused.current = side)),
            ed.onDidChangeCursorPosition((e) =>
              current.current.onCursor(side, e.position.lineNumber, e.position.column),
            ),
            model.onDidChangeContent(() => {
              const dirty = model.getAlternativeVersionId() !== docsRef.current?.[side].saved;
              setDocs((prev) =>
                prev && prev[side].dirty !== dirty ? { ...prev, [side]: { ...prev[side], dirty } } : prev,
              );
              window.clearTimeout(timer);
              timer = window.setTimeout(recompute, 180);
              draw();
            }),
            ed.onDidLayoutChange(draw),
            ed.onDidScrollChange((e) => {
              draw();
              if (syncing === other(side) || (!e.scrollTopChanged && !e.scrollLeftChanged)) return;
              const target = editors.current[other(side)];
              if (!target) return;
              const lh = ed.getOption(monaco.editor.EditorOption.lineHeight);
              const middle = ed.getLayoutInfo().height / 2;
              const line = (e.scrollTop + middle) / lh + 1;
              const mapped = mapLine(chunks.current, side, line);
              syncing = side;
              target.setScrollPosition(
                { scrollTop: (mapped - 1) * lh - middle, scrollLeft: e.scrollLeft },
                monaco.editor.ScrollType.Immediate,
              );
              cancelAnimationFrame(release);
              release = requestAnimationFrame(() => (syncing = null));
            }),
          );
          ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveRef.current(side));
        });
        setDocs(state);
        setReady(true);
        recompute();
        editors.current.left?.focus();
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
  useEffect(() => {
    monaco.editor.setTheme(themeName(props.theme));
  }, [props.theme]);
  useEffect(() => {
    props.onDirty(!!docs && (docs.left.dirty || docs.right.dirty));
  }, [docs]);
  useLayoutEffect(() => {
    if (!link.current) return;
    const observer = new ResizeObserver(draw);
    observer.observe(link.current);
    return () => observer.disconnect();
  }, [draw, ready]);

  // Holding Ctrl turns the block buttons into delete, Shift into insert (as in Meld).
  useEffect(() => {
    // WebKitGTK reports the modifier as still held on its own keyup, so the
    // released key name decides instead of e.ctrlKey / e.shiftKey.
    const held = { ctrl: false, shift: false };
    const apply = () => setMode(held.ctrl ? "delete" : held.shift ? "insert" : "copy");
    const down = (e: KeyboardEvent) => {
      if (e.key === "Control") held.ctrl = true;
      else if (e.key === "Shift") held.shift = true;
      else (held.ctrl = e.ctrlKey), (held.shift = e.shiftKey);
      apply();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Control") held.ctrl = false;
      else if (e.key === "Shift") held.shift = false;
      apply();
    };
    const pointer = (e: MouseEvent) => {
      if (held.ctrl === e.ctrlKey && held.shift === e.shiftKey) return;
      held.ctrl = e.ctrlKey;
      held.shift = e.shiftKey;
      apply();
    };
    const reset = () => {
      held.ctrl = held.shift = false;
      apply();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("mousemove", pointer, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("mousemove", pointer, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);

  const lines = (side: Side, [s, e]: [number, number]) => {
    const model = editors.current[side]!.getModel()!;
    const out: string[] = [];
    for (let i = s; i < e; i++) out.push(model.getLineContent(i));
    return out;
  };
  const replace = (side: Side, range: [number, number], content: string[]) => {
    const ed = editors.current[side]!;
    const model = ed.getModel()!;
    const edit = lineEdit(model, range[0], range[1], content, model.getEOL());
    ed.pushUndoStop();
    ed.executeEdits("seam-merge", [{ range: monaco.Range.lift(edit.range), text: edit.text, forceMoveMarkers: true }]);
    ed.pushUndoStop();
    // Apply immediately so the next click uses fresh blocks.
    recompute();
  };
  /** Acts on block `index` from `from` side using the given mode. */
  const act = (index: number, from: Side, how: Mode) => {
    const c = chunks.current[index];
    if (!c) return;
    const to = other(from);
    if (how === "delete") {
      if (c[from][0] !== c[from][1]) replace(from, c[from], []);
    } else if (how === "insert") {
      if (c[from][0] !== c[from][1]) replace(to, [c[to][1], c[to][1]], lines(from, c[from]));
    } else replace(to, c[to], lines(from, c[from]));
    editors.current[to]?.focus();
  };

  const go = useCallback((forward: boolean) => {
    const list = chunks.current;
    if (!list.length) return;
    const side = focused.current;
    const ed = editors.current[side];
    if (!ed) return;
    const line = ed.getPosition()?.lineNumber ?? 1;
    let i = -1;
    if (forward) i = list.findIndex((c) => c[side][0] > line);
    else
      for (let k = list.length - 1; k >= 0 && i < 0; k--)
        if (Math.max(list[k][side][1] - 1, list[k][side][0]) < line) i = k;
    if (i < 0) i = forward ? 0 : list.length - 1;
    const target = list[i][side][0];
    const clamped = Math.min(target, ed.getModel()!.getLineCount());
    ed.setPosition({ lineNumber: clamped, column: 1 });
    ed.revealLineInCenter(clamped, monaco.editor.ScrollType.Smooth);
    ed.focus();
    setSelected(i);
  }, []);
  const push = useCallback((to: Side, how: Mode) => {
    const from = other(to);
    const side = focused.current;
    const line = editors.current[side]?.getPosition()?.lineNumber ?? 0;
    const i = chunkAt(chunks.current, side, line);
    if (i >= 0) act(i, from, how);
  }, []);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (!current.current.active) return;
      if (e.key === "F7" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp"))) {
        e.preventDefault();
        e.stopPropagation();
        go(e.key === "F7" ? !e.shiftKey : e.key === "ArrowDown");
      } else if (e.altKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        // Alt+Right pushes the block at the cursor to the right pane, Alt+Left to the left.
        e.preventDefault();
        e.stopPropagation();
        push(e.key === "ArrowRight" ? "right" : "left", "copy");
      }
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, [go, push]);

  const save = async (side: Side, force = false) => {
    const ed = editors.current[side];
    const doc = docsRef.current?.[side];
    if (!ed || !doc) return;
    const model = ed.getModel()!;
    const version = model.getAlternativeVersionId();
    try {
      const stamp = await api.saveText(doc.path, model.getValue(), force ? null : doc.stamp);
      setDocs((prev) =>
        prev && {
          ...prev,
          [side]: {
            ...prev[side],
            stamp,
            saved: version,
            missing: false,
            dirty: model.getAlternativeVersionId() !== version,
          },
        },
      );
      current.current.onSaved();
    } catch (e) {
      const text = String(e);
      if (text.startsWith("CONFLICT:")) {
        const overwrite = await ask(text.slice(9) + "\nOverwrite it with your version?", {
          title: "File changed on disk",
          kind: "warning",
          okLabel: "Overwrite",
          cancelLabel: "Cancel",
        }).catch(() => false);
        if (overwrite) await save(side, true);
      } else await message(text, { title: "Unable to save", kind: "error" }).catch(() => setError(text));
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  if (error)
    return (
      <div className="center-message" role="alert">
        <span>Editable comparison unavailable: {error}</span>
        <button className="outline" onClick={props.onFallback}>
          Open read-only view
        </button>
      </div>
    );

  const title = (from: Side) =>
    mode === "delete"
      ? "Delete this block from " + sideName[from] + " (Ctrl)"
      : mode === "insert"
        ? "Insert this block into " + sideName[other(from)] + " below its block (Shift)"
        : "Replace the " + sideName[other(from)] + " block with this one (Alt+" + (from === "left" ? "Right" : "Left") + ")";
  return (
    <div className="workspace merge">
      <div className="workbar">
        <div className="work-title">
          <ChevronsUpDown size={16} />
          <strong>Differences</strong>
          <span className="count">{count.toLocaleString()}</span>
          {note && <span className="small muted merge-note">{note}</span>}
        </div>
        <div className="nav-controls">
          <span className="small muted merge-hint">Ctrl: delete · Shift: insert</span>
          <button title="Undo (Ctrl+Z)" className="square" onClick={() => editors.current[focused.current]?.trigger("seam", "undo", null)}>
            <Undo2 size={16} />
          </button>
          <button title="Redo (Ctrl+Shift+Z)" className="square" onClick={() => editors.current[focused.current]?.trigger("seam", "redo", null)}>
            <Redo2 size={16} />
          </button>
          <span className="small muted">
            {selected !== undefined && count ? Math.min(selected + 1, count) + " of " + count : count ? "" : "No differences"}
          </span>
          <button disabled={!count} onClick={() => go(false)} title="Previous difference (Shift+F7 / Alt+Up)">
            <ChevronUp size={16} />
            Previous
          </button>
          <button disabled={!count} onClick={() => go(true)} title="Next difference (F7 / Alt+Down)">
            Next
            <ChevronDown size={16} />
          </button>
        </div>
      </div>
      <div className="merge-heads">
        {sides.map((side) => (
          <div className="merge-head" key={side}>
            <span className={"merge-path" + (docs?.[side].dirty ? " dirty" : "")} title={props.paths[side]}>
              <bdi>
                {docs?.[side].dirty ? "● " : ""}
                {props.paths[side]}
              </bdi>
            </span>
            {docs?.[side].missing && (
              <span className="merge-new" title="This file does not exist yet. Saving creates it.">
                new file
              </span>
            )}
            <button
              className="square"
              disabled={!docs?.[side].dirty}
              title={"Save " + sideName[side].toLowerCase() + " file (Ctrl+S)"}
              onClick={() => void save(side)}
            >
              <Save size={15} />
            </button>
          </div>
        ))}
      </div>
      <div className="merge-body">
        <div className="merge-pane" ref={hosts.left} />
        <div className={"merge-link mode-" + mode} ref={link}>
          <svg width={LINK} height={height} aria-hidden="true">
            {bands.map((b) => (
              <path key={b.index} d={b.d} className={"band band-" + b.kind + (b.index === selected ? " active" : "")} />
            ))}
          </svg>
          {bands.map((b) =>
            sides.map((from) => {
              const empty = from === "left" ? b.leftEmpty : b.rightEmpty;
              if (empty && mode !== "copy") return null;
              return (
                <button
                  key={b.index + from}
                  className={"block-action " + from + " " + mode}
                  style={{ top: from === "left" ? b.leftY : b.rightY }}
                  title={title(from)}
                  aria-label={title(from)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    setSelected(b.index);
                    act(b.index, from, e.ctrlKey ? "delete" : e.shiftKey ? "insert" : mode);
                  }}
                >
                  <BlockIcon mode={mode} from={from} />
                </button>
              );
            }),
          )}
        </div>
        <div className="merge-pane" ref={hosts.right} />
      </div>
      {!ready && <div className="center-message merge-loading">Reading files…</div>}
    </div>
  );
}

/** Bold, frameless arrows in the style of Meld's chunk actions. */
function BlockIcon({ mode, from }: { mode: Mode; from: Side }) {
  const flip = from === "right" ? "scale(-1 1) translate(-24 0)" : undefined;
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
      {mode === "delete" ? (
        <path d="M5 5 19 19M19 5 5 19" className="icon-x" />
      ) : mode === "insert" ? (
        <path transform={flip} d="M3 3h4v9h7V8l7 6-7 6v-4H3z" className="icon-arrow" />
      ) : (
        <path transform={flip} d="M2 9h11V4l9 8-9 8v-5H2z" className="icon-arrow" />
      )}
    </svg>
  );
}
