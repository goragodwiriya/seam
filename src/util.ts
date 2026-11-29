import type { Paths } from "./protocol";

export function saved<T>(key: string, fallback: T): T {
  try {
    return (
      JSON.parse(localStorage.getItem("seam." + key) ?? "null") ?? fallback
    );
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
export const basename = (path: string) =>
  path.replace(/\/+$/, "").split("/").pop() || path;
export const sideName = { left: "Original", right: "Modified" } as const;
export const empty: Paths = { left: "", right: "" };
export const native = "__TAURI_INTERNALS__" in window;
