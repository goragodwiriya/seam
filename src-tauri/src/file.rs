use memmap2::{Mmap, MmapOptions};
use regex::bytes::Regex;
use serde::Serialize;
use std::{
    borrow::Cow,
    fs::OpenOptions,
    io::{self, Read, Seek},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

use crate::engine::{DiffOptions, Whitespace};

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub enum Ending {
    Lf,
    Crlf,
    None,
}

impl Ending {
    pub fn label(self) -> &'static str {
        match self {
            Self::Lf => "LF",
            Self::Crlf => "CRLF",
            Self::None => "no EOL",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub bytes: usize,
    pub lines: usize,
    pub encoding: &'static str,
    pub line_ending: &'static str,
    pub shebang: String,
}

pub const BLOCK: usize = 4 * 1024 * 1024;

fn discard(map: &Mmap, start: usize, end: usize) {
    // SAFETY: the mapping is read-only and backed by an immutable, unlinked
    // snapshot. Refaulted pages contain the same bytes for every reader.
    unsafe {
        let _ = map.unchecked_advise_range(memmap2::UncheckedAdvice::DontNeed, start, end - start);
    }
}

pub struct IndexedFile {
    map: Option<Mmap>,
    starts: Vec<usize>,
    included: Option<Vec<usize>>,
    pub info: FileInfo,
}

impl IndexedFile {
    pub fn open(path: &Path, filter: Option<&Regex>) -> Result<Self, String> {
        let mut source = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .map_err(|e| e.to_string())?;
        let metadata = source.metadata().map_err(|e| e.to_string())?;
        if !metadata.is_file() {
            return Err("Choose a regular file".into());
        }
        let mut prefix = Vec::with_capacity(8192);
        (&mut source)
            .take(8192)
            .read_to_end(&mut prefix)
            .map_err(|e| e.to_string())?;
        if prefix.contains(&0) {
            return Err(
                "Binary file detected (NUL in the first 8 KiB). Text comparison is unavailable."
                    .into(),
            );
        }
        // An unlinked private snapshot remains safe to map if an editor truncates the source.
        source.rewind().map_err(|e| e.to_string())?;
        let mut snapshot = tempfile::tempfile().map_err(|e| e.to_string())?;
        let bytes = io::copy(&mut source, &mut snapshot).map_err(|e| format!("Snapshot: {e}"))?;
        let after = source.metadata().map_err(|e| e.to_string())?;
        if metadata.ctime() != after.ctime()
            || metadata.ctime_nsec() != after.ctime_nsec()
            || bytes != after.len()
        {
            return Err("File changed while opening. Retry the comparison.".into());
        }
        let map = if bytes == 0 {
            None
        } else {
            // SAFETY: only this function owns a writable handle, and it never writes after mapping.
            Some(unsafe { MmapOptions::new().map(&snapshot) }.map_err(|e| e.to_string())?)
        };
        let data = map.as_deref().unwrap_or_default();
        if data[..data.len().min(8192)].contains(&0) {
            return Err("Binary file detected".into());
        }
        let mut starts = Vec::new();
        if !data.is_empty() {
            starts.push(0);
        }
        let (mut lf, mut crlf) = (false, false);
        let mut valid_utf8 = true;
        let mut validated = 0;
        for (index, chunk) in data.chunks(BLOCK).enumerate() {
            let start = index * BLOCK;
            let end = start + chunk.len();
            if valid_utf8 {
                match std::str::from_utf8(&data[validated..end]) {
                    Ok(_) => validated = end,
                    Err(err) if err.error_len().is_none() && end < data.len() => {
                        validated += err.valid_up_to()
                    }
                    Err(_) => valid_utf8 = false,
                }
            }
            for pos in memchr::memchr_iter(b'\n', chunk) {
                let at = start + pos;
                if at > 0 && data[at - 1] == b'\r' {
                    crlf = true;
                } else {
                    lf = true;
                }
                if at + 1 < data.len() {
                    starts.push(at + 1);
                }
            }
            if data.len() > BLOCK {
                if let Some(mapping) = &map {
                    discard(mapping, start, end);
                }
            }
        }
        let info = FileInfo {
            path: path.to_string_lossy().into_owned(),
            bytes: data.len(),
            lines: starts.len(),
            encoding: if valid_utf8 { "UTF-8" } else { "UTF-8 (lossy)" },
            line_ending: match (lf, crlf) {
                (true, true) => "Mixed",
                (true, false) => "LF",
                (false, true) => "CRLF",
                _ => "None",
            },
            shebang: if data.starts_with(b"#!") {
                String::from_utf8_lossy(
                    data[..data.len().min(256)]
                        .split(|b| *b == b'\n')
                        .next()
                        .unwrap_or_default(),
                )
                .into_owned()
            } else {
                String::new()
            },
        };
        let mut file = Self {
            map,
            starts,
            included: None,
            info,
        };
        if let Some(regex) = filter {
            file.included = Some(
                (0..file.starts.len())
                    .filter(|&i| !regex.is_match(file.line(i).0))
                    .collect(),
            );
        }
        Ok(file)
    }
    pub fn len(&self) -> usize {
        self.included.as_ref().map_or(self.starts.len(), Vec::len)
    }
    pub fn physical(&self, i: usize) -> usize {
        self.included.as_ref().map_or(i, |lines| lines[i])
    }
    pub fn release_traversed(&self, previous: &mut usize, next: usize) {
        let byte = if next == self.len() {
            self.info.bytes
        } else {
            self.starts[self.physical(next)]
        };
        let block = byte / BLOCK * BLOCK;
        if block != *previous {
            if let Some(map) = &self.map {
                discard(map, block.min(*previous), block.max(*previous));
            }
            *previous = block;
        }
    }
    pub fn line(&self, i: usize) -> (&[u8], Ending) {
        let data = self.map.as_deref().unwrap_or_default();
        let raw = &data[self.starts[i]..self.starts.get(i + 1).copied().unwrap_or(data.len())];
        if let Some(body) = raw.strip_suffix(b"\r\n") {
            (body, Ending::Crlf)
        } else if let Some(body) = raw.strip_suffix(b"\n") {
            (body, Ending::Lf)
        } else {
            (raw, Ending::None)
        }
    }
    pub fn key(&self, i: usize, options: &DiffOptions) -> (Cow<'_, [u8]>, Ending) {
        let (body, ending) = self.line(self.physical(i));
        (
            normalize(body, options),
            if options.ignore_cr && ending == Ending::Crlf {
                Ending::Lf
            } else {
                ending
            },
        )
    }
}

pub fn normalize<'a>(body: &'a [u8], options: &DiffOptions) -> Cow<'a, [u8]> {
    if options.whitespace == Whitespace::Exact && !options.ignore_case {
        if options.ignore_cr && memchr::memchr(b'\r', body).is_some() {
            return Cow::Owned(body.iter().copied().filter(|c| *c != b'\r').collect());
        }
        return Cow::Borrowed(body);
    }
    let text = String::from_utf8_lossy(body);
    let mut value = match options.whitespace {
        Whitespace::Exact => text.into_owned(),
        Whitespace::Trim => text.trim().to_owned(),
        Whitespace::Ignore => text.chars().filter(|c| !c.is_whitespace()).collect(),
    };
    if options.ignore_cr {
        value.retain(|c| c != '\r');
    }
    if options.ignore_case {
        value = value.to_lowercase();
    }
    Cow::Owned(value.into_bytes())
}
