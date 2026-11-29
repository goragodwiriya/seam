import { t } from "./i18n";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { defaultPrefs, type Prefs } from "./prefs";

function Check({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="pref-check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {t(label)}
        {hint && <small>{t(hint)}</small>}
      </span>
    </label>
  );
}

/** Editor, file, text-comparison and folder-comparison options in one place. */
export default function Preferences({
  value,
  onApply,
  onClose,
}: {
  value: Prefs;
  onApply: (p: Prefs) => void;
  onClose: () => void;
}) {
  const [p, setP] = useState(value);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const editor = (patch: Partial<Prefs["editor"]>) =>
    setP({ ...p, editor: { ...p.editor, ...patch } });
  const files = (patch: Partial<Prefs["files"]>) => setP({ ...p, files: { ...p.files, ...patch } });
  const diff = (patch: Partial<Prefs["diff"]>) => setP({ ...p, diff: { ...p.diff, ...patch } });
  const folder = (patch: Partial<Prefs["folder"]>) =>
    setP({ ...p, folder: { ...p.folder, ...patch } });
  return (
    <dialog
      className="filters-dialog prefs-dialog"
      ref={dialog}
      onCancel={onClose}
      aria-labelledby="prefs-title"
    >
      <div className="filter-heading">
        <h2 id="prefs-title">{t("Preferences")}</h2>
        <button aria-label={t("Close preferences")} onClick={onClose}>
          <X size={17} />
        </button>
      </div>
      <div className="filters-body prefs-body">
        <fieldset>
          <legend>{t("Language")}</legend>
          <label className="pref-row">
            {t("Interface language")}
            <select
              value={p.language}
              onChange={(e) => setP({ ...p, language: e.target.value as Prefs["language"] })}
            >
              <option value="system">{t("System language")}</option>
              <option value="en">English</option>
              <option value="th">ไทย</option>
            </select>
          </label>
        </fieldset>
        <fieldset>
          <legend>{t("Editor")}</legend>
          <label className="pref-row">
            {t("Font size")}
            <input
              type="number"
              min={9}
              max={28}
              value={p.editor.fontSize}
              onChange={(e) =>
                editor({ fontSize: Math.min(28, Math.max(9, Number(e.target.value) || 13)) })
              }
            />
          </label>
          <Check
            label="Syntax highlighting"
            checked={p.editor.syntax}
            onChange={(syntax) => editor({ syntax })}
          />
          <Check
            label="Show whitespace characters"
            checked={p.editor.renderWhitespace}
            onChange={(renderWhitespace) => editor({ renderWhitespace })}
          />
          <Check
            label="Minimap"
            checked={p.editor.minimap}
            onChange={(minimap) => editor({ minimap })}
          />
        </fieldset>
        <fieldset>
          <legend>{t("Open files")}</legend>
          <Check
            label="Watch for changes made by other programs"
            hint="Checks the modification time every 2 seconds and when the window gets focus."
            checked={p.files.watch}
            onChange={(watch) => files({ watch })}
          />
          <Check
            label="Reload files without unsaved edits automatically"
            hint="Otherwise a notice asks first."
            checked={p.files.autoReload}
            onChange={(autoReload) => files({ autoReload })}
          />
        </fieldset>
        <fieldset>
          <legend>{t("Text comparison (new tabs)")}</legend>
          <label className="pref-row">
            {t("Whitespace")}
            <select
              value={p.diff.whitespace}
              onChange={(e) => diff({ whitespace: e.target.value as Prefs["diff"]["whitespace"] })}
            >
              <option value="exact">{t("Compare exactly")}</option>
              <option value="trim">{t("Ignore at line edges")}</option>
              <option value="ignore">{t("Ignore all whitespace")}</option>
            </select>
          </label>
          <Check
            label="Ignore case"
            checked={p.diff.ignoreCase}
            onChange={(ignoreCase) => diff({ ignoreCase })}
          />
          <Check
            label="Ignore line endings (CR)"
            checked={p.diff.ignoreCr}
            onChange={(ignoreCr) => diff({ ignoreCr })}
          />
          <Check
            label="Ignore blank lines"
            checked={p.diff.ignoreBlankLines}
            onChange={(ignoreBlankLines) => diff({ ignoreBlankLines })}
          />
          <label className="pref-row">
            {t("Ignore lines matching")}
            <input
              placeholder={t("regex, e.g. ^\\s*//")}
              value={p.diff.excludeRegex}
              onChange={(e) => diff({ excludeRegex: e.target.value })}
            />
          </label>
        </fieldset>
        <fieldset>
          <legend>{t("Folder comparison")}</legend>
          <Check
            label="Quick compare: same size and modified time means identical"
            hint="Much faster on large or network folders; a file edited without changing size or time is missed."
            checked={p.folder.shallow}
            onChange={(shallow) => folder({ shallow })}
          />
          <p className="pref-note">
            {t(
              "Text files that differ only in the following count as identical (shown as “Equivalent”):",
            )}
          </p>
          <Check
            label="Line endings (CRLF / LF) and a missing final newline"
            checked={p.folder.ignoreEol}
            onChange={(ignoreEol) => folder({ ignoreEol })}
          />
          <label className="pref-row">
            {t("Whitespace")}
            <select
              value={p.folder.whitespace}
              onChange={(e) =>
                folder({ whitespace: e.target.value as Prefs["folder"]["whitespace"] })
              }
            >
              <option value="exact">{t("Compare exactly")}</option>
              <option value="trim">{t("Ignore at line edges")}</option>
              <option value="ignore">{t("Ignore all whitespace")}</option>
            </select>
          </label>
          <Check
            label="Letter case"
            checked={p.folder.ignoreCase}
            onChange={(ignoreCase) => folder({ ignoreCase })}
          />
          <Check
            label="Blank lines"
            checked={p.folder.ignoreBlankLines}
            onChange={(ignoreBlankLines) => folder({ ignoreBlankLines })}
          />
          <Check
            label="Rescan quick folder comparisons when returning to the window"
            checked={p.folder.autoRescan}
            onChange={(autoRescan) => folder({ autoRescan })}
          />
        </fieldset>
      </div>
      <div className="filter-footer">
        <button onClick={() => setP(defaultPrefs)}>{t("Restore defaults")}</button>
        <span className="push" />
        <button onClick={onClose}>{t("Cancel")}</button>
        <button className="filled" onClick={() => onApply(p)}>
          {t("Apply")}
        </button>
      </div>
    </dialog>
  );
}
