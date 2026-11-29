import { t } from "./i18n";
import { DiffEditor } from "@monaco-editor/react";
import { useLayoutEffect, useEffect, useRef, useState } from "react";
import type { DiffWindow, Side, Summary } from "./protocol";
import { language, monaco, themeName } from "./monaco";

export interface Frame {
  page: DiffWindow;
  anchor: number;
  navigate: boolean;
  sequence: number;
}
interface Props {
  frame: Frame;
  summary: Summary;
  inline: boolean;
  theme: string;
  onScroll: (row: number, near: -1 | 0 | 1) => void;
  onCursor: (side: Side, line: number, column: number) => void;
}
export default function Editor(props: Props) {
  const [editor, setEditor] = useState<monaco.editor.IStandaloneDiffEditor>();
  const current = useRef(props);
  current.current = props;
  const quiet = useRef(false);
  const { frame, summary } = props;
  const { page } = frame;
  const text = (side: Side) => page[side].map((line) => line.text).join("\n");

  useEffect(() => {
    if (!editor) return;
    const cleanups: monaco.IDisposable[] = [];
    let raf = 0;
    for (const side of ["left", "right"] as const) {
      const pane =
        side === "left"
          ? editor.getOriginalEditor()
          : editor.getModifiedEditor();
      cleanups.push(
        pane.onDidChangeCursorPosition((e) => {
          const line =
            current.current.frame.page[side][e.position.lineNumber - 1];
          if (line)
            current.current.onCursor(side, line.number, e.position.column);
        }),
      );
      cleanups.push(
        pane.onDidScrollChange((e) => {
          if (quiet.current || !e.scrollTopChanged) return;
          const direction = e.scrollTop > (lastTop[side] ?? 0) ? 1 : -1;
          lastTop[side] = e.scrollTop;
          cancelAnimationFrame(raf);
          raf = requestAnimationFrame(() => {
            if (quiet.current) return;
            const view = pane.getVisibleRanges()[0];
            if (!view) return;
            const p = current.current.frame.page;
            const rows = p[side];
            const top = rows[view.startLineNumber - 1]?.row;
            if (top === undefined) return;
            const bottom =
              rows[Math.min(view.endLineNumber, rows.length) - 1]?.row ?? top;
            current.current.onScroll(
              top,
              direction < 0 && top < p.start + 24
                ? -1
                : direction > 0 && bottom > p.end - 24
                  ? 1
                  : 0,
            );
          });
        }),
      );
    }
    const lastTop: Partial<Record<Side, number>> = {};
    return () => {
      cancelAnimationFrame(raf);
      cleanups.forEach((d) => d.dispose());
    };
  }, [editor]);

  useLayoutEffect(() => {
    if (!editor) return;
    quiet.current = true;
    const marks: monaco.editor.IEditorDecorationsCollection[] = [];
    let timer = 0;
    function position() {
      if (!editor) return;
      const side: Side =
        page.right.some((l) => l.row === frame.anchor) || !page.left.length
          ? "right"
          : "left";
      const pane =
        side === "left"
          ? editor.getOriginalEditor()
          : editor.getModifiedEditor();
      const i = page[side].findIndex((l) => l.row >= frame.anchor);
      const n = i < 0 ? Math.max(1, page[side].length) : i + 1;
      if (frame.navigate) pane.setPosition({ lineNumber: n, column: 1 });
      pane.setScrollTop(
        Math.max(0, pane.getTopForLineNumber(n) - (frame.navigate ? 44 : 0)),
        monaco.editor.ScrollType.Immediate,
      );
    }
    for (const side of ["left", "right"] as const) {
      const pane =
        side === "left"
          ? editor.getOriginalEditor()
          : editor.getModifiedEditor();
      pane.updateOptions({
        lineNumbers: (n) => page[side][n - 1]?.number.toString() ?? "",
        lineNumbersMinChars: Math.max(3, String(summary[side].lines).length),
      });
      marks.push(
        pane.createDecorationsCollection(
          page[side].flatMap((line, i) =>
            line.changed
              ? [
                  {
                    range: new monaco.Range(i + 1, 1, i + 1, 1),
                    options: {
                      isWholeLine: true,
                      linesDecorationsClassName: "change-gutter-" + side,
                      overviewRuler: {
                        color: side === "left" ? "#d87878" : "#64b889",
                        position: monaco.editor.OverviewRulerLane.Full,
                      },
                    },
                  },
                ]
              : [],
          ),
        ),
      );
    }
    const settle = () => {
      position();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        quiet.current = false;
      }, 80);
    };
    const raf = requestAnimationFrame(settle);
    const listener = editor.onDidUpdateDiff(() => {
      if (quiet.current) settle();
    });
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      listener.dispose();
      marks.forEach((m) => m.clear());
    };
  }, [editor, frame, summary, props.inline]);

  return (
    <DiffEditor
      original={text("left")}
      modified={text("right")}
      originalLanguage={language(summary.left)}
      modifiedLanguage={language(summary.right)}
      theme={themeName(props.theme)}
      onMount={setEditor}
      loading={<div className="center-message">{t("Opening editor…")}</div>}
      options={{
        readOnly: true,
        originalEditable: false,
        automaticLayout: true,
        renderSideBySide: !props.inline,
        useInlineViewWhenSpaceIsLimited: false,
        ignoreTrimWhitespace: false,
        renderOverviewRuler: true,
        renderMarginRevertIcon: false,
        renderGutterMenu: false,
        minimap: { enabled: true, renderCharacters: false, maxColumn: 48 },
        scrollBeyondLastLine: false,
        folding: false,
        stickyScroll: { enabled: false },
        fontSize: 13,
        lineHeight: 21,
        contextmenu: false,
        padding: { top: 10, bottom: 10 },
        diffAlgorithm: "advanced",
        wordWrap: "off",
      }}
    />
  );
}
