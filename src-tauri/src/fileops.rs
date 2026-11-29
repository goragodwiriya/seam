//! Copy and delete operations on entries selected in the folder comparison.
use crate::exclusions::Exclusions;
use gtk::gio::prelude::FileExt;
use serde::Serialize;
use std::{
    ffi::CString,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Component, Path, PathBuf},
};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Number of files, links and folders written or removed.
    pub done: usize,
    /// Relative path and error message of each entry that failed.
    pub failed: Vec<(String, String)>,
}

/// Accepts only plain relative paths, then drops entries nested inside
/// another selected entry so each subtree is handled once.
fn selection(rels: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for rel in rels {
        let path = PathBuf::from(rel);
        if rel.is_empty() || !path.components().all(|c| matches!(c, Component::Normal(_))) {
            return Err(format!("Invalid entry path: {rel}"));
        }
        paths.push(path);
    }
    paths.sort();
    let mut kept: Vec<PathBuf> = Vec::new();
    for path in paths {
        if !kept.iter().any(|k| path.starts_with(k)) {
            kept.push(path);
        }
    }
    Ok(kept)
}

fn root(path: &str) -> Result<PathBuf, String> {
    let root = PathBuf::from(path);
    if !root.is_absolute() || !fs::metadata(&root).map(|m| m.is_dir()).unwrap_or(false) {
        return Err(format!("{path} is not a folder"));
    }
    Ok(root)
}

fn keep_times(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    let c = CString::new(path.as_os_str().as_bytes())?;
    let times = [
        libc::timespec {
            tv_sec: meta.atime(),
            tv_nsec: meta.atime_nsec(),
        },
        libc::timespec {
            tv_sec: meta.mtime(),
            tv_nsec: meta.mtime_nsec(),
        },
    ];
    // SAFETY: `c` is a valid NUL-terminated path and `times` holds two timespecs.
    let rc = unsafe {
        libc::utimensat(
            libc::AT_FDCWD,
            c.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Removes whatever sits at `dst` unless it is a folder that `keep_dir` allows to merge into.
fn clear(dst: &Path, keep_dir: bool) -> io::Result<()> {
    match fs::symlink_metadata(dst) {
        Ok(m) if m.is_dir() && keep_dir => Ok(()),
        Ok(m) if m.is_dir() => fs::remove_dir_all(dst),
        Ok(_) => fs::remove_file(dst),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn copy_tree(src: &Path, dst: &Path, rel: &Path, skip: &Exclusions, report: &mut Report) {
    let result = (|| -> io::Result<()> {
        let meta = fs::symlink_metadata(src)?;
        let kind = meta.file_type();
        if kind.is_dir() {
            clear(dst, true)?;
            fs::create_dir_all(dst)?;
            fs::set_permissions(dst, meta.permissions())?;
            let mut names: Vec<_> = fs::read_dir(src)?
                .map(|e| e.map(|e| e.file_name()))
                .collect::<io::Result<_>>()?;
            names.sort();
            for name in names {
                let child = rel.join(&name);
                if !skip.matches(&child) {
                    copy_tree(&src.join(&name), &dst.join(&name), &child, skip, report);
                }
            }
            keep_times(dst, &meta)?;
        } else if kind.is_symlink() {
            clear(dst, false)?;
            std::os::unix::fs::symlink(fs::read_link(src)?, dst)?;
        } else if kind.is_file() {
            // A symlink or folder at the destination is replaced, never written through.
            clear(dst, false)?;
            fs::copy(src, dst)?;
            keep_times(dst, &meta)?;
        } else {
            return Err(io::Error::other("Special files are not copied"));
        }
        report.done += 1;
        Ok(())
    })();
    if let Err(e) = result {
        report
            .failed
            .push((rel.to_string_lossy().into_owned(), e.to_string()));
    }
}

/// Copies each selected entry from `from` to the same relative path under `to`,
/// overwriting files and merging into existing folders. Excluded names are skipped.
pub fn copy_entries(
    from: &str,
    to: &str,
    rels: &[String],
    exclude: &[String],
) -> Result<Report, String> {
    let (from, to) = (root(from)?, root(to)?);
    let skip = Exclusions::compile(exclude)?;
    let mut report = Report::default();
    for rel in selection(rels)? {
        let (src, dst) = (from.join(&rel), to.join(&rel));
        if let Some(parent) = dst.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                report
                    .failed
                    .push((rel.to_string_lossy().into_owned(), e.to_string()));
                continue;
            }
        }
        copy_tree(&src, &dst, &rel, &skip, &mut report);
    }
    Ok(report)
}

/// Deletes the selected entries under `root`. Without `permanent` they move
/// to the desktop Trash, which fails on file systems that have none.
pub fn delete_entries(root_path: &str, rels: &[String], permanent: bool) -> Result<Report, String> {
    let root = root(root_path)?;
    let mut report = Report::default();
    for rel in selection(rels)? {
        let path = root.join(&rel);
        let result = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => Err(e.to_string()),
            Ok(_) if !permanent => gtk::gio::File::for_path(&path)
                .trash(None::<&gtk::gio::Cancellable>)
                .map_err(|e| e.to_string()),
            Ok(m) if m.is_dir() => fs::remove_dir_all(&path).map_err(|e| e.to_string()),
            Ok(_) => fs::remove_file(&path).map_err(|e| e.to_string()),
        };
        match result {
            Ok(()) => report.done += 1,
            Err(e) => report.failed.push((rel.to_string_lossy().into_owned(), e)),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_trees_links_and_replaces_types() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        fs::create_dir_all(a.join("dir/sub/node_modules")).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::write(a.join("dir/sub/x.txt"), "x").unwrap();
        fs::write(a.join("dir/sub/node_modules/m"), "m").unwrap();
        std::os::unix::fs::symlink("x.txt", a.join("dir/sub/link")).unwrap();
        fs::write(a.join("swap"), "file now").unwrap();
        fs::create_dir_all(b.join("swap/inner")).unwrap();
        fs::create_dir_all(b.join("dir")).unwrap();
        fs::write(b.join("dir/keep"), "kept").unwrap();
        let report = copy_entries(
            a.to_str().unwrap(),
            b.to_str().unwrap(),
            &["dir".into(), "dir/sub/x.txt".into(), "swap".into()],
            &["node_modules".into()],
        )
        .unwrap();
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(fs::read_to_string(b.join("dir/sub/x.txt")).unwrap(), "x");
        assert_eq!(
            fs::read_link(b.join("dir/sub/link")).unwrap(),
            PathBuf::from("x.txt")
        );
        assert!(!b.join("dir/sub/node_modules").exists());
        assert_eq!(fs::read_to_string(b.join("dir/keep")).unwrap(), "kept");
        assert_eq!(fs::read_to_string(b.join("swap")).unwrap(), "file now");
        let (ma, mb) = (
            fs::metadata(a.join("dir/sub/x.txt")).unwrap(),
            fs::metadata(b.join("dir/sub/x.txt")).unwrap(),
        );
        assert_eq!(ma.mtime(), mb.mtime());
    }

    #[test]
    fn deletes_permanently_and_rejects_escapes() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("d/e")).unwrap();
        fs::write(tmp.path().join("f"), "").unwrap();
        let root = tmp.path().to_str().unwrap();
        let report = delete_entries(
            root,
            &["d".into(), "d/e".into(), "f".into(), "gone".into()],
            true,
        )
        .unwrap();
        assert_eq!(report.done, 2);
        assert!(!tmp.path().join("d").exists() && !tmp.path().join("f").exists());
        assert!(delete_entries(root, &["../x".into()], true).is_err());
        assert!(delete_entries(root, &["/etc".into()], true).is_err());
    }
}
