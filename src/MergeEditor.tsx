import { plural, t, tError } from "./i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ask, message, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowDownLeft,
  ArrowDownRight,
  ArrowUpLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  ChevronUp,
  CircleCheck,
  Save,
} from "lucide-react";
import { language, monaco, themeName } from "./monaco";
import { api, type DiffOptions, type Paths, type Side } from "./protocol";
import {
  chunkAt,
  computeChunks,
  lineEdit,
  mapLine,
  other,
  unifiedDiff,
  type Chunk,
  type DiffResult,
} from "./merge";
import DiffWorker from "./diff.worker?worker";
import { basename, native, sideName as names } from "./util";
import type { Prefs } from "./prefs";

/** Commands the window menus call on the visible editor. */
export interface MergeHandle {
  save: (side?: Side) => void;
  saveAll: () => void;
  run: (action: string) => void;
  next: () => void;
  prev: () => void;
  push: (to: Side) => void;
  /** Copies the current block into `to`, then moves to the next or previous block. */
  step?: (to: Side, forward: boolean) => void;
  /** Copies every block into `to`. */
  pushAll?: (to: Side) => void;
  exportPatch: () => void;
  /** Reloads both files from disk (asks first about unsaved edits). */
  reload?: () => void;
  /** Three-way merge only. */
  mergeAll?: () => number;
  nextConflict?: (forward: boolean) => void;
}

/** Below this many lines the diff runs inline; above it, in a worker. */
const SYNC_LINES = 20000;
/** How often open files are checked for changes made elsewhere. */
const WATCH_MS = 2000;
type Change = { kind: "changed" | "deleted"; stamp: string };

type Ed = monaco.editor.IStandaloneCodeEditor;
type Mode = "copy" | "delete" | "insert";
interface Doc {
  path: string;
  stamp: string;
  saved: number;
  dirty: boolean;
  missing: boolean;
  /** A disk stamp the user chose to keep their own version over. */
  ignored?: string;
  /** The file was deleted by another program after it was opened. */
  deleted?: boolean;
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
  /** Called when the files cannot be edited as text; `binary` suggests a preview instead. */
  onFallback: (binary: boolean) => void;
  handle: React.MutableRefObject<MergeHandle | undefined>;
  prefs: Prefs;
  /** Sides that are copies (e.g. a Git revision) and must not be edited or saved. */
  readOnly?: Partial<Record<Side, boolean>>;
  /** Names shown instead of the path, e.g. "HEAD · src/a.php". */
  labels?: Partial<Record<Side, string>>;
  /** Reports whether an open file was deleted by another program. */
  onDeleted?: (deleted: boolean) => void;
  /** Opens the differing file after (or before) this one; false when there is none. */
  onEnd?: (forward: boolean) => Promise<boolean>;
  /** The pair came from a folder comparison, so there may be another file to open. */
  hasNeighbours?: boolean;
}

const LINK = 64;
const BUTTON = 22;
const sides = ["left", "right"] as const;
const sideName = names;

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
  /** The blocks have been computed at least once, so a count of 0 means the files match. */
  const [diffed, setDiffed] = useState(false);
  /** The current block: the one the cursor is in, which the replace buttons act on. */
  const [selected, setSelected] = useState<number>();
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [bands, setBands] = useState<Band[]>([]);
  const [height, setHeight] = useState(0);
  const [mode, setMode] = useState<Mode>("copy");
  const [ready, setReady] = useState(false);
  const [changed, setChanged] = useState<Partial<Record<Side, Change>>>({});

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
        if (c.left[0] === c.left[1]) (l0 -= 1), (l1 -= 1);
        if (c.right[0] === c.right[1]) (r0 -= 1), (r1 -= 1);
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
      chunks.current.forEach((c, index) => {
        const [s, e] = c[side];
        const now = index === selectedRef.current ? " merge-current" : "";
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
              className: (below ? "merge-gap-after" : "merge-gap-before") + now,
              linesDecorationsClassName: now ? "merge-current-gutter" : undefined,
              overviewRuler: ruler,
            },
          });
          return;
        }
        list.push({
          range: new monaco.Range(s, 1, e - 1, 1),
          options: {
            isWholeLine: true,
            className: "merge-line merge-" + c.kind + now,
            linesDecorationsClassName: now ? "merge-current-gutter" : undefined,
            overviewRuler: ruler,
          },
        });
        for (const inner of c.inner) {
          const r = inner[side];
          if (r.startLineNumber === r.endLineNumber && r.startColumn === r.endColumn) continue;
          list.push({ range: r, options: { inlineClassName: "merge-inner-" + c.kind } });
        }
      });
      marks.current[side] ??= ed.createDecorationsCollection();
      marks.current[side]!.set(list);
    }
  }, []);

  /** Follows the cursor of the focused pane: the block it is in becomes the current one. */
  const syncSelection = () => {
    const side = focused.current;
    const line = editors.current[side]?.getPosition()?.lineNumber;
    const i = line === undefined ? -1 : chunkAt(chunks.current, side, line);
    setSelected(i >= 0 ? i : undefined);
  };
  /** Unsaved edits, read from the editor so it is right straight after an edit. */
  const isDirty = (side: Side) => {
    const model = editors.current[side]?.getModel();
    const doc = docsRef.current?.[side];
    return !!model && !!doc && model.getAlternativeVersionId() !== doc.saved;
  };
  const computedFor = useRef("");
  const worker = useRef<Worker>();
  const request = useRef({ id: 0, key: "", busy: false });
  const versionKey = () => {
    const { left, right } = editors.current;
    return left && right
      ? left.getModel()!.getVersionId() + ":" + right.getModel()!.getVersionId()
      : "";
  };
  /** Puts the cursor on a block and scrolls it into view: centred when navigating, at once on opening. */
  const reveal = (i: number, side: Side, navigating: boolean) => {
    const ed = editors.current[side];
    const chunk = chunks.current[i];
    if (!ed || !chunk) return;
    const line = Math.min(chunk[side][0], ed.getModel()!.getLineCount());
    ed.setPosition({ lineNumber: line, column: 1 });
    if (navigating) ed.revealLineInCenter(line, monaco.editor.ScrollType.Smooth);
    else ed.revealLineInCenterIfOutsideViewport(line, monaco.editor.ScrollType.Immediate);
    setSelected(i);
  };
  /** The first result after the files open scrolls to the first difference. */
  const opening = useRef(true);
  const apply = useCallback(
    (result: DiffResult, key: string) => {
      chunks.current = result.chunks;
      computedFor.current = key;
      setCount(result.chunks.length);
      setDiffed(true);
      setNote(
        result.regexError
          ? t("Invalid exclude regex: {error}", { error: result.regexError })
          : result.timedOut
            ? t("Difference search timed out; some blocks may be wider than necessary.")
            : "",
      );
      current.current.onStats({
        changes: result.chunks.length,
        additions: result.chunks.reduce((n, c) => n + c.right[1] - c.right[0], 0),
        deletions: result.chunks.reduce((n, c) => n + c.left[1] - c.left[0], 0),
      });
      if (opening.current) {
        opening.current = false;
        reveal(0, focused.current, false);
      } else syncSelection();
      decorate();
      draw();
    },
    [decorate, draw],
  );
  /** Recomputes the blocks; large files go to a worker so the editor never freezes. */
  const recompute = useCallback(
    (sync = false) => {
      const { left, right } = editors.current;
      if (!left || !right) return;
      const key = versionKey();
      const a = left.getModel()!.getLinesContent();
      const b = right.getModel()!.getLinesContent();
      if (sync || a.length + b.length < SYNC_LINES) {
        request.current.id++;
        apply(computeChunks(a, b, current.current.options), key);
        return;
      }
      // A newer request makes a running one useless: restart the worker.
      if (request.current.busy) {
        worker.current?.terminate();
        worker.current = undefined;
      }
      if (!worker.current) {
        const w = new DiffWorker();
        w.onmessage = (e: MessageEvent<{ id: number; result: DiffResult }>) => {
          if (e.data.id !== request.current.id) return;
          request.current.busy = false;
          apply(e.data.result, request.current.key);
        };
        worker.current = w;
      }
      request.current = { id: request.current.id + 1, key, busy: true };
      worker.current.postMessage({
        id: request.current.id,
        left: a,
        right: b,
        options: current.current.options,
      });
    },
    [apply],
  );
  /** Block actions must use blocks that match the current text. */
  const ensureFresh = () => {
    if (computedFor.current !== versionKey()) recompute(true);
  };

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
            !current.current.prefs.editor.syntax
              ? "plaintext"
              : language({
                  path: file.path,
                  shebang: file.text.startsWith("#!") ? file.text.slice(0, 256).split("\n")[0] : "",
                }),
          );
          model.setEOL(
            file.crlf ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF,
          );
          const ed = monaco.editor.create(hosts[side].current!, {
            model,
            theme: themeName(current.current.theme),
            automaticLayout: true,
            minimap: { enabled: current.current.prefs.editor.minimap, renderCharacters: false },
            scrollBeyondLastLine: false,
            stickyScroll: { enabled: false },
            wordWrap: "off",
            fontSize: current.current.prefs.editor.fontSize,
            lineHeight: Math.round(current.current.prefs.editor.fontSize * 1.6),
            readOnly: !!current.current.readOnly?.[side],
            folding: false,
            glyphMargin: false,
            lineDecorationsWidth: 4,
            overviewRulerBorder: false,
            overviewRulerLanes: 1,
            hideCursorInOverviewRuler: true,
            // Keep the panes quiet so the highlighted differences stand out.
            renderLineHighlight: "none",
            guides: { indentation: false, bracketPairs: false, highlightActiveIndentation: false },
            unicodeHighlight: {
              ambiguousCharacters: false,
              invisibleCharacters: false,
              nonBasicASCII: false,
            },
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
            renderWhitespace: current.current.prefs.editor.renderWhitespace ? "all" : "none",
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
            ed.onDidFocusEditorText(() => {
              focused.current = side;
              syncSelection();
            }),
            ed.onDidChangeCursorPosition((e) => {
              current.current.onCursor(side, e.position.lineNumber, e.position.column);
              if (side === focused.current) syncSelection();
            }),
            model.onDidChangeContent(() => {
              const dirty = model.getAlternativeVersionId() !== docsRef.current?.[side].saved;
              setDocs((prev) =>
                prev && prev[side].dirty !== dirty
                  ? { ...prev, [side]: { ...prev[side], dirty } }
                  : prev,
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
              // The anchor slides from the top edge to the bottom edge as the
              // pane scrolls, so both files start and end together.
              const height = ed.getLayoutInfo().height;
              const range = Math.max(1, ed.getScrollHeight() - height);
              const anchor = height * Math.min(1, Math.max(0, e.scrollTop / range));
              const line = (e.scrollTop + anchor) / lh + 1;
              const mapped = mapLine(chunks.current, side, line);
              syncing = side;
              target.setScrollPosition(
                { scrollTop: (mapped - 1) * lh - anchor, scrollLeft: e.scrollLeft },
                monaco.editor.ScrollType.Immediate,
              );
              cancelAnimationFrame(release);
              release = requestAnimationFrame(() => (syncing = null));
            }),
          );
          ed.addCommand(
            monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
            () => void saveRef.current(side),
          );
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
      worker.current?.terminate();
      worker.current = undefined;
      editors.current = {};
      marks.current = {};
      current.current.onStats(undefined);
      current.current.onDirty(false);
    };
  }, [recompute, draw]);

  useEffect(() => {
    if (ready) recompute();
  }, [props.options, ready, recompute]);
  useEffect(() => decorate(), [selected, decorate]);
  useEffect(() => {
    monaco.editor.setTheme(themeName(props.theme));
  }, [props.theme]);
  // Preferences apply to open editors right away.
  useEffect(() => {
    const p = props.prefs.editor;
    for (const side of sides) {
      const ed = editors.current[side];
      const doc = docsRef.current?.[side];
      if (!ed || !doc) continue;
      ed.updateOptions({
        fontSize: p.fontSize,
        lineHeight: Math.round(p.fontSize * 1.6),
        renderWhitespace: p.renderWhitespace ? "all" : "none",
        minimap: { enabled: p.minimap, renderCharacters: false },
      });
      monaco.editor.setModelLanguage(
        ed.getModel()!,
        p.syntax
          ? language({
              path: doc.path,
              shebang: ed.getModel()!.getLineContent(1).startsWith("#!")
                ? ed.getModel()!.getLineContent(1)
                : "",
            })
          : "plaintext",
      );
    }
    draw();
  }, [props.prefs.editor, ready]);
  useEffect(() => {
    props.onDirty(!!docs && (docs.left.dirty || docs.right.dirty));
    props.onDeleted?.(!!docs && (!!docs.left.deleted || !!docs.right.deleted));
  }, [docs]);
  useLayoutEffect(() => {
    if (!link.current) return;
    const observer = new ResizeObserver(draw);
    observer.observe(link.current);
    return () => observer.disconnect();
  }, [draw, ready]);

  // Holding Ctrl turns the block buttons into delete, Shift into insert.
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
    ed.executeEdits("seam-merge", [
      { range: monaco.Range.lift(edit.range), text: edit.text, forceMoveMarkers: true },
    ]);
    ed.pushUndoStop();
    // Apply immediately so the next click uses fresh blocks.
    recompute();
  };
  /** Acts on block `index` from `from` side using the given mode. */
  const act = (index: number, from: Side, how: Mode) => {
    ensureFresh();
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
    reveal(i, side, true);
    ed.focus();
  }, []);
  /**
   * Past the last (or first) block: offers to save, then opens the next differing file of the
   * folder comparison the pair came from.
   */
  const finish = async (forward: boolean) => {
    const edited = sides.filter((s) => isDirty(s) && !current.current.readOnly?.[s]);
    const more = !!current.current.hasNeighbours;
    const which = edited.map((s) => names[s]).join(t(" and "));
    const end = forward ? t("This was the last difference.") : t("This was the first difference.");
    if (edited.length) {
      const yes = t("Save");
      const no = more ? t("Don't save") : t("Not now");
      const choice = await message(
        end +
          " " +
          (more
            ? t("Save {sides} before opening the next file?", { sides: which })
            : t("Save {sides}?", { sides: which })),
        {
          title: t("Unsaved changes"),
          kind: "warning",
          buttons: { yes, no, cancel: t("Cancel") },
        },
      ).catch(() => "Cancel");
      if (choice === yes || choice === "Yes") {
        for (const side of edited) if (!(await save(side))) return;
      } else if (!more || (choice !== no && choice !== "No")) return;
    } else if (!more) {
      await message(end, { title: t("Differences"), kind: "info" }).catch(() => {});
      return;
    }
    if (!(await current.current.onEnd?.(forward)))
      await message(
        forward
          ? t("No more files with differences after this one in the folder comparison.")
          : t("No more files with differences before this one in the folder comparison."),
        { title: t("Differences"), kind: "info" },
      ).catch(() => {});
  };
  /**
   * Copies the current block (the one at the cursor) into `to` and makes the next or previous
   * block current. Past the end it hands over to `finish`. Does nothing without a current block.
   */
  const step = (to: Side, forward: boolean) => {
    const from = other(to);
    if (current.current.readOnly?.[to] || !editors.current[from]) return;
    ensureFresh();
    const side = focused.current;
    const cursor = editors.current[side]?.getPosition()?.lineNumber ?? 0;
    const i = chunkAt(chunks.current, side, cursor);
    if (i < 0) return;
    // The copied side does not change, so its line numbers stay valid.
    const line = chunks.current[i][from][0];
    act(i, from, "copy");
    ensureFresh();
    const list = chunks.current;
    let next = -1;
    if (forward) next = list.findIndex((c) => c[from][0] >= line);
    else
      for (let k = list.length - 1; k >= 0 && next < 0; k--)
        if (Math.max(list[k][from][1] - 1, list[k][from][0]) < line) next = k;
    focused.current = from;
    const ed = editors.current[from]!;
    ed.focus();
    if (next < 0) {
      ed.setPosition({ lineNumber: Math.max(1, line), column: 1 });
      void finish(forward);
      return;
    }
    reveal(next, from, true);
  };
  /** Copies every block into `to` as one undoable edit. */
  const pushAll = (to: Side) => {
    const from = other(to);
    const ed = editors.current[to];
    if (current.current.readOnly?.[to] || !ed || !editors.current[from]) return;
    ensureFresh();
    if (!chunks.current.length) return;
    const model = ed.getModel()!;
    const edits = chunks.current.map((c) => {
      const edit = lineEdit(model, c[to][0], c[to][1], lines(from, c[from]), model.getEOL());
      return { range: monaco.Range.lift(edit.range), text: edit.text, forceMoveMarkers: true };
    });
    ed.pushUndoStop();
    ed.executeEdits("seam-merge", edits);
    ed.pushUndoStop();
    recompute(true);
    ed.focus();
  };
  const push = useCallback((to: Side, how: Mode) => {
    const from = other(to);
    const side = focused.current;
    const line = editors.current[side]?.getPosition()?.lineNumber ?? 0;
    ensureFresh();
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

  /** Loads the disk version into a clean pane, keeping undo history and scroll position. */
  const reload = async (side: Side) => {
    const ed = editors.current[side];
    const doc = docsRef.current?.[side];
    if (!ed || !doc) return;
    try {
      const file = await api.readText(doc.path);
      const model = ed.getModel()!;
      const top = ed.getScrollTop();
      const position = ed.getPosition();
      if (model.getValue() !== file.text)
        model.pushEditOperations(
          [],
          [{ range: model.getFullModelRange(), text: file.text }],
          () => null,
        );
      model.setEOL(
        file.crlf ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF,
      );
      ed.setScrollTop(top);
      if (position) ed.setPosition(position);
      const saved = model.getAlternativeVersionId();
      setDocs(
        (prev) =>
          prev && {
            ...prev,
            [side]: {
              ...prev[side],
              stamp: file.stamp,
              saved,
              dirty: false,
              missing: file.missing,
              deleted: false,
              ignored: undefined,
            },
          },
      );
      setChanged((c) => ({ ...c, [side]: undefined }));
    } catch (e) {
      // Keep the open text; the file may be mid-write or no longer readable as text.
      setNote(
        t("Could not reload the {side} file: {error}", { side: sideName[side], error: tError(e) }),
      );
    }
  };
  const checking = useRef(false);
  /** One stat per file: a clean pane reloads, an edited one shows a notice. */
  const check = useCallback(async () => {
    const d = docsRef.current;
    if (!d || checking.current || !native) return;
    checking.current = true;
    try {
      const stamps = await api.fileStamps([d.left.path, d.right.path]);
      sides.forEach((side, i) => {
        const doc = docsRef.current?.[side];
        const now = stamps[i];
        if (!doc || now === doc.stamp || now === doc.ignored) return;
        if (now === "") {
          if (!doc.missing && !doc.deleted) {
            setDocs((prev) => prev && { ...prev, [side]: { ...prev[side], deleted: true } });
            setChanged((c) => ({ ...c, [side]: { kind: "deleted", stamp: now } }));
          }
        } else if (!doc.dirty && current.current.prefs.files.autoReload)
          void reloadRef.current(side);
        else setChanged((c) => ({ ...c, [side]: { kind: "changed", stamp: now } }));
      });
    } catch {
      /* A transient stat failure is retried on the next tick. */
    } finally {
      checking.current = false;
    }
  }, []);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (!ready || !props.prefs.files.watch) return;
    const timer = window.setInterval(() => {
      if (current.current.active && !document.hidden) void check();
    }, WATCH_MS);
    const focus = () => void check();
    window.addEventListener("focus", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [ready, check, props.prefs.files.watch]);
  const keepMine = (side: Side) => {
    const stamp = changed[side]?.stamp;
    setDocs((prev) => prev && { ...prev, [side]: { ...prev[side], ignored: stamp } });
    setChanged((c) => ({ ...c, [side]: undefined }));
  };

  /** Saves one side; true when the file on disk now holds the text. */
  const save = async (side: Side, force = false): Promise<boolean> => {
    const ed = editors.current[side];
    const doc = docsRef.current?.[side];
    if (!ed || !doc || current.current.readOnly?.[side]) return false;
    const model = ed.getModel()!;
    const version = model.getAlternativeVersionId();
    // Check the disk first, also when watching is off: a deleted file is
    // recreated only after the user agrees.
    if (!force && !doc.missing) {
      const [now] = await api.fileStamps([doc.path]).catch(() => [doc.stamp]);
      if (now === "") {
        setDocs((prev) => prev && { ...prev, [side]: { ...prev[side], deleted: true } });
        const ok = await ask(
          t(
            "{path}\n\nwas deleted by another program after you opened it. Saving creates it again with your version. Folders above it are created if needed.",
            { path: doc.path },
          ),
          {
            title: t("File deleted on disk"),
            kind: "warning",
            okLabel: t("Save anyway"),
            cancelLabel: t("Cancel"),
          },
        ).catch(() => false);
        if (!ok) return false;
        return save(side, true);
      }
    }
    try {
      const stamp = await api.saveText(doc.path, model.getValue(), force ? null : doc.stamp);
      setChanged((c) => ({ ...c, [side]: undefined }));
      setDocs(
        (prev) =>
          prev && {
            ...prev,
            [side]: {
              ...prev[side],
              ignored: undefined,
              deleted: false,
              stamp,
              saved: version,
              missing: false,
              dirty: model.getAlternativeVersionId() !== version,
            },
          },
      );
      current.current.onSaved();
      return true;
    } catch (e) {
      const text = String(e);
      if (text.startsWith("CONFLICT:")) {
        const overwrite = await ask(
          t("{path} changed on disk since it was opened.\nOverwrite it with your version?", {
            path: text.slice(9).replace(/ changed on disk since it was opened\.$/, ""),
          }),
          {
            title: t("File changed on disk"),
            kind: "warning",
            okLabel: t("Overwrite"),
            cancelLabel: t("Cancel"),
          },
        ).catch(() => false);
        return overwrite ? save(side, true) : false;
      }
      await message(tError(text), { title: t("Unable to save"), kind: "error" }).catch(() =>
        setError(text),
      );
      return false;
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  const exportPatch = async () => {
    const { left, right } = editors.current;
    if (!left || !right) return;
    ensureFresh();
    const text = unifiedDiff(
      left.getModel()!.getLinesContent(),
      right.getModel()!.getLinesContent(),
      chunks.current,
      props.paths.left,
      props.paths.right,
    );
    if (!text) {
      await message(t("The files have no differences with the current options."), {
        title: t("Export patch"),
      }).catch(() => {});
      return;
    }
    const target = await saveDialog({
      title: t("Export patch"),
      defaultPath: props.paths.right.replace(/[^/]*$/, "") + basename(props.paths.right) + ".diff",
      filters: [{ name: t("Patch"), extensions: ["diff", "patch"] }],
    }).catch(() => null);
    if (!target) return;
    try {
      await api.saveText(target, text, null);
    } catch (e) {
      await message(tError(e), { title: t("Unable to export patch"), kind: "error" }).catch(
        () => {},
      );
    }
  };
  const focusedEditor = () => editors.current[focused.current];
  props.handle.current = {
    save: (side) => void save(side ?? focused.current),
    saveAll: () => sides.forEach((s) => docsRef.current?.[s].dirty && void save(s)),
    run: (action) => {
      const ed = focusedEditor();
      if (!ed) return;
      ed.focus();
      if (action === "undo" || action === "redo") ed.trigger("menu", action, null);
      else void ed.getAction(action)?.run();
    },
    next: () => go(true),
    prev: () => go(false),
    push: (to) => push(to, "copy"),
    step,
    pushAll,
    exportPatch: () => void exportPatch(),
    reload: () =>
      void (async () => {
        const d = docsRef.current;
        if (!d) return;
        const edited = sides.filter((s) => d[s].dirty);
        if (
          edited.length &&
          !(await ask(
            t("Discard unsaved edits in {sides} and reload from disk?", {
              sides: edited.map((s) => names[s]).join(t(" and ")),
            }),
            {
              title: t("Reload from disk"),
              kind: "warning",
              okLabel: t("Discard and reload"),
              cancelLabel: t("Cancel"),
            },
          ).catch(() => false))
        )
          return;
        for (const side of sides) if (!d[side].missing || !d[side].dirty) await reload(side);
      })(),
  };

  if (error)
    return (
      <div className="center-message" role="alert">
        <span>{t("Editable comparison unavailable: {error}", { error: tError(error) })}</span>
        <button className="outline" onClick={() => props.onFallback(/binary/i.test(error))}>
          {/binary/i.test(error) ? t("Show preview") : t("Open read-only view")}
        </button>
      </div>
    );

  const title = (from: Side) =>
    mode === "delete"
      ? t("Delete this block from {side} (Ctrl)", { side: sideName[from] })
      : mode === "insert"
        ? t("Insert this block into {side} below its block (Shift)", {
            side: sideName[other(from)],
          })
        : t("Replace the {side} block with this one (Alt+{key})", {
            side: sideName[other(from)],
            key: from === "left" ? "→" : "←",
          });
  return (
    <div className="workspace merge">
      <div className="merge-heads toolbar">
        {sides.map((side) => {
          const to = other(side);
          const dirty = !!docs?.[side].dirty;
          const items = [
            <span className="merge-badges" key="badges">
              {props.labels?.[side] && (
                <span className="merge-badge label" title={props.labels[side]}>
                  {props.labels[side]}
                </span>
              )}
              {props.readOnly?.[side] && <span className="merge-badge">{t("read-only")}</span>}
              {docs?.[side].deleted && (
                <span
                  className="merge-badge deleted"
                  title={t("Deleted by another program. Saving creates the file again.")}
                >
                  {t("deleted on disk")}
                </span>
              )}
              {docs?.[side].missing && (
                <span
                  className="merge-new"
                  title={t("This file does not exist yet. Saving creates it.")}
                >
                  {t("new file")}
                </span>
              )}
            </span>,
            <button
              key="save"
              className={"square" + (dirty ? " dirty" : "")}
              disabled={!dirty || !!props.readOnly?.[side]}
              title={t("Save the {side} file (Ctrl+S)", { side: sideName[side] })}
              aria-label={t("Save the {side} file (Ctrl+S)", { side: sideName[side] })}
              onClick={() => void save(side)}
            >
              <Save size={15} />
            </button>,
            <button
              key="all"
              className="square"
              disabled={!count || !!props.readOnly?.[to]}
              title={t("Replace all differences in {side}", { side: sideName[to] })}
              aria-label={t("Replace all differences in {side}", { side: sideName[to] })}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pushAll(to)}
            >
              {side === "left" ? (
                <ChevronsRight size={15} className="toward-right" />
              ) : (
                <ChevronsLeft size={15} className="toward-left" />
              )}
            </button>,
            ...[false, true].map((forward) => {
              const Icon =
                side === "left"
                  ? forward
                    ? ArrowDownRight
                    : ArrowUpRight
                  : forward
                    ? ArrowDownLeft
                    : ArrowUpLeft;
              const label = forward
                ? t("Replace the {side} block, then go to the next difference", {
                    side: sideName[to],
                  })
                : t("Replace the {side} block, then go to the previous difference", {
                    side: sideName[to],
                  });
              return (
                <button
                  key={String(forward)}
                  className="square"
                  disabled={selected === undefined || !!props.readOnly?.[to]}
                  title={label}
                  aria-label={label}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => step(to, forward)}
                >
                  <Icon size={15} className={"toward-" + to} />
                </button>
              );
            }),
          ];
          // Mirrored, so the buttons that move to the next block sit next to the middle.
          return (
            <div className={"merge-group " + side} key={side}>
              {side === "left" ? items : items.reverse()}
            </div>
          );
        })}
        <div
          className="merge-nav"
          title={count ? plural(count, "{n} difference", "{n} differences") : t("No differences")}
        >
          <button
            className="square"
            disabled={!count}
            onClick={() => go(false)}
            title={t("Previous difference (Shift+F7 / Alt+Up)")}
          >
            <ChevronUp size={15} />
          </button>
          <button
            className="square"
            disabled={!count}
            onClick={() => go(true)}
            title={t("Next difference (F7 / Alt+Down)")}
          >
            <ChevronDown size={15} />
          </button>
        </div>
      </div>
      {note && <div className="merge-note-row">{note}</div>}
      {ready && diffed && count === 0 && (
        <div className="merge-same-row" role="status">
          <CircleCheck size={16} />
          <span>
            {(() => {
              const o = props.options;
              const filtered =
                o.whitespace !== "exact" ||
                o.ignoreCase ||
                o.ignoreCr ||
                o.ignoreBlankLines ||
                !!o.excludeRegex;
              const same = filtered
                ? t("Files match with these options")
                : t("The two files are identical.");
              const unsaved = sides.filter((s) => docs?.[s].dirty);
              return unsaved.length
                ? same +
                    " " +
                    t("Save {sides} to keep the changes.", {
                      sides: unsaved.map((s) => names[s]).join(t(" and ")),
                    })
                : same;
            })()}
          </span>
        </div>
      )}
      {sides.some((side) => changed[side]) && (
        <div className="merge-alerts">
          {sides.map((side) => {
            const c = changed[side];
            return (
              <div className="merge-alert" key={side}>
                {c && (
                  <>
                    <span>
                      {c.kind === "deleted"
                        ? t("The {side} file was deleted on disk. Saving recreates it.", {
                            side: sideName[side],
                          })
                        : t("The {side} file changed on disk and you have unsaved edits.", {
                            side: sideName[side],
                          })}
                    </span>
                    {c.kind === "changed" && (
                      <button className="outline" onClick={() => void reload(side)}>
                        {t("Reload from disk")}
                      </button>
                    )}
                    <button className="outline" onClick={() => keepMine(side)}>
                      {c.kind === "changed" ? t("Keep my version") : t("OK")}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="merge-body">
        <div className="merge-pane" ref={hosts.left} />
        <div className={"merge-link mode-" + mode} ref={link}>
          <svg width={LINK} height={height} aria-hidden="true">
            {bands.map((b) => (
              <path
                key={b.index}
                d={b.d}
                className={"band band-" + b.kind + (b.index === selected ? " active" : "")}
              />
            ))}
          </svg>
          {bands.map((b) =>
            sides.map((from) => {
              const empty = from === "left" ? b.leftEmpty : b.rightEmpty;
              if (empty && mode !== "copy") return null;
              return (
                <button
                  key={b.index + from}
                  className={
                    "block-action " +
                    from +
                    " " +
                    mode +
                    " to-" +
                    (from === "left" ? "right" : "left")
                  }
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
      {!ready && <div className="center-message merge-loading">{t("Reading files…")}</div>}
    </div>
  );
}

/** Bold, frameless arrows for the block actions. */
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
