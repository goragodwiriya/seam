import { invoke } from "@tauri-apps/api/core";

export type Side = "left" | "right";
export type Paths = Record<Side, string>;
export type Theme = "system" | "light" | "dark" | "monokai";
export interface DiffOptions {
  whitespace: "exact" | "trim" | "ignore";
  ignoreCase: boolean;
  ignoreCr: boolean;
  excludeRegex: string;
  ignoreBlankLines: boolean;
}
export const defaults: DiffOptions = {
  whitespace: "exact",
  ignoreCase: false,
  ignoreCr: false,
  excludeRegex: "",
  ignoreBlankLines: false,
};
/** How a folder scan compares file contents. */
export interface FolderOptions {
  shallow: boolean;
  ignoreEol: boolean;
  whitespace: "exact" | "trim" | "ignore";
  ignoreCase: boolean;
  ignoreBlankLines: boolean;
}
export interface SyncPlan {
  create: string[];
  overwrite: string[];
  delete: string[];
  unreadable: string[];
}
export interface GitRef {
  name: string;
  kind: "branch" | "remote" | "tag" | "commit";
  label: string;
}
export interface GitInfo {
  root: string;
  rel: string;
  branch: string;
  refs: GitRef[];
}
export interface FileInfo {
  path: string;
  bytes: number;
  lines: number;
  encoding: string;
  lineEnding: string;
  shebang: string;
}
export interface Summary {
  session: number;
  left: FileInfo;
  right: FileInfo;
  rows: number;
  additions: number;
  deletions: number;
  changes: number;
  overview: number[];
}
export interface Line {
  number: number;
  row: number;
  text: string;
  changed: boolean;
  clipped: boolean;
}
export interface DiffWindow {
  byteOffset: number;
  maxLineBytes: number;
  start: number;
  end: number;
  left: Line[];
  right: Line[];
}
export interface Hunk {
  byteOffset: number;
  index: number;
  row: number;
  oldStart: number;
  newStart: number;
  deletions: number;
  additions: number;
}
export interface FolderSummary {
  excluded: number;
  session: number;
  total: number;
  differences: number;
  errors: number;
}
export interface FolderEntry {
  id: number;
  path: string;
  status: "same" | "modified" | "leftOnly" | "rightOnly" | "typeChanged" | "error";
  left: FolderSide | null;
  right: FolderSide | null;
  expandable: boolean;
  kind: string;
  detail: string | null;
  canOpen: boolean;
}
export interface FolderSide {
  kind: string;
  size: number | null;
  modifiedMs: number | null;
}
export type FolderStatus = FolderEntry["status"];
export interface ScanProgress {
  phase: "scan" | "compare";
  done: number;
  total: number;
}
export interface FolderListing {
  rows: FolderEntry[];
  total: number;
}
export type Comparison =
  | { kind: "file"; summary: Summary }
  | { kind: "folder"; summary: FolderSummary };
interface ComputeRequest {
  /** Tab id; each tab keeps its own comparison session. */
  slot: number;
  folderOptions: FolderOptions;
  excludePatterns: string[];
  pathA: string;
  pathB: string;
  options: DiffOptions;
}
interface WindowRequest {
  byteOffset: number;
  session: number;
  start: number;
  count: number;
}
interface JumpRequest {
  session: number;
  row: number;
  forward: boolean;
  inclusive: boolean;
}

export interface TextFile {
  path: string;
  text: string;
  crlf: boolean;
  /** The file does not exist yet; it opens empty and is created on save. */
  missing: boolean;
  stamp: string;
}
export interface Report {
  done: number;
  failed: [string, string][];
}

export const api = {
  readText: (path: string) => invoke<TextFile>("read_text", { path }),
  /** Resolves to the new modification stamp. Rejects with "CONFLICT:…" when the file changed on disk. */
  /** Modification stamps ("" when missing) for change detection. */
  fileStamps: (paths: string[]) => invoke<string[]>("file_stamps", { paths }),
  saveText: (path: string, text: string, expected: string | null) =>
    invoke<string>("save_text", { path, text, expected }),
  clear: (slot: number) => invoke<void>("clear_diff", { slot }),
  launch: () => invoke<string[]>("launch_paths"),
  compute: (request: ComputeRequest) => invoke<Comparison>("compare_paths", { ...request }),
  isFolder: (path: string) => invoke<boolean>("is_folder", { path }),
  copyEntries: (from: string, to: string, paths: string[], excludePatterns: string[]) =>
    invoke<Report>("copy_entries", { from, to, paths, excludePatterns }),
  /** Moves entries to the Trash, or removes them for good when `permanent`. */
  deleteEntries: (root: string, paths: string[], permanent: boolean) =>
    invoke<Report>("delete_entries", { root, paths, permanent }),
  validateExclusions: (patterns: string[]) => invoke<void>("validate_exclusions", { patterns }),
  /** Rows [start, start + count) of the visible tree; collapsed folders by path. */
  folderListing: (
    session: number,
    start: number,
    count: number,
    statuses: FolderStatus[],
    collapsed: string[],
    query = "",
    foundOnly = false,
  ) =>
    invoke<FolderListing>("folder_listing", {
      session,
      start,
      count,
      statuses,
      collapsed,
      query,
      foundOnly,
    }),
  /** Searches file contents on both sides; returns the number of matching entries. */
  folderSearch: (session: number, needle: string, regex: boolean, caseSensitive: boolean) =>
    invoke<number>("folder_search", { session, needle, regex, caseSensitive }),
  /** The next or previous differing file after `path` in a folder scan. */
  folderNeighbour: (session: number, path: string, forward: boolean, statuses: FolderStatus[]) =>
    invoke<string | null>("folder_neighbour", { session, path, forward, statuses }),
  syncPlan: (session: number, from: "left" | "right", deleteExtra: boolean) =>
    invoke<SyncPlan>("sync_plan", { session, from, deleteExtra }),
  gitInfo: (path: string) => invoke<GitInfo>("git_info", { path }),
  /** Extracts the path at a revision into a temporary folder; returns the copy's path. */
  gitSnapshot: (path: string, reference: string) =>
    invoke<string>("git_snapshot", { path, reference }),
  launchOutput: () => invoke<string | null>("launch_output"),
  /** The first `limit` bytes of a file, as binary. */
  readBytes: (path: string, limit: number) => invoke<ArrayBuffer>("read_bytes", { path, limit }),
  /** Native GTK chooser; the selection arrives as an `open-paths` event. */
  choosePaths: (folders: boolean, lang?: string) => invoke<void>("choose_paths", { folders, lang }),
  /** The session locale, e.g. "th_TH.UTF-8" (empty when unset). */
  systemLocale: () => invoke<string>("system_locale"),
  /** Opens with the default application, or shows the item in the file manager. */
  openExternal: (path: string, reveal: boolean) => invoke<void>("open_external", { path, reveal }),
  window: (request: WindowRequest) => invoke<DiffWindow>("read_window", { ...request }),
  jump: (request: JumpRequest) => invoke<Hunk | null>("jump_diff", { ...request }),
};
