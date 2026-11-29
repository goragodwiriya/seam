import { defaults, type DiffOptions, type FolderOptions } from "./protocol";
import { save, saved } from "./util";
import type { LangPref } from "./i18n";

/** User preferences, kept in local storage and applied to every tab. */
export interface Prefs {
  /** Interface language; "system" follows the session locale. */
  language: LangPref;
  editor: {
    fontSize: number;
    renderWhitespace: boolean;
    syntax: boolean;
    minimap: boolean;
  };
  files: {
    /** Check open files for changes made by other programs. */
    watch: boolean;
    /** Reload panes without unsaved edits automatically. */
    autoReload: boolean;
  };
  /** Diff options for new text comparisons. */
  diff: DiffOptions;
  folder: FolderOptions & {
    /** Rescan quick folder comparisons when the window regains focus. */
    autoRescan: boolean;
  };
}
export const defaultPrefs: Prefs = {
  language: "system",
  editor: { fontSize: 13, renderWhitespace: false, syntax: true, minimap: false },
  files: { watch: true, autoReload: true },
  diff: defaults,
  folder: {
    shallow: false,
    ignoreEol: false,
    whitespace: "exact",
    ignoreCase: false,
    ignoreBlankLines: false,
    autoRescan: true,
  },
};
export function readPrefs(): Prefs {
  const stored = saved<Partial<Prefs>>("prefs", {});
  return {
    language: stored.language === "en" || stored.language === "th" ? stored.language : "system",
    editor: { ...defaultPrefs.editor, ...stored.editor },
    files: { ...defaultPrefs.files, ...stored.files },
    diff: { ...defaultPrefs.diff, ...stored.diff },
    folder: { ...defaultPrefs.folder, ...stored.folder },
  };
}
export const savePrefs = (p: Prefs) => save("prefs", p);
