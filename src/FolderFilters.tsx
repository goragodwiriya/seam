import { t } from "./i18n";
import { useEffect, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { api, type FolderStatus } from "./protocol";

const statusKeys: Record<FolderStatus, string> = {
  same: "Identical",
  modified: "Changed",
  leftOnly: "Original only",
  rightOnly: "Modified only",
  typeChanged: "Type changed",
  error: "Unreadable",
};
/** Status names in the current interface language. */
export const statusNames = new Proxy(statusKeys, {
  get: (keys, status: string) => (status in keys ? t(keys[status as FolderStatus]) : undefined),
}) as Record<FolderStatus, string>;
interface Rule {
  name: string;
  active: boolean;
  patterns: string;
}
export interface Preferences {
  version: 2;
  rules: Rule[];
  statuses: FolderStatus[];
}

const projectRule: Rule = {
  name: "Project caches and dependencies",
  active: true,
  patterns: "cache\n.cache\nnode_modules\n__pycache__",
};
const buildPatterns = "vendor\ntarget\ndist";
const legacyBuildPatterns = "node_modules\nvendor\ntarget\ndist\n__pycache__";

export const initialFilters: Preferences = {
  version: 2,
  statuses: ["modified", "leftOnly", "rightOnly", "typeChanged", "error"],
  rules: [
    {
      name: "Backups",
      active: true,
      patterns: "*~\n*.{bak,orig,swp,swo}\n.#*\n#*#",
    },
    {
      name: "OS metadata",
      active: true,
      patterns:
        ".DS_Store\n._*\nThumbs.db\ndesktop.ini\n.Trashes\n.Spotlight-V100",
    },
    {
      name: "Version control",
      active: true,
      patterns: ".git\n.hg\n.svn\n.bzr",
    },
    projectRule,
    {
      name: "Builds and dependencies",
      active: false,
      patterns: buildPatterns,
    },
    {
      name: "Compiled files",
      active: false,
      patterns: "*.{o,obj,so,a,dll,exe,pyc,class}",
    },
    {
      name: "Media",
      active: false,
      patterns: "*.{png,jpg,jpeg,webp,gif,svg,mp3,wav,mp4,mov}",
    },
  ],
};
export function readFilters(): Preferences {
  try {
    const value = JSON.parse(
      localStorage.getItem("seam.folderFilters") || "null",
    );
    if (
      Array.isArray(value?.rules) &&
      value.rules.every(
        (r: Rule) =>
          r &&
          typeof r.name === "string" &&
          typeof r.active === "boolean" &&
          typeof r.patterns === "string",
      ) &&
      Array.isArray(value.statuses) &&
      value.statuses.every((s: string) => Object.hasOwn(statusNames, s))
    ) {
      if (value.version === 2) return value;
      // Split the old stock group without changing user-authored rules or statuses.
      const rules: Rule[] = value.rules.map((rule: Rule) =>
        rule.name === "Builds and dependencies" && rule.patterns === legacyBuildPatterns
          ? { ...rule, patterns: buildPatterns }
          : rule,
      );
      const configured = new Set(rules.flatMap(rule => rule.patterns.split("\n").map(p => p.trim())));
      const missing = projectRule.patterns.split("\n").filter(p => !configured.has(p));
      if (missing.length) rules.push({ ...projectRule, patterns: missing.join("\n") });
      return { version: 2, rules, statuses: value.statuses };
    }
  } catch {
    /* A fresh profile uses the default rules. */
  }
  return initialFilters;
}
export function patterns(rules: Rule[]) {
  return rules
    .filter((r) => r.active)
    .flatMap((r) =>
      r.patterns
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    );
}
export default function FolderFilters({
  value,
  onApply,
  onClose,
}: {
  value: Preferences;
  onApply: (v: Preferences) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const [selected, select] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function update(i: number, patch: Partial<Rule>) {
    setDraft({
      ...draft,
      rules: draft.rules.map((r, n) => (i === n ? { ...r, ...patch } : r)),
    });
    setError("");
  }
  async function apply() {
    setSaving(true);
    try {
      await api.validateExclusions(patterns(draft.rules));
      onApply(draft);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }
  const rule = selected === null ? null : draft.rules[selected];
  return (
    <dialog
      className="filters-dialog"
      ref={dialog}
      onCancel={onClose}
      aria-labelledby="filters-title"
    >
      <div className="filter-heading">
        <h2 id="filters-title">{t("Folder filters")}</h2>
        <button aria-label={t("Close filters")} onClick={onClose}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body">
        <fieldset>
          <legend>{t("Show in results")}</legend>
          <div className="status-choices">
            {(Object.keys(statusNames) as FolderStatus[]).map((s) => (
              <label key={s}>
                <input
                  type="checkbox"
                  checked={draft.statuses.includes(s)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      statuses: e.target.checked
                        ? [...draft.statuses, s]
                        : draft.statuses.filter((x) => x !== s),
                    })
                  }
                />
                {statusNames[s]}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>{t("Exclude from comparison")}</legend>
          <p>
            {t("Checked rules skip matching files and entire folders on both sides.")}
          </p>
          <div className="rule-list">
            {draft.rules.map((r, i) => (
              <div className="filter-rule" key={i}>
                <label>
                  <input
                    type="checkbox"
                    checked={r.active}
                    onChange={(e) => update(i, { active: e.target.checked })}
                  />
                  {r.name ? t(r.name) : t("Untitled rule")}
                </label>
                <code title={r.patterns}>
                  {r.patterns.split("\n").join("  ")}
                </code>
                <button
                  onClick={() => select(selected === i ? null : i)}
                  aria-label={t("Edit {name}", { name: r.name })}
                >
                  {t("Edit")}
                </button>
              </div>
            ))}
          </div>
          <button
            onClick={() => {
              select(draft.rules.length);
              setDraft({
                ...draft,
                rules: [
                  ...draft.rules,
                  { name: "Custom rule", active: true, patterns: "" },
                ],
              });
            }}
          >
            <Plus size={14} />
            {t("Add rule")}
          </button>
          {rule && selected !== null && (
            <div className="rule-editor">
              <label>
                {t("Rule name")}
                <input
                  value={rule.name}
                  onChange={(e) => update(selected, { name: e.target.value })}
                />
              </label>
              <label>
                {t("Patterns · one per line")}
                <textarea
                  rows={4}
                  value={rule.patterns}
                  placeholder={"cache\n*.log\nassets/generated"}
                  onChange={(e) =>
                    update(selected, { patterns: e.target.value })
                  }
                />
              </label>
              <p>
                A name matches at any depth. Use / for a path relative to the
                selected folder, and ** to match across folders.
              </p>
              <button
                onClick={() => {
                  setDraft({
                    ...draft,
                    rules: draft.rules.filter((_, i) => i !== selected),
                  });
                  select(null);
                }}
              >
                <Trash2 size={14} />
                {t("Remove rule")}
              </button>
            </div>
          )}
        </fieldset>
      </div>
      {error && (
        <p className="filter-error" role="alert">
          {error}
        </p>
      )}
      <div className="filter-footer">
        <button onClick={onClose}>{t("Cancel")}</button>
        <button
          className="filled"
          disabled={saving}
          onClick={() => void apply()}
        >
          {t("Apply filters")}
        </button>
      </div>
    </dialog>
  );
}
