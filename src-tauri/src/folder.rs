use crate::exclusions::Exclusions;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
    ffi::OsString,
    fs::{self, File, FileType, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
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
        self.size = metadata.is_file().then(|| metadata.len());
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

pub struct FolderDiff {
    entries: Vec<Entry>,
    differences: Vec<usize>,
    errors: usize,
    excluded: usize,
    /// Visible entry ids for the last filter and collapse state, so scrolling
    /// through a large tree does not recompute visibility for every chunk.
    visible: Mutex<Option<(Vec<Status>, Vec<String>, String, Vec<usize>)>>,
}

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

type Outcome = (usize, io::Result<bool>);

/// Compares file pairs on several threads; network shares are latency bound,
/// so overlapping reads helps even on a single disk.
fn compare_all(
    pending: &[(usize, PathBuf, PathBuf)],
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
                        out.push((*index, same_contents(a, b, &mut buffers, cancelled)));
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
                        if size(&entry.left) != size(&entry.right) {
                            Status::Modified
                        } else {
                            // Read later, in parallel with other equal-size pairs.
                            if size(&entry.left) != Some(0) {
                                pending.push((entries.len(), left.clone(), right.clone()));
                            }
                            Status::Same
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
        for (index, result) in compare_all(&pending, &cancelled, &mut throttle)? {
            let entry = &mut entries[index];
            match result {
                Ok(true) => {}
                Ok(false) => entry.status = Status::Modified,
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
                if entries[i].status != Status::Same {
                    if entries[p].status == Status::Same {
                        entries[p].status = Status::Modified;
                    }
                }
            }
        }
        let differences = (0..entries.len())
            .filter(|&i| entries[i].status != Status::Same)
            .collect();
        let errors = entries.iter().filter(|e| e.status == Status::Error).count();
        Ok(Self {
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
    fn visible_ids(&self, statuses: &[Status], collapsed: &[String], query: &str) -> Vec<usize> {
        if let Ok(cache) = self.visible.lock() {
            if let Some((st, co, q, ids)) = cache.as_ref() {
                if st == statuses && co == collapsed && q == query {
                    return ids.clone();
                }
            }
        }
        let closed: HashSet<&str> = collapsed.iter().map(String::as_str).collect();
        // Include the ancestors of a match so nested paths remain navigable across filters.
        // A name query matches case-insensitively anywhere in the relative path.
        let needle = query.to_lowercase();
        let mut visible: Vec<_> = self
            .entries
            .iter()
            .map(|e| {
                statuses.contains(&e.status)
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
            *cache = Some((statuses.to_vec(), collapsed.to_vec(), query.to_owned(), ids.clone()));
        }
        ids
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
    ) -> Listing {
        let mut collapsed = collapsed.to_vec();
        collapsed.sort();
        let ids = self.visible_ids(statuses, &collapsed, query.trim());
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
        let diff = FolderDiff::scan(&a, &b, &filters, || false, &|_| {}).unwrap();
        assert_eq!(diff.summary(1).excluded, 2);
        assert_eq!(diff.entries.len(), 4);
        assert_eq!(diff.summary(1).differences, 3);
        let page = diff.listing(0, 100, &[Status::LeftOnly], &[], "");
        assert_eq!(page.total, 3);
        let row = page.rows.last().unwrap();
        assert_eq!(row.path, "src/keep/left");
        assert_eq!(row.left.as_ref().unwrap().size, Some(3));
        assert!(row.right.is_none());
        assert!(row.can_open);
        let root_path = page.rows[0].path.clone();
        assert_eq!(diff.listing(0, 100, &[Status::LeftOnly], &[root_path], "").total, 1);
        assert_eq!(diff.listing(0, 100, &[], &[], "").total, 0);
        assert_eq!(diff.listing(1, 1, &[Status::LeftOnly], &[], "").rows.len(), 1);
        // The query keeps matching rows and their ancestors.
        let found = diff.listing(0, 100, &[Status::LeftOnly], &[], "LEFT");
        assert_eq!(found.rows.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), ["src", "src/keep", "src/keep/left"]);
        assert!(Exclusions::compile(&["[".into()]).is_err());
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
        let diff = FolderDiff::scan(&a, &b, &Exclusions::compile(&[]).unwrap(), || false, &|_| {}).unwrap();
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
        assert!(FolderDiff::scan(&a, &b, &Exclusions::compile(&[]).unwrap(), || true, &|_| {}).is_err());
    }

    /// Times a real pair: SEAM_BENCH_A=… SEAM_BENCH_B=… cargo test --release bench_folders -- --ignored --nocapture
    #[test]
    #[ignore = "needs SEAM_BENCH_A and SEAM_BENCH_B"]
    fn bench_folders() {
        let (Ok(a), Ok(b)) = (std::env::var("SEAM_BENCH_A"), std::env::var("SEAM_BENCH_B")) else {
            return;
        };
        let started = Instant::now();
        let diff = FolderDiff::scan(Path::new(&a), Path::new(&b), &Exclusions::compile(&[]).unwrap(), || false, &|_| {}).unwrap();
        let scanned = started.elapsed();
        let started = Instant::now();
        let all = [Status::Same, Status::Modified, Status::LeftOnly, Status::RightOnly, Status::TypeChanged, Status::Error];
        let total = diff.listing(0, 500, &all, &[], "").total;
        let first = started.elapsed();
        let started = Instant::now();
        diff.listing(total / 2, 500, &all, &[], "");
        let cached = started.elapsed();
        println!("entries {total}, scan {scanned:?}, first listing {first:?}, cached listing {cached:?}");
    }
}
