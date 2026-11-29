//! Comparing a working file or folder with a Git revision. The revision is
//! extracted into a private temporary folder and compared like any other path.
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime},
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRef {
    pub name: String,
    /// "branch", "remote", "tag" or "commit".
    pub kind: &'static str,
    pub label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub root: String,
    /// The path relative to the repository root ("" for the root itself).
    pub rel: String,
    pub branch: String,
    pub refs: Vec<GitRef>,
}

fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot run git: {e}"))?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}
fn text(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// Repository root and the path inside it.
fn locate(path: &str) -> Result<(PathBuf, String), String> {
    let full = fs::canonicalize(path).map_err(|e| format!("{path}: {e}"))?;
    let dir = if full.is_dir() {
        full.clone()
    } else {
        full.parent().unwrap_or(Path::new("/")).to_path_buf()
    };
    let root = PathBuf::from(text(
        git(&dir, &["rev-parse", "--show-toplevel"])
            .map_err(|_| format!("{path} is not inside a Git repository"))?,
    ));
    let root = fs::canonicalize(&root).unwrap_or(root);
    let rel = full
        .strip_prefix(&root)
        .map_err(|_| "Path is outside the repository".to_string())?
        .to_string_lossy()
        .into_owned();
    Ok((root, rel))
}

pub fn info(path: &str) -> Result<GitInfo, String> {
    let (root, rel) = locate(path)?;
    let branch = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .map(text)
        .unwrap_or_default();
    let mut refs = vec![GitRef {
        name: "HEAD".into(),
        kind: "branch",
        label: format!("HEAD ({branch})"),
    }];
    let listed = git(
        &root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .map(text)
    .unwrap_or_default();
    for full in listed.lines().take(200) {
        let (kind, name) = if let Some(n) = full.strip_prefix("refs/heads/") {
            ("branch", n)
        } else if let Some(n) = full.strip_prefix("refs/remotes/") {
            ("remote", n)
        } else if let Some(n) = full.strip_prefix("refs/tags/") {
            ("tag", n)
        } else {
            continue;
        };
        if name.ends_with("/HEAD") {
            continue;
        }
        refs.push(GitRef {
            name: name.into(),
            kind,
            label: name.into(),
        });
    }
    let pathspec = if rel.is_empty() {
        ".".to_string()
    } else {
        rel.clone()
    };
    let log = git(
        &root,
        &[
            "log",
            "-n",
            "30",
            "--format=%h%x09%ar%x09%s",
            "--",
            &pathspec,
        ],
    )
    .map(text)
    .unwrap_or_default();
    for line in log.lines() {
        let mut parts = line.splitn(3, '\t');
        let (Some(hash), Some(when), Some(subject)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        refs.push(GitRef {
            name: hash.into(),
            kind: "commit",
            label: format!("{hash} · {when} · {subject}"),
        });
    }
    Ok(GitInfo {
        root: root.to_string_lossy().into_owned(),
        rel,
        branch,
        refs,
    })
}

fn cache_dir() -> PathBuf {
    // SAFETY: getuid has no preconditions.
    std::env::temp_dir().join(format!("seam-git-{}", unsafe { libc::getuid() }))
}

/// Removes snapshots older than a day. Only Seam's own cache folder is touched.
pub fn prune_snapshots() {
    let Ok(entries) = fs::read_dir(cache_dir()) else {
        return;
    };
    let limit = SystemTime::now() - Duration::from_secs(24 * 3600);
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t < limit);
        if old && entry.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// Extracts `path` as it is in `reference` and returns where it was written.
/// A file that does not exist in that revision gives a path that does not
/// exist, so it opens as an empty side.
pub fn snapshot(path: &str, reference: &str) -> Result<String, String> {
    if reference.is_empty() || reference.starts_with('-') || reference.contains(['\0', '\n']) {
        return Err("Invalid revision".into());
    }
    let (root, rel) = locate(path)?;
    let commit = text(
        git(
            &root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{reference}^{{commit}}"),
            ],
        )
        .map_err(|_| format!("Unknown revision {reference}"))?,
    );
    let label: String = reference
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dest = cache_dir().join(format!(
        "{label}-{}-{stamp}",
        &commit[..commit.len().min(12)]
    ));
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let target = if rel.is_empty() {
        dest.clone()
    } else {
        dest.join(&rel)
    };
    if Path::new(path).is_dir() {
        let pathspec = if rel.is_empty() {
            ".".to_string()
        } else {
            rel.clone()
        };
        let archive = git(
            &root,
            &["archive", "--format=tar", &commit, "--", &pathspec],
        )
        .map_err(|e| format!("{reference}: {e}"))?;
        let mut tar = Command::new("tar")
            .arg("-x")
            .arg("-C")
            .arg(&dest)
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot run tar: {e}"))?;
        tar.stdin
            .take()
            .ok_or("tar has no input")?
            .write_all(&archive)
            .map_err(|e| e.to_string())?;
        let done = tar.wait_with_output().map_err(|e| e.to_string())?;
        if !done.status.success() {
            return Err(String::from_utf8_lossy(&done.stderr).trim().to_string());
        }
        fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    } else {
        match git(&root, &["show", &format!("{commit}:{rel}")]) {
            Ok(bytes) => {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::write(&target, bytes).map_err(|e| e.to_string())?;
            }
            // Not in that revision: leave the path absent.
            Err(e) if e.contains("does not exist") || e.contains("exists on disk") => {}
            Err(e) => return Err(e),
        }
    }
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_files_and_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path();
        let run = |args: &[&str]| {
            assert!(
                Command::new("git")
                    .arg("-C")
                    .arg(repo)
                    .args(args)
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "{args:?}"
            );
        };
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.email", "t@example.invalid"]);
        run(&["config", "user.name", "t"]);
        fs::create_dir_all(repo.join("d")).unwrap();
        fs::write(repo.join("d/a.txt"), "old\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-q", "-m", "first"]);
        fs::write(repo.join("d/a.txt"), "new\n").unwrap();
        fs::write(repo.join("d/b.txt"), "untracked\n").unwrap();
        let file = repo.join("d/a.txt");
        let i = info(file.to_str().unwrap()).unwrap();
        assert_eq!(i.rel, "d/a.txt");
        assert_eq!(i.branch, "main");
        assert!(i.refs.iter().any(|r| r.kind == "commit"));
        let snap = snapshot(file.to_str().unwrap(), "HEAD").unwrap();
        assert_eq!(fs::read_to_string(&snap).unwrap(), "old\n");
        let missing = snapshot(repo.join("d/b.txt").to_str().unwrap(), "HEAD").unwrap();
        assert!(!Path::new(&missing).exists());
        let folder = snapshot(repo.join("d").to_str().unwrap(), "main").unwrap();
        assert_eq!(
            fs::read_to_string(Path::new(&folder).join("a.txt")).unwrap(),
            "old\n"
        );
        assert!(!Path::new(&folder).join("b.txt").exists());
        assert!(snapshot(file.to_str().unwrap(), "--output=x").is_err());
        assert!(snapshot(file.to_str().unwrap(), "nope").is_err());
    }
}
