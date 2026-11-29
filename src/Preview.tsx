import { t, tError } from "./i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, FolderOpen } from "lucide-react";
import { api, type Paths, type Side } from "./protocol";
import { bytes, sideName } from "./util";

const sides = ["left", "right"] as const;
const IMAGE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
};
const AUDIO: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
};
const VIDEO: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
};
/** Media is read whole up to this size; anything else shows its first bytes. */
const MEDIA_LIMIT = 200 * 1024 * 1024;
const HEX_LIMIT = 16 * 1024;

export function previewKind(path: string): "image" | "audio" | "video" | "binary" {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ext in IMAGE ? "image" : ext in AUDIO ? "audio" : ext in VIDEO ? "video" : "binary";
}
function mime(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE[ext] ?? AUDIO[ext] ?? VIDEO[ext] ?? "application/octet-stream";
}

interface Loaded {
  data?: Uint8Array;
  url?: string;
  error?: string;
  missing?: boolean;
  width?: number;
  height?: number;
}

/** Side-by-side preview for images, audio, video and other binary files. */
export default function Preview({ paths }: { paths: Paths }) {
  const kind = previewKind(paths.left || paths.right);
  const [files, setFiles] = useState<Partial<Record<Side, Loaded>>>({});
  const [mode, setMode] = useState<"side" | "diff">("side");
  const limit = kind === "binary" ? HEX_LIMIT : MEDIA_LIMIT;

  useEffect(() => {
    let alive = true;
    const urls: string[] = [];
    setFiles({});
    for (const side of sides) {
      api
        .readBytes(paths[side], limit)
        .then((buffer) => {
          const data = new Uint8Array(buffer);
          const url =
            kind === "binary"
              ? undefined
              : URL.createObjectURL(new Blob([data], { type: mime(paths[side]) }));
          if (url) urls.push(url);
          if (alive) setFiles((f) => ({ ...f, [side]: { data, url } }));
        })
        .catch((e) => {
          const text = String(e);
          if (alive)
            setFiles((f) => ({
              ...f,
              [side]: { error: text, missing: /no such file|not found/i.test(text) },
            }));
        });
    }
    return () => {
      alive = false;
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [paths.left, paths.right, kind, limit]);

  const identical = useMemo(() => {
    const [a, b] = [files.left?.data, files.right?.data];
    if (!a || !b) return undefined;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }, [files.left?.data, files.right?.data]);
  const truncated = sides.some((s) => (files[s]?.data?.length ?? 0) >= limit);

  return (
    <div className="preview">
      <div className="preview-bar">
        {kind === "image" && (
          <div className="mode small" aria-label={t("Image comparison")}>
            <button aria-pressed={mode === "side"} onClick={() => setMode("side")}>
              {t("Side by side")}
            </button>
            <button aria-pressed={mode === "diff"} onClick={() => setMode("diff")}>
              {t("Difference")}
            </button>
          </div>
        )}
        <span
          className={
            "preview-verdict" + (identical ? " same" : identical === false ? " differ" : "")
          }
        >
          {identical === undefined
            ? t("Loading…")
            : identical
              ? truncated
                ? t("First {size} identical", { size: bytes(limit) })
                : t("Byte-identical files")
              : t("Files differ")}
        </span>
      </div>
      {kind === "image" && mode === "diff" ? (
        <ImageDiff left={files.left} right={files.right} />
      ) : (
        <div className="preview-panes">
          {sides.map((side) => (
            <section className="preview-pane" key={side}>
              <header>
                <bdi title={paths[side]}>{paths[side]}</bdi>
                {files[side]?.data && (
                  <span className="small muted">
                    {files[side]!.width
                      ? files[side]!.width + "×" + files[side]!.height + " · "
                      : ""}
                    {kind === "binary" && files[side]!.data!.length >= limit
                      ? t("first {size}", { size: bytes(limit) })
                      : bytes(files[side]!.data!.length)}
                  </span>
                )}
                {!files[side]?.missing && (
                  <>
                    <button
                      className="square"
                      title={t("Open with default app")}
                      onClick={() => void api.openExternal(paths[side], false).catch(() => {})}
                    >
                      <ExternalLink size={14} />
                    </button>
                    <button
                      className="square"
                      title={t("Show in file manager")}
                      onClick={() => void api.openExternal(paths[side], true).catch(() => {})}
                    >
                      <FolderOpen size={14} />
                    </button>
                  </>
                )}
              </header>
              <div className="preview-body">
                {files[side]?.error ? (
                  <p className="muted">
                    {files[side]!.missing
                      ? t("No file on the {side} side.", { side: sideName[side] })
                      : tError(files[side]!.error)}
                  </p>
                ) : !files[side] ? (
                  <p className="muted">{t("Loading…")}</p>
                ) : kind === "image" ? (
                  <img
                    className="checker"
                    src={files[side]!.url}
                    alt={paths[side]}
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      setFiles((f) => ({
                        ...f,
                        [side]: { ...f[side], width: img.naturalWidth, height: img.naturalHeight },
                      }));
                    }}
                  />
                ) : kind === "audio" ? (
                  <audio controls src={files[side]!.url} />
                ) : kind === "video" ? (
                  <video controls src={files[side]!.url} />
                ) : (
                  <Hex
                    data={files[side]!.data!}
                    other={files[side === "left" ? "right" : "left"]?.data}
                  />
                )}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

/** Pixel difference: matching pixels are faded, differing ones are red. */
function ImageDiff({ left, right }: { left?: Loaded; right?: Loaded }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [text, setText] = useState(t("Loading…"));
  useEffect(() => {
    if (!left?.url || !right?.url) {
      setText(
        left?.error || right?.error
          ? t("Both images are needed for a difference view.")
          : t("Loading…"),
      );
      return;
    }
    let alive = true;
    const load = (url: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error(t("Unable to decode image")));
        img.src = url;
      });
    Promise.all([load(left.url), load(right.url)])
      .then(([a, b]) => {
        if (!alive || !canvas.current) return;
        if (a.naturalWidth !== b.naturalWidth || a.naturalHeight !== b.naturalHeight) {
          setText(
            t("Sizes differ: {a} and {b}", {
              a: a.naturalWidth + "×" + a.naturalHeight,
              b: b.naturalWidth + "×" + b.naturalHeight,
            }),
          );
          return;
        }
        const [w, h] = [a.naturalWidth, a.naturalHeight];
        const pixels = (img: HTMLImageElement) => {
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          const ctx = c.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, w, h);
        };
        const pa = pixels(a).data;
        const pb = pixels(b).data;
        const out = canvas.current;
        out.width = w;
        out.height = h;
        const ctx = out.getContext("2d")!;
        const result = ctx.createImageData(w, h);
        let changed = 0;
        for (let i = 0; i < pa.length; i += 4) {
          const differs =
            pa[i] !== pb[i] ||
            pa[i + 1] !== pb[i + 1] ||
            pa[i + 2] !== pb[i + 2] ||
            pa[i + 3] !== pb[i + 3];
          if (differs) {
            changed++;
            result.data.set([230, 40, 40, 255], i);
          } else {
            const g = (pa[i] * 0.3 + pa[i + 1] * 0.59 + pa[i + 2] * 0.11) * 0.35 + 165;
            result.data.set([g, g, g, 255], i);
          }
        }
        ctx.putImageData(result, 0, 0);
        const share = (changed / (w * h)) * 100;
        setText(
          changed
            ? t("{n} pixels differ ({share}%)", {
                n: changed,
                share: share.toFixed(share < 1 ? 2 : 1),
              })
            : t("Pixels are identical"),
        );
      })
      .catch((e) => alive && setText(tError(e)));
    return () => {
      alive = false;
    };
  }, [left?.url, right?.url]);
  return (
    <div className="preview-diff">
      <p className="small muted">{text}</p>
      <canvas ref={canvas} className="checker" />
    </div>
  );
}

/** Hex dump; bytes that differ from the other file are highlighted. */
function Hex({ data, other }: { data: Uint8Array; other?: Uint8Array }) {
  const rows: JSX.Element[] = [];
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  for (let off = 0; off < data.length; off += 16) {
    const cells: JSX.Element[] = [];
    let ascii = "";
    for (let i = off; i < off + 16; i++) {
      if (i >= data.length) {
        cells.push(
          <span key={i} className="hex-byte">
            {"  "}
          </span>,
        );
        continue;
      }
      const differs = other !== undefined && other[i] !== data[i];
      cells.push(
        <span key={i} className={"hex-byte" + (differs ? " differs" : "")}>
          {hex(data[i])}
        </span>,
      );
      ascii += data[i] >= 32 && data[i] < 127 ? String.fromCharCode(data[i]) : "·";
    }
    rows.push(
      <div key={off} className="hex-row">
        <span className="hex-offset">{off.toString(16).padStart(8, "0")}</span>
        {cells}
        <span className="hex-ascii">{ascii}</span>
      </div>,
    );
  }
  return <div className="hex">{rows}</div>;
}
