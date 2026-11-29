import { linesDiffComputers } from "monaco-editor/esm/vs/editor/common/diff/linesDiffComputers.js";
import type { DiffOptions, Side } from "./protocol";

/** A text range in Monaco coordinates (1-based, end column exclusive). */
export interface TextRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}
export type ChunkKind = "insert" | "delete" | "change";
/**
 * One difference block. Line ranges are 1-based with an exclusive end, so an
 * empty range (start === end) marks the insertion point on that side.
 */
export interface Chunk {
  left: [number, number];
  right: [number, number];
  kind: ChunkKind;
  inner: { left: TextRange; right: TextRange }[];
}
export interface DiffResult {
  chunks: Chunk[];
  timedOut: boolean;
  regexError: string;
}

const computer = linesDiffComputers.getDefault();

function normalizer(options: DiffOptions) {
  const steps: ((s: string) => string)[] = [];
  if (options.ignoreCr) steps.push((s) => s.replace(/\r/g, ""));
  if (options.whitespace === "ignore") steps.push((s) => s.replace(/\s+/g, ""));
  if (options.ignoreCase) steps.push((s) => s.toLowerCase());
  return steps.length ? (s: string) => steps.reduce((v, f) => f(v), s) : null;
}

/** Maps a 1-based exclusive range in filtered line space back to real lines. */
function unfilter(
  map: number[] | null,
  total: number,
  start: number,
  end: number,
): [number, number] {
  if (!map) return [start, end];
  const at = (i: number) => (i - 1 < map.length ? map[i - 1] + 1 : total + 1);
  if (end > start) return [at(start), map[end - 2] + 2];
  const point = at(start);
  return [point, point];
}

export function computeChunks(left: string[], right: string[], options: DiffOptions): DiffResult {
  let regex: RegExp | null = null;
  let regexError = "";
  if (options.excludeRegex) {
    try {
      regex = new RegExp(options.excludeRegex);
    } catch (e) {
      regexError = String(e);
    }
  }
  const blank = options.ignoreBlankLines;
  const filtering = !!regex || blank;
  const keep = (lines: string[]) =>
    filtering
      ? lines.flatMap((line, i) =>
          (regex && regex.test(line)) || (blank && !line.trim()) ? [] : [i],
        )
      : null;
  const leftMap = keep(left);
  const rightMap = keep(right);
  const norm = normalizer(options);
  const prepare = (lines: string[], map: number[] | null) => {
    const picked = map ? map.map((i) => lines[i]) : lines;
    const out = norm ? picked.map(norm) : picked;
    // The computer expects at least one line, as a text model always has.
    return out.length ? out : [""];
  };
  const a = prepare(left, leftMap);
  const b = prepare(right, rightMap);
  const exact = !norm && !filtering;
  const result = computer.computeDiff(a, b, {
    ignoreTrimWhitespace: options.whitespace === "trim",
    maxComputationTimeMs: 3000,
    computeMoves: false,
  });
  const chunks = result.changes.map((c): Chunk => {
    const l = unfilter(
      leftMap,
      left.length,
      c.original.startLineNumber,
      c.original.endLineNumberExclusive,
    );
    const r = unfilter(
      rightMap,
      right.length,
      c.modified.startLineNumber,
      c.modified.endLineNumberExclusive,
    );
    return {
      left: l,
      right: r,
      kind: l[0] === l[1] ? "insert" : r[0] === r[1] ? "delete" : "change",
      inner:
        exact && l[0] !== l[1] && r[0] !== r[1]
          ? (c.innerChanges ?? []).map((m) => ({ left: m.originalRange, right: m.modifiedRange }))
          : [],
    };
  });
  return { chunks, timedOut: result.hitTimeout, regexError };
}

export const other = (side: Side): Side => (side === "left" ? "right" : "left");

/**
 * Maps a fractional 1-based line on one side to the matching position on the
 * other side, interpolating inside difference blocks. Used for synced scrolling.
 */
export function mapLine(chunks: Chunk[], from: Side, line: number): number {
  const to = other(from);
  let offset = 0;
  for (const c of chunks) {
    const [s, e] = c[from];
    if (line < s) break;
    const [ts, te] = c[to];
    if (line < e) return ts + ((line - s) / (e - s)) * (te - ts);
    offset = te - e;
  }
  return line + offset;
}

/** The block that contains `line`, or whose insertion point sits on it. */
export function chunkAt(chunks: Chunk[], side: Side, line: number) {
  return chunks.findIndex((c) => {
    const [s, e] = c[side];
    return s === e ? line === s || line === s - 1 : line >= s && line < e;
  });
}

/** Minimal model surface used to build whole-line edits. */
export interface LineModel {
  getLineCount(): number;
  getLineMaxColumn(line: number): number;
}
/**
 * Builds the edit that replaces lines [start, end) with `lines` (each without
 * its line break). Handles insertions, deletions and edits at end of file.
 */
export function lineEdit(
  model: LineModel,
  start: number,
  end: number,
  lines: string[],
  eol: string,
) {
  const count = model.getLineCount();
  if (end <= count) {
    return {
      range: { startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: 1 },
      text: lines.map((l) => l + eol).join(""),
    };
  }
  if (start > 1) {
    const prev = start - 1;
    return {
      range: {
        startLineNumber: prev,
        startColumn: model.getLineMaxColumn(prev),
        endLineNumber: count,
        endColumn: model.getLineMaxColumn(count),
      },
      text: lines.map((l) => eol + l).join(""),
    };
  }
  return {
    range: {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: count,
      endColumn: model.getLineMaxColumn(count),
    },
    text: lines.join(eol),
  };
}

/**
 * Unified diff (as written by `diff -u`) for the given blocks. A final empty
 * line from a trailing newline is not treated as content.
 */
export function unifiedDiff(
  a: string[],
  b: string[],
  chunks: Chunk[],
  nameA: string,
  nameB: string,
  context = 3,
): string {
  const trim = (lines: string[]) =>
    lines.length && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
  a = trim(a);
  b = trim(b);
  const clamp = ([s, e]: [number, number], n: number): [number, number] => [
    Math.min(s, n + 1),
    Math.min(e, n + 1),
  ];
  const cs = chunks
    .map((c) => ({ left: clamp(c.left, a.length), right: clamp(c.right, b.length) }))
    .filter((c) => c.left[0] !== c.left[1] || c.right[0] !== c.right[1]);
  if (!cs.length) return "";
  const out = ["--- " + nameA, "+++ " + nameB];
  for (let i = 0; i < cs.length; ) {
    let j = i;
    while (j + 1 < cs.length && cs[j + 1].left[0] - cs[j].left[1] <= 2 * context) j++;
    const aStart = Math.max(1, cs[i].left[0] - context);
    const bStart = Math.max(1, cs[i].right[0] - context);
    const aEnd = Math.min(a.length + 1, cs[j].left[1] + context);
    const bEnd = Math.min(b.length + 1, cs[j].right[1] + context);
    const body: string[] = [];
    let la = aStart;
    for (let k = i; k <= j; k++) {
      const c = cs[k];
      for (; la < c.left[0]; la++) body.push(" " + a[la - 1]);
      for (let x = c.left[0]; x < c.left[1]; x++) body.push("-" + a[x - 1]);
      for (let y = c.right[0]; y < c.right[1]; y++) body.push("+" + b[y - 1]);
      la = c.left[1];
    }
    for (; la < aEnd; la++) body.push(" " + a[la - 1]);
    const range = (start: number, count: number) => (count === 0 ? start - 1 : start) + "," + count;
    out.push(
      "@@ -" + range(aStart, aEnd - aStart) + " +" + range(bStart, bEnd - bStart) + " @@",
      ...body,
    );
    i = j + 1;
  }
  return out.join("\n") + "\n";
}
