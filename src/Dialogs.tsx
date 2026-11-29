import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, X } from "lucide-react";
import { api, type GitInfo, type Paths, type Side } from "./protocol";
import { basename } from "./util";

function useModal() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return ref;
}

function PathField({
  label,
  value,
  onChange,
  directory = false,
  optional = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  directory?: boolean;
  optional?: boolean;
}) {
  return (
    <label className="dialog-field">
      <span>
        {label}
        {optional && <small> (optional)</small>}
      </span>
      <div>
        <input value={value} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
        <button
          type="button"
          className="square"
          title="Browse"
          onClick={async () => {
            const picked = await open({ multiple: false, directory, title: label }).catch(() => null);
            if (typeof picked === "string") onChange(picked);
          }}
        >
          <FolderOpen size={15} />
        </button>
      </div>
    </label>
  );
}

/** Compare a working file or folder with the same path in a Git revision. */
export function GitDialog({
  initial,
  onCompare,
  onClose,
}: {
  initial: string;
  onCompare: (pair: Paths, labels: Partial<Record<Side, string>>) => void;
  onClose: () => void;
}) {
  const ref = useModal();
  const [path, setPath] = useState(initial);
  const [info, setInfo] = useState<GitInfo>();
  const [reference, setReference] = useState("HEAD");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setInfo(undefined);
    setError("");
    if (!path) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      api
        .gitInfo(path)
        .then((i) => alive && setInfo(i))
        .catch((e) => alive && setError(String(e)));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [path]);
  async function compare() {
    setBusy(true);
    setError("");
    try {
      const snapshot = await api.gitSnapshot(path, reference);
      const shown = reference.length > 12 ? reference.slice(0, 12) : reference;
      onCompare({ left: snapshot, right: path }, { left: shown + " · " + (info?.rel || basename(path)) });
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  const groups: [string, GitInfo["refs"][number]["kind"][]][] = [
    ["Branches", ["branch"]],
    ["Remote branches", ["remote"]],
    ["Tags", ["tag"]],
    ["Recent commits touching this path", ["commit"]],
  ];
  return (
    <dialog className="filters-dialog small-dialog" ref={ref} onCancel={onClose} aria-labelledby="git-title">
      <div className="filter-heading">
        <h2 id="git-title">Compare with Git revision</h2>
        <button aria-label="Close" onClick={onClose}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body">
        <PathField label="Working file or folder" value={path} onChange={setPath} />
        <label className="dialog-field">
          <span>Revision</span>
          <select value={reference} disabled={!info} onChange={(e) => setReference(e.target.value)}>
            {info &&
              groups.map(([title, kinds]) => {
                const refs = info.refs.filter((r) => kinds.includes(r.kind) && (r.name !== "HEAD" || title === "Branches"));
                return (
                  refs.length > 0 && (
                    <optgroup key={title} label={title}>
                      {refs.map((r) => (
                        <option key={r.kind + r.name} value={r.name}>
                          {r.label}
                        </option>
                      ))}
                    </optgroup>
                  )
                );
              })}
          </select>
        </label>
        {info && (
          <p className="small muted">
            Repository {info.root} · on {info.branch || "detached HEAD"}. The revision opens on the left as a read-only
            copy.
          </p>
        )}
        {error && <p className="filter-error">{error}</p>}
      </div>
      <div className="filter-footer">
        <button onClick={onClose}>Cancel</button>
        <button className="filled" disabled={!info || busy} onClick={() => void compare()}>
          {busy ? "Extracting…" : "Compare"}
        </button>
      </div>
    </dialog>
  );
}

/** Three-way merge: Local and Remote are merged into the Base (or Output). */
export function MergeDialog({
  onOpen,
  onClose,
}: {
  onOpen: (local: string, base: string, remote: string, output: string) => void;
  onClose: () => void;
}) {
  const ref = useModal();
  const [f, setF] = useState({ local: "", base: "", remote: "", output: "" });
  return (
    <dialog className="filters-dialog small-dialog" ref={ref} onCancel={onClose} aria-labelledby="merge-title">
      <div className="filter-heading">
        <h2 id="merge-title">Three-way merge</h2>
        <button aria-label="Close" onClick={onClose}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body">
        <PathField label="Local (yours)" value={f.local} onChange={(local) => setF({ ...f, local })} />
        <PathField label="Base (common ancestor)" value={f.base} onChange={(base) => setF({ ...f, base })} />
        <PathField label="Remote (theirs)" value={f.remote} onChange={(remote) => setF({ ...f, remote })} />
        <PathField label="Save result to" optional value={f.output} onChange={(output) => setF({ ...f, output })} />
        <p className="small muted">
          The middle pane starts from Base. Without an output file, saving writes the result over Base. With one,
          non-conflicting changes are merged automatically.
        </p>
      </div>
      <div className="filter-footer">
        <button onClick={onClose}>Cancel</button>
        <button
          className="filled"
          disabled={!f.local || !f.base || !f.remote}
          onClick={() => onOpen(f.local, f.base, f.remote, f.output)}
        >
          Open merge
        </button>
      </div>
    </dialog>
  );
}
