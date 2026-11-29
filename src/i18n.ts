import { th } from "./locales/th";

/** Interface languages. English text is the key; other languages map it. */
export type Lang = "en" | "th";
export type LangPref = "system" | Lang;
const dictionaries: Record<Lang, Record<string, string>> = { en: {}, th };
let current: Lang = "en";

export function setLang(lang: Lang) {
  current = lang;
  document.documentElement.lang = lang;
}
export const lang = () => current;
/** The interface language for a preference and the system locale (e.g. "th_TH.UTF-8"). */
export function resolveLang(pref: LangPref, system: string): Lang {
  if (pref !== "system") return pref;
  const tag = system || navigator.language || "";
  return /^th\b|^th[_-]/i.test(tag) ? "th" : "en";
}

/**
 * Translates `key`, filling `{name}` placeholders. Numbers are formatted for
 * the current language. Missing translations fall back to English.
 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const text = dictionaries[current][key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const v = vars[name];
    return v === undefined ? whole : typeof v === "number" ? v.toLocaleString(current) : v;
  });
}
/** Picks the English singular or plural key; Thai has one form. */
export const plural = (
  n: number,
  one: string,
  many: string,
  vars: Record<string, string | number> = {},
) => t(n === 1 ? one : many, { n, ...vars });

/** Known backend messages, translated by prefix so details (paths, OS errors) are kept. */
const errorPrefixes: [RegExp, string][] = [
  [/^Binary file detected.*/, "Binary file detected. Text comparison is unavailable."],
  [
    /^Choose two folders or two files of the same kind\.?/,
    "Choose two folders or two files of the same kind.",
  ],
  [/^Choose a regular file/, "Choose a regular file"],
  [/^Comparison (replaced|has been replaced)/, "The comparison was replaced by a newer one."],
  [/^Comparison cancelled\.?/, "Comparison cancelled."],
  [/^Only valid UTF-8 text can be edited/, "Only valid UTF-8 text can be edited"],
  [/^Editing is limited to files up to (\d+) MiB/, "Editing is limited to files up to {1} MiB"],
  [
    /^File changed while opening\. Retry the comparison\./,
    "File changed while opening. Retry the comparison.",
  ],
  [/^(.*) is not inside a Git repository/, "{1} is not inside a Git repository"],
  [/^Unknown revision (.*)/, "Unknown revision {1}"],
  [/^Invalid search pattern: (.*)/, "Invalid search pattern: {1}"],
  [/^Invalid line filter: (.*)/, "Invalid line filter: {1}"],
  [/^(.*): No such file or directory \(os error 2\)/, "{1}: No such file or directory"],
  [/^(.*): Permission denied \(os error 13\)/, "{1}: Permission denied"],
];
export function tError(message: unknown): string {
  const text = String(message).replace(/^Error: /, "");
  if (current === "en") return text;
  for (const [pattern, key] of errorPrefixes) {
    const m = text.match(pattern);
    if (m) return t(key).replace(/\{(\d)\}/g, (_, i: string) => m[Number(i)] ?? "");
  }
  return text;
}
/** Folder entry details from the scan, e.g. "Equal when ignoring line endings, case". */
export function tDetail(detail: string): string {
  const m = detail.match(/^Equal when ignoring (.*)$/);
  if (!m) return tError(detail);
  return t("Equal when ignoring {what}", {
    what: m[1]
      .split(", ")
      .map((part) => t(part))
      .join(", "),
  });
}
