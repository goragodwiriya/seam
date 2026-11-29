import { t } from "./i18n";
import { api, type Paths } from "./protocol";

export function saved<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem("seam." + key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function save(key: string, value: unknown) {
  try {
    localStorage.setItem("seam." + key, JSON.stringify(value));
  } catch {
    /* Storage may be unavailable. */
  }
}
export function bytes(n: number) {
  const i = n < 1024 ? 0 : n < 1024 ** 2 ? 1 : n < 1024 ** 3 ? 2 : 3;
  return (
    (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
    " " +
    ["B", "KiB", "MiB", "GiB"][i]
  );
}
export const basename = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;
/** The folder holding a path, or "" when it has none. */
export const parentOf = (path: string) => {
  const trimmed = path.trim().replace(/\/+$/, "");
  return trimmed.includes("/") ? trimmed.replace(/\/[^/]*$/, "") || "/" : "";
};
/**
 * Where a file chooser should start for a path from a path bar: the path itself when it
 * exists (a folder opens on its contents, a file is preselected in its folder), otherwise
 * its nearest existing parent. A folder chooser given a file starts in that file's folder.
 */
export async function startingPath(path: string, directory: boolean) {
  let current = path.trim().replace(/\/+$/, "") || (path.trim().startsWith("/") ? "/" : "");
  while (current.startsWith("/")) {
    const folder = await api.isFolder(current).catch(() => undefined);
    if (folder || (folder === false && !directory)) return current;
    const parent = parentOf(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return undefined;
}
/** Side names in the current interface language. */
export const sideName = {
  get left() {
    return t("Original");
  },
  get right() {
    return t("Modified");
  },
};
export const empty: Paths = { left: "", right: "" };
export const native = "__TAURI_INTERNALS__" in window;
