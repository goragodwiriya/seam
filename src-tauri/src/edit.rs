//! Whole-file text access for the editable (Meld-style) comparison view.
//! The windowed engine stays read-only; this module loads files that fit
//! comfortably in memory and writes edits back to disk.
use serde::Serialize;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

/// Larger files open in the read-only windowed viewer only.
pub const MAX_EDIT_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub path: String,
    pub text: String,
    pub crlf: bool,
    /// The file does not exist yet; it is shown empty and created on save.
    pub missing: bool,
    /// Modification time in nanoseconds, as a string to keep full precision in JavaScript.
    pub stamp: String,
}

fn stamp(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let time = meta.modified().map_err(|e| e.to_string())?;
    Ok(time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
        .to_string())
}

/// Up to `limit` bytes from the start of a file, for previews.
pub fn read_bytes(path: &str, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let file = fs::File::open(path).map_err(|e| format!("{path}: {e}"))?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Choose a regular file".into());
    }
    let mut out = Vec::new();
    file.take(limit)
        .read_to_end(&mut out)
        .map_err(|e| format!("{path}: {e}"))?;
    Ok(out)
}

/// The current modification stamp, or an empty string when the file is missing.
/// Cheap enough to poll: one stat call, no reading.
pub fn file_stamp(path: &str) -> Result<String, String> {
    match fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("{path}: {e}")),
        Ok(_) => stamp(Path::new(path)),
    }
}

pub fn read_text(path: &str) -> Result<TextFile, String> {
    let meta = match fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TextFile {
                path: path.into(),
                text: String::new(),
                crlf: false,
                missing: true,
                stamp: String::new(),
            })
        }
        other => other.map_err(|e| format!("{path}: {e}"))?,
    };
    if !meta.is_file() {
        return Err("Choose a regular file".into());
    }
    if meta.len() > MAX_EDIT_BYTES {
        return Err(format!(
            "Editing is limited to files up to {} MiB",
            MAX_EDIT_BYTES / 1024 / 1024
        ));
    }
    let before = stamp(Path::new(path))?;
    let bytes = fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err("Binary file detected".into());
    }
    let text =
        String::from_utf8(bytes).map_err(|_| "Only valid UTF-8 text can be edited".to_string())?;
    let crlf_count = text.matches("\r\n").count();
    let lf_count = text.matches('\n').count() - crlf_count;
    Ok(TextFile {
        path: path.into(),
        crlf: crlf_count > lf_count,
        missing: false,
        text,
        stamp: before,
    })
}

/// Writes `text` to `path`. When `expected` is given and the file changed on
/// disk since it was read, the write is refused with a message that starts
/// with `CONFLICT:` so the UI can ask before overwriting. An empty `expected`
/// stamp means the file was missing when read; missing parent folders are created.
pub fn save_text(path: &str, text: &str, expected: Option<&str>) -> Result<String, String> {
    let target: PathBuf = fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    if let Some(expected) = expected {
        let current = if target.exists() {
            stamp(&target)?
        } else {
            String::new()
        };
        if current != expected && (!current.is_empty() || expected.is_empty()) {
            return Err(format!(
                "CONFLICT:{} changed on disk since it was opened.",
                path
            ));
        }
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let permissions = fs::metadata(&target).ok().map(|m| m.permissions());
    let atomic = (|| -> std::io::Result<()> {
        let dir = target.parent().unwrap_or(Path::new("."));
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(text.as_bytes())?;
        tmp.as_file().sync_all()?;
        if let Some(p) = &permissions {
            fs::set_permissions(tmp.path(), p.clone())?;
        }
        tmp.persist(&target).map_err(|e| e.error)?;
        Ok(())
    })();
    if atomic.is_err() {
        // A directory without write access still allows rewriting a writable file in place.
        fs::write(&target, text.as_bytes()).map_err(|e| format!("{path}: {e}"))?;
    }
    stamp(&target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.txt");
        fs::write(&file, "one\r\ntwo\r\n").unwrap();
        let path = file.to_str().unwrap();
        let read = read_text(path).unwrap();
        assert!(read.crlf);
        let stamp = save_text(path, "one\r\n2\r\n", Some(&read.stamp)).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "one\r\n2\r\n");
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&file, "external").unwrap();
        let err = save_text(path, "mine", Some(&stamp)).unwrap_err();
        assert!(err.starts_with("CONFLICT:"));
        save_text(path, "mine", None).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "mine");
    }

    #[test]
    fn missing_file_is_created_with_parents() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("new/deeper/c.txt");
        let path = file.to_str().unwrap();
        let read = read_text(path).unwrap();
        assert!(read.missing && read.text.is_empty() && read.stamp.is_empty());
        save_text(path, "hello", Some("")).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "hello");
        // Someone else created it in the meantime: ask first.
        assert!(save_text(path, "again", Some(""))
            .unwrap_err()
            .starts_with("CONFLICT:"));
    }

    #[test]
    fn rejects_binary_and_invalid_utf8() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("b.bin");
        fs::write(&file, [0x66, 0, 0x67]).unwrap();
        assert!(read_text(file.to_str().unwrap()).is_err());
        fs::write(&file, [0xff, 0xfe, 0x41]).unwrap();
        assert!(read_text(file.to_str().unwrap()).is_err());
    }
}
