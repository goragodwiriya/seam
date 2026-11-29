use crate::file::{normalize, FileInfo, IndexedFile};
use regex::bytes::Regex;
use serde::{Deserialize, Serialize};
use similar::{capture_diff_slices_deadline, Algorithm, DiffTag};
use std::{
    collections::HashMap,
    path::Path,
    time::{Duration, Instant},
};

pub const WINDOW_ROWS: usize = 256;
const LINE_BYTES: usize = 2048;
const OVERVIEW_BINS: usize = 160;

#[derive(Default, Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Whitespace {
    #[default]
    Exact,
    Trim,
    Ignore,
}

#[derive(Clone, Default, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffOptions {
    pub whitespace: Whitespace,
    pub ignore_case: bool,
    pub ignore_cr: bool,
    pub exclude_regex: String,
    /// Lines that are empty or only whitespace take no part in the comparison.
    #[serde(default)]
    pub ignore_blank_lines: bool,
}

#[derive(Clone, Copy)]
struct Run {
    row: usize,
    a: usize,
    b: usize,
    left: usize,
    right: usize,
    changed: bool,
}
impl Run {
    fn len(self) -> usize {
        self.left.max(self.right)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub session: u64,
    pub left: FileInfo,
    pub right: FileInfo,
    pub rows: usize,
    pub additions: usize,
    pub deletions: usize,
    pub changes: usize,
    pub overview: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub number: usize,
    pub row: usize,
    pub text: String,
    pub changed: bool,
    pub clipped: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub byte_offset: usize,
    pub max_line_bytes: usize,
    pub start: usize,
    pub end: usize,
    pub left: Vec<Line>,
    pub right: Vec<Line>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    pub byte_offset: usize,
    pub index: usize,
    pub row: usize,
    pub old_start: usize,
    pub new_start: usize,
    pub deletions: usize,
    pub additions: usize,
}

pub struct FileDiffService {
    left: IndexedFile,
    right: IndexedFile,
    options: DiffOptions,
    runs: Vec<Run>,
    changes: Vec<usize>,
    rows: usize,
    deletions: usize,
    additions: usize,
    overview: Vec<u8>,
}
impl FileDiffService {
    pub fn compute(path_a: &str, path_b: &str, options: DiffOptions) -> Result<Self, String> {
        if !options.exclude_regex.is_empty() {
            Regex::new(&options.exclude_regex).map_err(|e| format!("Invalid line filter: {e}"))?;
        }
        let pattern = match (options.exclude_regex.is_empty(), options.ignore_blank_lines) {
            (true, false) => None,
            (true, true) => Some(r"^\s*$".to_string()),
            (false, false) => Some(options.exclude_regex.clone()),
            (false, true) => Some(format!(r"(?:{})|^\s*$", options.exclude_regex)),
        };
        let filter = pattern
            .map(|p| Regex::new(&p).map_err(|e| format!("Invalid line filter: {e}")))
            .transpose()?;
        let open = |path: &str| {
            IndexedFile::open(Path::new(path), filter.as_ref()).map_err(|e| format!("{path}: {e}"))
        };
        let left = open(path_a)?;
        let right = open(path_b)?;
        let mut diff = Self {
            left,
            right,
            options,
            runs: vec![],
            changes: vec![],
            rows: 0,
            additions: 0,
            deletions: 0,
            overview: vec![],
        };
        diff.align();
        Ok(diff)
    }
    fn push(&mut self, a: usize, b: usize, left: usize, right: usize, changed: bool) {
        let run = Run {
            row: self.rows,
            a,
            b,
            left,
            right,
            changed,
        };
        if run.len() == 0 {
            return;
        }
        if changed {
            self.changes.push(self.runs.len());
            self.additions += right;
            self.deletions += left;
        }
        self.rows += run.len();
        self.runs.push(run);
    }
    fn align(&mut self) {
        let (a, b) = (self.left.len(), self.right.len());
        let min = a.min(b);
        let (mut a_scan, mut b_scan) = (0, 0);
        let mut prefix = 0;
        while prefix < min
            && self.left.key(prefix, &self.options) == self.right.key(prefix, &self.options)
        {
            prefix += 1;
            if prefix % 4096 == 0 {
                self.left.release_traversed(&mut a_scan, prefix);
                self.right.release_traversed(&mut b_scan, prefix);
            }
        }
        a_scan = self.left.info.bytes / crate::file::BLOCK * crate::file::BLOCK;
        b_scan = self.right.info.bytes / crate::file::BLOCK * crate::file::BLOCK;
        let mut suffix = 0;
        while suffix < min - prefix
            && self.left.key(a - 1 - suffix, &self.options)
                == self.right.key(b - 1 - suffix, &self.options)
        {
            suffix += 1;
            if suffix % 4096 == 0 {
                self.left.release_traversed(&mut a_scan, a - suffix);
                self.right.release_traversed(&mut b_scan, b - suffix);
            }
        }
        self.push(0, 0, prefix, prefix, false);
        if prefix + suffix < a.max(b) {
            // Intern verified byte slices. Hash collisions are resolved by equality.
            let mut ids = HashMap::new();
            let mut intern = |key| {
                let next = ids.len();
                *ids.entry(key).or_insert(next)
            };
            let l: Vec<_> = (prefix..a - suffix)
                .map(|i| intern(self.left.key(i, &self.options)))
                .collect();
            let r: Vec<_> = (prefix..b - suffix)
                .map(|i| intern(self.right.key(i, &self.options)))
                .collect();
            drop(ids);
            let ops = capture_diff_slices_deadline(
                Algorithm::Myers,
                &l,
                &r,
                Some(Instant::now() + Duration::from_secs(5)),
            );
            for op in ops {
                let (tag, old, new) = op.as_tag_tuple();
                self.push(
                    prefix + old.start,
                    prefix + new.start,
                    old.len(),
                    new.len(),
                    tag != DiffTag::Equal,
                );
            }
        }
        self.push(a - suffix, b - suffix, suffix, suffix, false);
        self.overview = vec![0; self.rows.min(OVERVIEW_BINS)];
        let bins = self.overview.len();
        for &index in &self.changes {
            let run = self.runs[index];
            let first = run.row * bins / self.rows;
            let last = (run.row + run.len() - 1) * bins / self.rows;
            let mask = u8::from(run.left > 0) | (u8::from(run.right > 0) << 1);
            for bin in &mut self.overview[first..=last] {
                *bin |= mask;
            }
        }
    }
    pub fn summary(&self, session: u64) -> Summary {
        Summary {
            session,
            left: self.left.info.clone(),
            right: self.right.info.clone(),
            rows: self.rows,
            additions: self.additions,
            deletions: self.deletions,
            changes: self.changes.len(),
            overview: self.overview.clone(),
        }
    }
    pub fn jump(&self, row: usize, forward: bool, inclusive: bool) -> Option<Hunk> {
        let n = self.changes.len();
        if n == 0 {
            return None;
        }
        let index = if forward {
            self.changes.partition_point(|&i| {
                if inclusive {
                    self.runs[i].row < row
                } else {
                    self.runs[i].row <= row
                }
            }) % n
        } else {
            (self.changes.partition_point(|&i| {
                if inclusive {
                    self.runs[i].row <= row
                } else {
                    self.runs[i].row < row
                }
            }) + n
                - 1)
                % n
        };
        let run = self.runs[self.changes[index]];
        let start = |file: &IndexedFile, i| {
            if i == file.len() {
                file.info.lines + 1
            } else {
                file.physical(i) + 1
            }
        };
        // A change deep inside a long line should open the corresponding byte window.
        let mut byte_offset = 0;
        if run.left > 0 && run.right > 0 {
            let (left, _) = self.left.key(run.a, &self.options);
            let (right, _) = self.right.key(run.b, &self.options);
            let common = left.len().min(right.len());
            if left.len().max(right.len()) > LINE_BYTES {
                let block = left[..common]
                    .chunks(LINE_BYTES)
                    .zip(right[..common].chunks(LINE_BYTES))
                    .position(|(a, b)| a != b)
                    .unwrap_or(common / LINE_BYTES);
                let last = (left.len().max(right.len()) - 1) / LINE_BYTES;
                byte_offset = block.min(last) * LINE_BYTES;
            }
        }
        Some(Hunk {
            byte_offset,
            index,
            row: run.row,
            old_start: start(&self.left, run.a),
            new_start: start(&self.right, run.b),
            deletions: run.left,
            additions: run.right,
        })
    }
    pub fn window(&self, start: usize, count: usize, byte_offset: usize) -> Window {
        let start = start.min(self.rows);
        let end = (start + count.clamp(1, WINDOW_ROWS)).min(self.rows);
        let mut result = Window {
            byte_offset,
            max_line_bytes: 0,
            start,
            end,
            left: vec![],
            right: vec![],
        };
        let first = self
            .runs
            .partition_point(|run| run.row + run.len() <= start);
        for run in &self.runs[first..] {
            if run.row >= end {
                break;
            }
            for row in start.max(run.row)..end.min(run.row + run.len()) {
                let offset = row - run.row;
                let ending = |file: &IndexedFile, i| file.line(file.physical(i)).1;
                let show_ending = run.changed && offset < run.left && offset < run.right && {
                    let a = ending(&self.left, run.a + offset);
                    let b = ending(&self.right, run.b + offset);
                    a != b
                        && (!self.options.ignore_cr
                            || a == crate::file::Ending::None
                            || b == crate::file::Ending::None)
                };
                let mut line = |file: &IndexedFile, i| {
                    let physical = file.physical(i);
                    let (raw, eol) = file.line(physical);
                    let normalized = normalize(raw, &self.options);
                    let body = normalized.as_ref();
                    result.max_line_bytes = result.max_line_bytes.max(body.len());
                    let boundary = |offset: usize| {
                        let limit = offset.min(body.len());
                        let mut at = limit;
                        while at < body.len()
                            && at > 0
                            && (body[at] & 0xc0) == 0x80
                            && limit - at < 3
                        {
                            at -= 1;
                        }
                        at
                    };
                    let from = boundary(byte_offset);
                    let to = boundary(byte_offset.saturating_add(LINE_BYTES));
                    let clipped = from > 0 || to < body.len();
                    let mut text = String::from_utf8_lossy(&body[from..to]).replace('\r', "␍");
                    if byte_offset == 0 && to < body.len() {
                        text.push_str(" …");
                    }
                    if raw.is_empty() && run.changed {
                        text.push('↵');
                    }
                    if show_ending {
                        text.push_str(&format!(" ⟨{}⟩", eol.label()));
                    }
                    Line {
                        number: physical + 1,
                        row,
                        text,
                        clipped,
                        changed: run.changed,
                    }
                };
                if offset < run.left {
                    result.left.push(line(&self.left, run.a + offset));
                }
                if offset < run.right {
                    result.right.push(line(&self.right, run.b + offset));
                }
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        io::{BufWriter, Write},
    };
    use tempfile::tempdir;

    fn pair(a: &[u8], b: &[u8], opts: DiffOptions) -> Result<FileDiffService, String> {
        let dir = tempdir().unwrap();
        let (l, r) = (dir.path().join("a"), dir.path().join("b"));
        fs::write(&l, a).unwrap();
        fs::write(&r, b).unwrap();
        FileDiffService::compute(l.to_str().unwrap(), r.to_str().unwrap(), opts)
    }
    #[test]
    fn empty_binary_and_invalid_utf8() {
        let s = pair(b"", b"", DiffOptions::default()).unwrap();
        assert_eq!(s.rows, 0);
        assert!(s.jump(0, true, true).is_none());
        assert_eq!(s.window(usize::MAX, 0, 0).end, 0);
        assert!(pair(b"a\0b", b"", DiffOptions::default())
            .err()
            .unwrap()
            .contains("Binary"));
        let s = pair(b"\xff\n", b"\xfe\n", DiffOptions::default()).unwrap();
        assert_eq!(s.left.info.encoding, "UTF-8 (lossy)");
        assert_eq!(s.deletions, 1);
        assert!(s.window(0, 1, 0).left[0].changed);
    }
    #[test]
    fn filters_keep_original_line_numbers_and_final_newline() {
        let opts = DiffOptions {
            whitespace: Whitespace::Trim,
            ignore_case: true,
            ignore_cr: true,
            exclude_regex: "^#".into(),
            ignore_blank_lines: false,
        };
        let s = pair(
            b"# note\n  ONE \r\n\ntwo",
            b"one\n# skip\n\ntwo\n",
            opts.clone(),
        )
        .unwrap();
        assert_eq!((s.rows, s.deletions, s.additions), (3, 1, 1));
        let w = s.window(0, 9, 0);
        assert_eq!((w.left[0].number, w.right[0].number), (2, 1));
        assert!(w.left[2].text.ends_with("no EOL⟩"));
        // Blank lines drop out too when asked.
        let blank = pair(
            b"a\n\n\nb\n",
            b"a\nb\n",
            DiffOptions {
                ignore_blank_lines: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!((blank.deletions, blank.additions), (0, 0));
        assert!(pair(
            b"",
            b"",
            DiffOptions {
                exclude_regex: "[".into(),
                ..Default::default()
            }
        )
        .is_err());
    }
    #[test]
    fn raw_endings_and_all_whitespace() {
        let s = pair(b"a\r\n", b"a\n", DiffOptions::default()).unwrap();
        assert_eq!(s.additions, 1);
        assert!(s.window(0, 1, 0).left[0].text.contains("CRLF"));
        let s = pair(
            b"a b \n",
            b"ab\n",
            DiffOptions {
                whitespace: Whitespace::Ignore,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(s.changes.len(), 0);
    }
    #[test]
    fn jumps_wrap_and_pages_keep_insertions_aligned() {
        let s = pair(b"a\nb\nc\nd\n", b"a\nx\ny\nc\n", DiffOptions::default()).unwrap();
        assert_eq!((s.additions, s.deletions, s.changes.len()), (2, 2, 2));
        let h = s.jump(0, true, true).unwrap();
        assert_eq!((h.row, h.old_start, h.new_start), (1, 2, 2));
        let last = s.jump(h.row, true, false).unwrap();
        assert_eq!((last.row, last.index), (4, 1));
        assert_eq!(s.jump(last.row, true, false).unwrap().row, h.row);
        assert_eq!(s.jump(h.row, false, false).unwrap().row, last.row);
        let w = s.window(2, 2, 0);
        assert_eq!(w.left.len(), 1);
        assert_eq!(w.left[0].number, 3);
        assert_eq!(w.right[0].text, "y");
    }
    #[test]
    fn bounded_preview_compares_tail_and_survives_source_changes() {
        let dir = tempdir().unwrap();
        let l = dir.path().join("a");
        let r = dir.path().join("b");
        let mut a = vec![b'q'; 100_000];
        fs::write(&l, &a).unwrap();
        a.push(b'z');
        fs::write(&r, a).unwrap();
        let s =
            FileDiffService::compute(l.to_str().unwrap(), r.to_str().unwrap(), Default::default())
                .unwrap();
        fs::write(l, b"").unwrap();
        fs::remove_file(r).unwrap();
        let w = s.window(0, 10, 0);
        assert!(w.left[0].clipped && w.left[0].changed);
        assert!(w.left[0].text.len() < LINE_BYTES + 64);
        assert_eq!(s.deletions, 1);
        let tail = s.window(0, 1, 99_000);
        assert!(tail.right[0].text.ends_with('z'));
        assert_eq!(tail.max_line_bytes, 100_001);
        assert_eq!(
            s.jump(0, true, true).unwrap().byte_offset,
            100_000 / LINE_BYTES * LINE_BYTES
        );
    }
    #[test]
    fn paged_read_caps_requested_rows() {
        let a = b"a\n".repeat(2048);
        let s = pair(&a, &a, Default::default()).unwrap();
        assert_eq!(s.window(600, usize::MAX, 0).end, 856);
        assert_eq!(s.window(2046, 256, 0).left.len(), 2);
    }
    #[test]
    #[ignore = "writes two 1 GiB input files and takes two private snapshots"]
    fn gigabyte_pair() {
        let dir = tempdir().unwrap();
        let l = dir.path().join("left");
        let r = dir.path().join("right");
        let mut line = vec![b'a'; 256];
        line[255] = b'\n';
        let block = line.repeat(4096);
        for path in [&l, &r] {
            let mut out = BufWriter::new(fs::File::create(path).unwrap());
            for _ in 0..1024 {
                out.write_all(&block).unwrap();
            }
            if path == &r {
                out.write_all(b"last\n").unwrap();
            }
            out.flush().unwrap();
        }
        let start = Instant::now();
        let s =
            FileDiffService::compute(l.to_str().unwrap(), r.to_str().unwrap(), Default::default())
                .unwrap();
        assert_eq!((s.rows, s.additions, s.deletions), (4194305, 1, 0));
        let w = s.window(s.rows - 2, 256, 0);
        assert_eq!(w.right.last().unwrap().text, "last");
        eprintln!(
            "1 GiB per side, 4,194,305 aligned rows; compare and final window: {:?}",
            start.elapsed()
        );
    }
}
