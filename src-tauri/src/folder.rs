use crate::exclusions::Exclusions;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashSet},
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
        cancelled: impl Fn() -> bool,
    ) -> Result<Self, String> {
        let mut stack = Vec::new();
        children(Path::new(""), Some(a), Some(b), None, &mut stack)
            .map_err(|e| format!("Cannot list folder: {e}"))?;
        let mut entries = Vec::new();
        let mut excluded = 0;
        let mut buffers = [vec![0; 128 * 1024], vec![0; 128 * 1024]];
        while let Some(node) = stack.pop() {
            if cancelled() {
                return Err("Comparison replaced".into());
            }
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
                        if same_contents(&left, &right, &mut buffers, &cancelled)? {
                            Status::Same
                        } else {
                            Status::Modified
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
    pub fn listing(
        &self,
        start: usize,
        statuses: &[Status],
        collapsed: &HashSet<usize>,
    ) -> Listing {
        // Include the ancestors of a match so nested paths remain navigable across filters.
        let mut visible: Vec<_> = self
            .entries
            .iter()
            .map(|e| statuses.contains(&e.status))
            .collect();
        for e in self.entries.iter().rev() {
            if visible[e.id] {
                if let Some(parent) = e.parent {
                    visible[parent] = true;
                }
            }
        }
        let mut rows = Vec::new();
        let mut total = 0;
        for e in &self.entries {
            if let Some(parent) = e.parent {
                if !visible[parent] || collapsed.contains(&parent) {
                    visible[e.id] = false;
                }
            }
            if visible[e.id] {
                if total >= start && rows.len() < 100 {
                    rows.push(e.clone());
                }
                total += 1;
            }
        }
        Listing { rows, total }
    }
    pub fn page(&self, start: usize, only_changes: bool) -> Vec<Entry> {
        if only_changes {
            self.differences
                .iter()
                .skip(start)
                .take(100)
                .map(|&i| self.entries[i].clone())
                .collect()
        } else {
            self.entries.iter().skip(start).take(100).cloned().collect()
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
        let diff = FolderDiff::scan(&a, &b, &filters, || false).unwrap();
        assert_eq!(diff.summary(1).excluded, 2);
        assert_eq!(diff.entries.len(), 4);
        assert_eq!(diff.summary(1).differences, 3);
        let page = diff.listing(0, &[Status::LeftOnly], &HashSet::new());
        assert_eq!(page.total, 3);
        let row = page.rows.last().unwrap();
        assert_eq!(row.path, "src/keep/left");
        assert_eq!(row.left.as_ref().unwrap().size, Some(3));
        assert!(row.right.is_none());
        assert!(row.can_open);
        let root_id = page.rows[0].id;
        assert_eq!(
            diff.listing(0, &[Status::LeftOnly], &HashSet::from([root_id]))
                .total,
            1
        );
        assert_eq!(diff.listing(0, &[], &HashSet::new()).total, 0);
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
        let diff = FolderDiff::scan(&a, &b, &Exclusions::compile(&[]).unwrap(), || false).unwrap();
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
        assert!(diff.page(5, true).is_empty());
        assert!(FolderDiff::scan(&a, &b, &Exclusions::compile(&[]).unwrap(), || true).is_err());
    }
}
