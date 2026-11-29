use crate::exclusions::Exclusions;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
    ffi::OsString,
    fs::{self, File, FileType, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Same,
    Modified,
    LeftOnly,
    RightOnly,
    TypeChanged,
    Error,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideInfo {
    kind: &'static str,
    size: Option<u64>,
    modified_ms: Option<i64>,
}

impl SideInfo {
    fn unknown() -> Self {
        Self {
            kind: "unknown",
            size: None,
            modified_ms: None,
        }
    }
    fn inspect(&mut self, path: &Path) -> io::Result<()> {
        let metadata = fs::symlink_metadata(path)?;
        self.kind = kind(metadata.file_type());
        self.size = metadata.is_file().then_some(metadata.len());
        self.modified_ms = Some(
            metadata
                .mtime()
                .saturating_mul(1000)
                .saturating_add(metadata.mtime_nsec() / 1_000_000),
        );
        Ok(())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: usize,
    pub left: Option<SideInfo>,
    pub right: Option<SideInfo>,
    pub expandable: bool,
    #[serde(skip)]
    parent: Option<usize>,
    pub path: String,
    pub status: Status,
    pub kind: &'static str,
    pub detail: Option<String>,
    pub can_open: bool,
}

#[derive(Clone, Serialize)]
pub struct FolderSummary {
    pub session: u64,
    pub total: usize,
    pub differences: usize,
    pub errors: usize,
    pub excluded: usize,
}

/// How file contents are compared in a folder scan.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FolderOptions {
    /// Files with the same size and modification time count as identical without reading them.
    pub shallow: bool,
    /// CRLF, CR and LF count as the same line ending.
    pub ignore_eol: bool,
    /// "exact", "trim" (line edges) or "ignore" (all whitespace).
    pub whitespace: String,
    pub ignore_case: bool,
    pub ignore_blank_lines: bool,
}
impl FolderOptions {
    fn textual(&self) -> bool {
        self.ignore_eol
            || self.ignore_case
            || self.ignore_blank_lines
            || matches!(self.whitespace.as_str(), "trim" | "ignore")
    }
    fn describe(&self) -> String {
        let mut parts = Vec::new();
        if self.ignore_eol {
            parts.push("line endings");
        }
        match self.whitespace.as_str() {
            "trim" => parts.push("leading/trailing whitespace"),
            "ignore" => parts.push("whitespace"),
            _ => {}
        }
        if self.ignore_case {
            parts.push("case");
        }
        if self.ignore_blank_lines {
            parts.push("blank lines");
        }
        format!("Equal when ignoring {}", parts.join(", "))
    }
}

/// Largest text file read whole for normalised comparison or content search.
const TEXT_LIMIT: u64 = 32 * 1024 * 1024;

fn read_text_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = read_file(path)?;
    if file.metadata()?.len() > TEXT_LIMIT {
        return Ok(None);
    }
    let mut data = Vec::new();
    (&file).take(TEXT_LIMIT).read_to_end(&mut data)?;
    Ok((!data[..data.len().min(8192)].contains(&0)).then_some(data))
}

/// Lines after applying the options, for "equal when ignoring …" checks.
fn normalised(data: &[u8], o: &FolderOptions) -> Vec<String> {
    let text = String::from_utf8_lossy(data);
    let text = if o.ignore_eol {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text.into_owned()
    };
    let mut lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            let line = match o.whitespace.as_str() {
                "trim" => line.trim().to_string(),
                "ignore" => line.chars().filter(|c| !c.is_whitespace()).collect(),
                _ => line.to_string(),
            };
            if o.ignore_case {
                line.to_lowercase()
            } else {
                line
            }
        })
        .collect();
    if o.ignore_blank_lines {
        lines.retain(|l| !l.trim().is_empty());
    } else if o.ignore_eol && lines.last().is_some_and(|l| l.is_empty()) {
        // A missing newline at the end of the file is a line-ending difference too.
        lines.pop();
    }
    lines
}

/// Some(true) when two text files match under the options; None when either is binary or too large.
fn same_text(a: &Path, b: &Path, o: &FolderOptions) -> io::Result<Option<bool>> {
    let (Some(x), Some(y)) = (read_text_file(a)?, read_text_file(b)?) else {
        return Ok(None);
    };
    Ok(Some(normalised(&x, o) == normalised(&y, o)))
}

/// Which side a one-way sync copies from.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
}

/// What a one-way sync would do, as relative paths.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlan {
    /// Entries missing on the target side.
    pub create: Vec<String>,
    /// Entries that differ and are overwritten on the target side.
    pub overwrite: Vec<String>,
    /// Entries that exist only on the target side.
    pub delete: Vec<String>,
    /// Entries that could not be read during the scan.
    pub unreadable: Vec<String>,
}

pub struct FolderDiff {
    roots: [PathBuf; 2],
    /// Entry ids whose contents matched the last content search.
    found: Mutex<HashSet<usize>>,
    search_generation: std::sync::atomic::AtomicU64,
    entries: Vec<Entry>,
    differences: Vec<usize>,
    errors: usize,
    excluded: usize,
    /// Visible entry ids for the last filter and collapse state, so scrolling
    /// through a large tree does not recompute visibility for every chunk.
    visible: Mutex<Option<VisibleCache>>,
}
/// Statuses, collapsed paths, name query, found-only flag and search generation → visible ids.
type VisibleCache = (Vec<Status>, Vec<String>, String, bool, u64, Vec<usize>);

/// Scan progress: `phase` is "scan" while listing entries and "compare" while
/// reading files of equal size; `total` is known only in the compare phase.
#[derive(Clone, Serialize)]
pub struct Progress {
    pub phase: &'static str,
    pub done: usize,
    pub total: usize,
}

/// Calls `report` at most every 150 ms.
struct Throttle<'a> {
    last: Instant,
    report: &'a (dyn Fn(Progress) + Sync),
}
impl Throttle<'_> {
    fn tick(&mut self, phase: &'static str, done: usize, total: usize) {
        if self.last.elapsed() >= Duration::from_millis(150) {
            self.last = Instant::now();
            (self.report)(Progress { phase, done, total });
        }
    }
}

fn names(path: &Path) -> io::Result<BTreeSet<OsString>> {
    fs::read_dir(path)?
        .map(|result| result.map(|entry| entry.file_name()))
        .collect()
}

fn read_file(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("File type changed during comparison"));
    }
    Ok(file)
}

fn same_contents(
    a: &Path,
    b: &Path,
    buffers: &mut [Vec<u8>; 2],
    cancelled: &impl Fn() -> bool,
) -> io::Result<bool> {
    let mut a = read_file(a)?;
    let mut b = read_file(b)?;
    let stamp = |file: &File| -> io::Result<_> {
        let m = file.metadata()?;
        Ok((m.len(), m.ctime(), m.ctime_nsec()))
    };
    let left_stamp = stamp(&a)?;
    let right_stamp = stamp(&b)?;
    let mut remaining = left_stamp.0;
    let mut equal = remaining == right_stamp.0;
    while equal && remaining > 0 {
        if cancelled() {
            return Err(io::Error::other("Comparison replaced"));
        }
        let n = remaining.min(buffers[0].len() as u64) as usize;
        a.read_exact(&mut buffers[0][..n])?;
        b.read_exact(&mut buffers[1][..n])?;
        equal = buffers[0][..n] == buffers[1][..n];
        remaining -= n as u64;
    }
    if left_stamp != stamp(&a)? || right_stamp != stamp(&b)? {
        return Err(io::Error::other("File changed during comparison"));
    }
    Ok(equal)
}

enum Verdict {
    Same,
    /// Bytes differ but the files match under the text options.
    Equivalent,
    Different,
}
type Outcome = (usize, io::Result<Verdict>);

/// Compares file pairs on several threads; network shares are latency bound,
/// so overlapping reads helps even on a single disk.
fn compare_all(
    pending: &[(usize, PathBuf, PathBuf)],
    same_size: &[bool],
    options: &FolderOptions,
    cancelled: &(impl Fn() -> bool + Sync),
    throttle: &mut Throttle,
) -> Result<Vec<Outcome>, String> {
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let workers = std::env::var("SEAM_COMPARE_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map_or(4, |n| n.get())
                .clamp(2, 8)
        })
        .clamp(1, 32)
        .min(pending.len().max(1));
    let results = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut buffers = [vec![0; 128 * 1024], vec![0; 128 * 1024]];
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= pending.len() || cancelled() {
                            break;
                        }
                        let (index, a, b) = &pending[i];
                        let verdict = (|| -> io::Result<Verdict> {
                            if same_size[i] && same_contents(a, b, &mut buffers, cancelled)? {
                                return Ok(Verdict::Same);
                            }
                            if options.textual() && same_text(a, b, options)? == Some(true) {
                                return Ok(Verdict::Equivalent);
                            }
                            Ok(Verdict::Different)
                        })();
                        out.push((*index, verdict));
                        done.fetch_add(1, Ordering::Relaxed);
                    }
                    out
                })
            })
            .collect();
        while handles.iter().any(|h| !h.is_finished()) {
            throttle.tick("compare", done.load(Ordering::Relaxed), pending.len());
            std::thread::sleep(Duration::from_millis(20));
        }
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect::<Vec<_>>()
    });
    if cancelled() {
        return Err("Comparison replaced".into());
    }
    Ok(results)
}

fn kind(t: FileType) -> &'static str {
    if t.is_dir() {
        "folder"
    } else if t.is_file() {
        "file"
    } else if t.is_symlink() {
        "link"
    } else {
        "special"
    }
}

#[derive(Serialize)]
pub struct Listing {
    rows: Vec<Entry>,
    total: usize,
}

struct Node {
    rel: PathBuf,
    left: bool,
    right: bool,
    parent: Option<usize>,
}

fn children(
    rel: &Path,
    a: Option<&Path>,
    b: Option<&Path>,
    parent: Option<usize>,
    stack: &mut Vec<Node>,
) -> io::Result<()> {
    let left = a.map(names).transpose()?.unwrap_or_default();
    let right = b.map(names).transpose()?.unwrap_or_default();
    let mut nodes: Vec<_> = left
        .union(&right)
        .map(|name| Node {
            rel: rel.join(name),
            left: left.contains(name),
            right: right.contains(name),
            parent,
        })
        .collect();
    nodes.reverse();
    stack.extend(nodes);
    Ok(())
}

impl FolderDiff {
    pub fn scan(
        a: &Path,
        b: &Path,
        exclusions: &Exclusions,
        options: &FolderOptions,
        cancelled: impl Fn() -> bool + Sync,
        report: &(dyn Fn(Progress) + Sync),
    ) -> Result<Self, String> {
        let mut throttle = Throttle {
            last: Instant::now(),
            report,
        };
        // Files of equal size whose contents still need reading: (entry, left, right).
        let mut pending: Vec<(usize, PathBuf, PathBuf)> = Vec::new();
        let mut stack = Vec::new();
        children(Path::new(""), Some(a), Some(b), None, &mut stack)
            .map_err(|e| format!("Cannot list folder: {e}"))?;
        let mut entries = Vec::new();
        let mut excluded = 0;
        while let Some(node) = stack.pop() {
            if cancelled() {
                return Err("Comparison replaced".into());
            }
            throttle.tick("scan", entries.len(), 0);
            if exclusions.matches(&node.rel) {
                excluded += 1;
                continue;
            }
            let (left, right) = (a.join(&node.rel), b.join(&node.rel));
            let mut entry = Entry {
                id: entries.len(),
                parent: node.parent,
                expandable: false,
                left: node.left.then(SideInfo::unknown),
                right: node.right.then(SideInfo::unknown),
                path: node.rel.to_string_lossy().into_owned(),
                status: Status::Same,
                kind: "",
                detail: None,
                can_open: false,
            };
            let mut inspect = || -> io::Result<()> {
                if let Some(info) = &mut entry.left {
                    info.inspect(&left)?;
                }
                if let Some(info) = &mut entry.right {
                    info.inspect(&right)?;
                }
                let l = entry.left.as_ref().map(|info| info.kind);
                let r = entry.right.as_ref().map(|info| info.kind);
                entry.kind = l.or(r).unwrap_or("unknown");
                entry.status = match (l, r) {
                    // A file on one side opens against an empty file on the other.
                    (Some(x), None) => {
                        entry.can_open = x == "file" && node.rel.to_str().is_some();
                        Status::LeftOnly
                    }
                    (None, Some(y)) => {
                        entry.can_open = y == "file" && node.rel.to_str().is_some();
                        Status::RightOnly
                    }
                    (Some(x), Some(y)) if x != y => {
                        entry.detail = Some(format!("{x} → {y}"));
                        Status::TypeChanged
                    }
                    (Some("file"), Some("file")) => {
                        entry.can_open = node.rel.to_str().is_some();
                        let size = |s: &Option<SideInfo>| s.as_ref().and_then(|i| i.size);
                        let time = |s: &Option<SideInfo>| s.as_ref().and_then(|i| i.modified_ms);
                        let same_size = size(&entry.left) == size(&entry.right);
                        if options.shallow && same_size && time(&entry.left) == time(&entry.right) {
                            Status::Same
                        } else if !same_size && !options.textual() {
                            Status::Modified
                        } else {
                            // Read later, in parallel with other pairs.
                            if !(same_size && size(&entry.left) == Some(0)) {
                                pending.push((entries.len(), left.clone(), right.clone()));
                            }
                            if same_size {
                                Status::Same
                            } else {
                                Status::Modified
                            }
                        }
                    }
                    (Some("link"), Some("link")) => {
                        if fs::read_link(&left)? == fs::read_link(&right)? {
                            Status::Same
                        } else {
                            Status::Modified
                        }
                    }
                    (Some("folder"), Some("folder")) => Status::Same,
                    _ => return Err(io::Error::other("Unsupported filesystem entry")),
                };
                if l == Some("folder") || r == Some("folder") {
                    children(
                        &node.rel,
                        (l == Some("folder")).then_some(left.as_path()),
                        (r == Some("folder")).then_some(right.as_path()),
                        Some(entries.len()),
                        &mut stack,
                    )?;
                }
                Ok(())
            };
            if let Err(e) = (inspect)() {
                entry.status = Status::Error;
                entry.detail = Some(e.to_string());
                entry.can_open = false;
            }
            entries.push(entry);
        }
        let sizes: Vec<bool> = pending
            .iter()
            .map(|(i, _, _)| {
                entries[*i].left.as_ref().and_then(|s| s.size)
                    == entries[*i].right.as_ref().and_then(|s| s.size)
            })
            .collect();
        for (index, result) in compare_all(&pending, &sizes, options, &cancelled, &mut throttle)? {
            let entry = &mut entries[index];
            match result {
                Ok(Verdict::Same) => entry.status = Status::Same,
                Ok(Verdict::Equivalent) => {
                    entry.status = Status::Same;
                    entry.detail = Some(options.describe());
                }
                Ok(Verdict::Different) => entry.status = Status::Modified,
                Err(e) => {
                    entry.status = Status::Error;
                    entry.detail = Some(e.to_string());
                    entry.can_open = false;
                }
            }
        }
        for i in (0..entries.len()).rev() {
            if let Some(p) = entries[i].parent {
                entries[p].expandable = true;
                if entries[i].status != Status::Same && entries[p].status == Status::Same {
                    entries[p].status = Status::Modified;
                }
            }
        }
        let differences = (0..entries.len())
            .filter(|&i| entries[i].status != Status::Same)
            .collect();
        let errors = entries.iter().filter(|e| e.status == Status::Error).count();
        Ok(Self {
            roots: [a.to_path_buf(), b.to_path_buf()],
            found: Mutex::new(HashSet::new()),
            search_generation: Default::default(),
            entries,
            differences,
            errors,
            excluded,
            visible: Mutex::new(None),
        })
    }
    pub fn summary(&self, session: u64) -> FolderSummary {
        FolderSummary {
            session,
            total: self.entries.len(),
            differences: self.differences.len(),
            errors: self.errors,
            excluded: self.excluded,
        }
    }
    /// Finds files whose text contains `needle` (or matches it as a regex) on
    /// either side. A newer search cancels a running one. Returns the match count.
    pub fn search(&self, needle: &str, regex: bool, case_sensitive: bool) -> Result<usize, String> {
        let pattern = if regex {
            needle.to_string()
        } else {
            regex::escape(needle)
        };
        let matcher = regex::bytes::RegexBuilder::new(&pattern)
            .case_insensitive(!case_sensitive)
            .multi_line(true)
            .build()
            .map_err(|e| format!("Invalid search pattern: {e}"))?;
        let generation = self.search_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancelled = || self.search_generation.load(Ordering::SeqCst) != generation;
        let files: Vec<&Entry> = self
            .entries
            .iter()
            .filter(|e| {
                [&e.left, &e.right]
                    .iter()
                    .any(|s| s.as_ref().is_some_and(|s| s.kind == "file"))
            })
            .collect();
        let next = AtomicUsize::new(0);
        let workers = std::thread::available_parallelism()
            .map_or(4, |n| n.get())
            .clamp(2, 8);
        let hits: Vec<usize> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|_| {
                    scope.spawn(|| {
                        let mut out = Vec::new();
                        loop {
                            let i = next.fetch_add(1, Ordering::Relaxed);
                            if i >= files.len() || cancelled() {
                                break;
                            }
                            let e = files[i];
                            let hit = [(&e.left, &self.roots[0]), (&e.right, &self.roots[1])]
                                .iter()
                                .filter(|(side, _)| side.as_ref().is_some_and(|s| s.kind == "file"))
                                .any(|(_, root)| {
                                    matches!(read_text_file(&root.join(&e.path)), Ok(Some(data)) if matcher.is_match(&data))
                                });
                            if hit {
                                out.push(e.id);
                            }
                        }
                        out
                    })
                })
                .collect();
            handles
                .into_iter()
                .flat_map(|h| h.join().unwrap_or_default())
                .collect()
        });
        if cancelled() {
            return Err("Search replaced".into());
        }
        let count = hits.len();
        if let Ok(mut found) = self.found.lock() {
            *found = hits.into_iter().collect();
        }
        // Listings with `found_only` pick up the new matches through the generation.
        self.search_generation.fetch_add(1, Ordering::SeqCst);
        Ok(count)
    }

    /// The smallest set of operations that makes the other side match `from`.
    /// A folder present on one side only is listed once, not each file in it.
    pub fn sync_plan(&self, from: Side, delete_extra: bool) -> SyncPlan {
        let mut plan = SyncPlan::default();
        let mut covered = vec![false; self.entries.len()];
        let (only_source, only_target) = match from {
            Side::Left => (Status::LeftOnly, Status::RightOnly),
            Side::Right => (Status::RightOnly, Status::LeftOnly),
        };
        for e in &self.entries {
            if e.parent.is_some_and(|p| covered[p]) {
                covered[e.id] = true;
                continue;
            }
            let both_folders = e.left.as_ref().is_some_and(|s| s.kind == "folder")
                && e.right.as_ref().is_some_and(|s| s.kind == "folder");
            let target = match e.status {
                Status::Same => None,
                s if s == only_source => Some(&mut plan.create),
                s if s == only_target => delete_extra.then_some(&mut plan.delete),
                Status::Modified if both_folders => None,
                Status::Modified | Status::TypeChanged => Some(&mut plan.overwrite),
                Status::Error => Some(&mut plan.unreadable),
                _ => None,
            };
            if let Some(list) = target {
                list.push(e.path.clone());
                covered[e.id] = true;
            }
        }
        plan
    }
    fn visible_ids(
        &self,
        statuses: &[Status],
        collapsed: &[String],
        query: &str,
        found_only: bool,
    ) -> Vec<usize> {
        let generation = self.search_generation.load(Ordering::SeqCst);
        if let Ok(cache) = self.visible.lock() {
            if let Some((st, co, q, f, g, ids)) = cache.as_ref() {
                if st == statuses
                    && co == collapsed
                    && q == query
                    && *f == found_only
                    && (!found_only || *g == generation)
                {
                    return ids.clone();
                }
            }
        }
        let closed: HashSet<&str> = collapsed.iter().map(String::as_str).collect();
        // Include the ancestors of a match so nested paths remain navigable across filters.
        // A name query matches case-insensitively anywhere in the relative path.
        let needle = query.to_lowercase();
        let found = self.found.lock().map(|f| f.clone()).unwrap_or_default();
        let mut visible: Vec<_> = self
            .entries
            .iter()
            .map(|e| {
                statuses.contains(&e.status)
                    && (!found_only || found.contains(&e.id))
                    && (needle.is_empty() || e.path.to_lowercase().contains(&needle))
            })
            .collect();
        for e in self.entries.iter().rev() {
            if visible[e.id] {
                if let Some(parent) = e.parent {
                    visible[parent] = true;
                }
            }
        }
        let mut ids = Vec::new();
        for e in &self.entries {
            if let Some(parent) = e.parent {
                if !visible[parent] || closed.contains(self.entries[parent].path.as_str()) {
                    visible[e.id] = false;
                }
            }
            if visible[e.id] {
                ids.push(e.id);
            }
        }
        if let Ok(mut cache) = self.visible.lock() {
            *cache = Some((
                statuses.to_vec(),
                collapsed.to_vec(),
                query.to_owned(),
                found_only,
                generation,
                ids.clone(),
            ));
        }
        ids
    }
    /// The next (or previous) file after `path`, in tree order, that differs, has one of
    /// `statuses` and can open as a file pair. Collapsed folders and name filters are ignored.
    pub fn neighbour(&self, path: &str, forward: bool, statuses: &[Status]) -> Option<String> {
        let at = self.entries.iter().position(|e| e.path == path)?;
        let differs = |e: &&Entry| {
            e.can_open
                && statuses.contains(&e.status)
                && matches!(
                    e.status,
                    Status::Modified | Status::LeftOnly | Status::RightOnly
                )
        };
        let found = if forward {
            self.entries[at + 1..].iter().find(differs)
        } else {
            self.entries[..at].iter().rev().find(differs)
        };
        found.map(|e| e.path.clone())
    }
    /// Rows `[start, start + count)` of the visible tree. Collapsed folders are
    /// given by path so the state survives a rescan.
    pub fn listing(
        &self,
        start: usize,
        count: usize,
        statuses: &[Status],
        collapsed: &[String],
        query: &str,
        found_only: bool,
    ) -> Listing {
        let mut collapsed = collapsed.to_vec();
        collapsed.sort();
        let ids = self.visible_ids(statuses, &collapsed, query.trim(), found_only);
        let rows = ids
            .iter()
            .skip(start)
            .take(count.min(200_000))
            .map(|&i| self.entries[i].clone())
            .collect();
        Listing {
            rows,
            total: ids.len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exclusions_prune_subtrees_and_preserve_paired_metadata() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a");
        let b = root.path().join("b");
        for dir in [&a, &b] {
            fs::create_dir_all(dir.join("src/cache/deep")).unwrap();
            fs::create_dir_all(dir.join("src/keep")).unwrap();
            fs::write(dir.join("src/cache/deep/hidden"), b"hidden").unwrap();
            fs::write(dir.join("src/backup.bak"), b"remove").unwrap();
            fs::write(dir.join("src/keep/shared"), b"x").unwrap();
        }
        fs::write(a.join("src/keep/left"), b"abc").unwrap();
        let filters = Exclusions::compile(&["src/cache".into(), "*.{bak,swp}".into()]).unwrap();
        let diff = FolderDiff::scan(
            &a,
            &b,
            &filters,
            &FolderOptions::default(),
            || false,
            &|_| {},
        )
        .unwrap();
        assert_eq!(diff.summary(1).excluded, 2);
        assert_eq!(diff.entries.len(), 4);
        assert_eq!(diff.summary(1).differences, 3);
        let page = diff.listing(0, 100, &[Status::LeftOnly], &[], "", false);
        assert_eq!(page.total, 3);
        let row = page.rows.last().unwrap();
        assert_eq!(row.path, "src/keep/left");
        assert_eq!(row.left.as_ref().unwrap().size, Some(3));
        assert!(row.right.is_none());
        assert!(row.can_open);
        let root_path = page.rows[0].path.clone();
        assert_eq!(
            diff.listing(0, 100, &[Status::LeftOnly], &[root_path], "", false)
                .total,
            1
        );
        assert_eq!(diff.listing(0, 100, &[], &[], "", false).total, 0);
        assert_eq!(
            diff.listing(1, 1, &[Status::LeftOnly], &[], "", false)
                .rows
                .len(),
            1
        );
        // The query keeps matching rows and their ancestors.
        let found = diff.listing(0, 100, &[Status::LeftOnly], &[], "LEFT", false);
        assert_eq!(
            found
                .rows
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["src", "src/keep", "src/keep/left"]
        );
        assert!(Exclusions::compile(&["[".into()]).is_err());
    }
    #[test]
    fn neighbour_skips_matching_files_and_folders() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a");
        let b = root.path().join("b");
        for dir in [&a, &b] {
            fs::create_dir_all(dir.join("sub")).unwrap();
            fs::write(dir.join("same.txt"), b"same").unwrap();
        }
        fs::write(a.join("1.txt"), b"one").unwrap();
        fs::write(b.join("1.txt"), b"uno").unwrap();
        fs::write(a.join("sub/2.txt"), b"left only").unwrap();
        fs::write(b.join("sub/3.txt"), b"right only").unwrap();
        let none = Exclusions::compile(&[]).unwrap();
        let diff =
            FolderDiff::scan(&a, &b, &none, &FolderOptions::default(), || false, &|_| {}).unwrap();
        let order: Vec<_> = diff.entries.iter().map(|e| e.path.as_str()).collect();
        let first = order.iter().position(|p| *p == "1.txt").unwrap();
        let all = [
            Status::Same,
            Status::Modified,
            Status::LeftOnly,
            Status::RightOnly,
        ];
        let next = diff.neighbour("1.txt", true, &all).unwrap();
        assert!(next.starts_with("sub/"));
        let last = diff.neighbour(&next, true, &all).unwrap();
        assert!(last.starts_with("sub/") && last != next);
        assert_eq!(diff.neighbour(&last, true, &all), None);
        assert_eq!(
            diff.neighbour(&next, false, &all).as_deref(),
            Some(order[first])
        );
        assert_eq!(diff.neighbour("missing", true, &all), None);
        // Hidden statuses are skipped.
        assert_eq!(diff.neighbour("1.txt", true, &[Status::Modified]), None);
    }
    #[test]
    fn nested_binary_links_conflicts_and_empty_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("left");
        let b = tmp.path().join("right");
        for p in [&a, &b] {
            fs::create_dir_all(p.join("nested")).unwrap();
            fs::write(p.join("equal"), b"same").unwrap();
            std::os::unix::fs::symlink(".", p.join("loop")).unwrap();
        }
        fs::write(a.join("nested/x"), b"\0a").unwrap();
        fs::write(b.join("nested/x"), b"\0b").unwrap();
        fs::write(a.join("changed-type"), b"hi").unwrap();
        fs::create_dir(b.join("changed-type")).unwrap();
        fs::create_dir(a.join("empty")).unwrap();
        fs::write(b.join("extra"), b"").unwrap();
        let diff = FolderDiff::scan(
            &a,
            &b,
            &Exclusions::compile(&[]).unwrap(),
            &FolderOptions::default(),
            || false,
            &|_| {},
        )
        .unwrap();
        assert_eq!(diff.summary(1).differences, 5);
        for (path, status) in [
            ("empty", Status::LeftOnly),
            ("extra", Status::RightOnly),
            ("loop", Status::Same),
            ("equal", Status::Same),
            ("nested", Status::Modified),
            ("nested/x", Status::Modified),
            ("changed-type", Status::TypeChanged),
        ] {
            assert!(diff
                .entries
                .iter()
                .any(|e| e.path == path && e.status == status));
        }
        assert!(FolderDiff::scan(
            &a,
            &b,
            &Exclusions::compile(&[]).unwrap(),
            &FolderOptions::default(),
            || true,
            &|_| {}
        )
        .is_err());
    }

    /// Times a real pair: SEAM_BENCH_A=… SEAM_BENCH_B=… cargo test --release bench_folders -- --ignored --nocapture
    #[test]
    #[ignore = "needs SEAM_BENCH_A and SEAM_BENCH_B"]
    fn bench_folders() {
        let (Ok(a), Ok(b)) = (std::env::var("SEAM_BENCH_A"), std::env::var("SEAM_BENCH_B")) else {
            return;
        };
        let started = Instant::now();
        let diff = FolderDiff::scan(
            Path::new(&a),
            Path::new(&b),
            &Exclusions::compile(&[]).unwrap(),
            &FolderOptions::default(),
            || false,
            &|_| {},
        )
        .unwrap();
        let scanned = started.elapsed();
        let started = Instant::now();
        let all = [
            Status::Same,
            Status::Modified,
            Status::LeftOnly,
            Status::RightOnly,
            Status::TypeChanged,
            Status::Error,
        ];
        let total = diff.listing(0, 500, &all, &[], "", false).total;
        let first = started.elapsed();
        let started = Instant::now();
        diff.listing(total / 2, 500, &all, &[], "", false);
        let cached = started.elapsed();
        println!(
            "entries {total}, scan {scanned:?}, first listing {first:?}, cached listing {cached:?}"
        );
    }

    #[test]
    fn options_search_and_sync_plan() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        for d in [&a, &b] {
            fs::create_dir_all(d.join("sub")).unwrap();
        }
        fs::write(a.join("eol.txt"), "one\r\ntwo\r\n").unwrap();
        fs::write(b.join("eol.txt"), "one\ntwo").unwrap();
        fs::write(a.join("ws.txt"), "a  b\n\nc\n").unwrap();
        fs::write(b.join("ws.txt"), "A b\nc\n").unwrap();
        fs::write(a.join("real.txt"), "x\n").unwrap();
        fs::write(b.join("real.txt"), "y\n").unwrap();
        fs::write(a.join("sub/new.txt"), "needle here\n").unwrap();
        fs::create_dir_all(a.join("onlyleft/deep")).unwrap();
        fs::write(a.join("onlyleft/deep/f"), "f").unwrap();
        fs::write(b.join("extra.txt"), "Needle\n").unwrap();
        let none = Exclusions::compile(&[]).unwrap();
        let status =
            |d: &FolderDiff, p: &str| d.entries.iter().find(|e| e.path == p).unwrap().status;
        let plain =
            FolderDiff::scan(&a, &b, &none, &FolderOptions::default(), || false, &|_| {}).unwrap();
        assert!(status(&plain, "eol.txt") == Status::Modified);
        let eol = FolderOptions {
            ignore_eol: true,
            ..Default::default()
        };
        let d = FolderDiff::scan(&a, &b, &none, &eol, || false, &|_| {}).unwrap();
        assert!(status(&d, "eol.txt") == Status::Same);
        assert!(status(&d, "ws.txt") == Status::Modified);
        let loose = FolderOptions {
            whitespace: "ignore".into(),
            ignore_case: true,
            ignore_blank_lines: true,
            ..Default::default()
        };
        let d = FolderDiff::scan(&a, &b, &none, &loose, || false, &|_| {}).unwrap();
        assert!(status(&d, "ws.txt") == Status::Same);
        assert!(status(&d, "real.txt") == Status::Modified);
        assert!(d
            .entries
            .iter()
            .find(|e| e.path == "ws.txt")
            .unwrap()
            .detail
            .is_some());
        // Shallow mode trusts equal size and time without reading.
        fs::write(b.join("real.txt"), "x\n").unwrap();
        fs::write(a.join("real.txt"), "z\n").unwrap();
        let t = fs::metadata(a.join("real.txt")).unwrap();
        keep_mtime(&b.join("real.txt"), &t);
        let shallow = FolderOptions {
            shallow: true,
            ..Default::default()
        };
        let d = FolderDiff::scan(&a, &b, &none, &shallow, || false, &|_| {}).unwrap();
        assert!(status(&d, "real.txt") == Status::Same);

        assert_eq!(plain.search("NEEDLE", false, false).unwrap(), 2);
        assert_eq!(plain.search("NEEDLE", false, true).unwrap(), 0);
        assert_eq!(plain.search("^needle", true, true).unwrap(), 1);
        let all = [
            Status::Same,
            Status::Modified,
            Status::LeftOnly,
            Status::RightOnly,
            Status::TypeChanged,
            Status::Error,
        ];
        plain.search("needle", false, false).unwrap();
        let rows = plain.listing(0, 100, &all, &[], "", true).rows;
        assert_eq!(
            rows.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(),
            ["extra.txt", "sub", "sub/new.txt"]
        );

        let plan = plain.sync_plan(Side::Left, true);
        assert_eq!(plan.create, ["onlyleft", "sub/new.txt"]);
        assert_eq!(plan.overwrite, ["eol.txt", "real.txt", "ws.txt"]);
        assert_eq!(plan.delete, ["extra.txt"]);
        assert!(plain.sync_plan(Side::Left, false).delete.is_empty());
        assert_eq!(plain.sync_plan(Side::Right, false).create, ["extra.txt"]);
    }

    fn keep_mtime(path: &Path, meta: &fs::Metadata) {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        let t = [
            libc::timespec {
                tv_sec: meta.atime(),
                tv_nsec: meta.atime_nsec(),
            },
            libc::timespec {
                tv_sec: meta.mtime(),
                tv_nsec: meta.mtime_nsec(),
            },
        ];
        unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), t.as_ptr(), 0) };
    }
}
