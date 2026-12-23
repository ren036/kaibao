//! Disk-only extraction. No archive pathname is ever passed to the filesystem.
mod codecs;
mod dzip;
mod input;

use input::Input;
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    collections::HashSet,
    ffi::{CStr, CString, c_char, c_void},
    fs::{self, File},
    io::{self, Read, Write},
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};
use unicode_normalization::UnicodeNormalization;

const MIB: u64 = 1 << 20;
const LIMIT: u64 = 32 * 1024 * MIB;
const RESERVE: u64 = 128 * MIB;
const COUNT: usize = 10_000;
const CHUNK: usize = 128 * 1024;
type Result<T> = std::result::Result<T, Failure>;
type Tick = extern "C" fn(*mut c_void, u64, u64) -> i64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Failure {
    Invalid,
    Unsupported,
    Password,
    Memory,
    Storage,
    Limit,
    Count,
    Cancel,
    Write,
}
use Failure::*;
impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Storage,
            io::ErrorKind::OutOfMemory => Memory,
            _ => Invalid,
        }
    }
}

#[derive(Deserialize)]
struct Request {
    ids: Vec<String>,
    format: String,
    split: String,
    name: String,
    password: String,
}
#[derive(Serialize)]
struct Entry {
    path: String,
    directory: bool,
    size: u64,
    id: String,
    media: String,
}
const MEDIA: &[&str] = &[
    "mp4", "m4v", "webm", "mov", "mp3", "m4a", "aac", "wav", "flac", "ogg", "opus",
];
fn valid_id(id: &str) -> bool {
    let base = if let Some((base, ext)) = id.split_once('.') {
        if !MEDIA.contains(&ext) {
            return false;
        }
        base
    } else {
        id
    };
    let fields = base.split('-');
    fields.clone().count() == 4
        && fields
            .into_iter()
            .all(|x| !x.is_empty() && x.len() <= 10 && x.bytes().all(|b| b.is_ascii_digit()))
}

struct Budget {
    context: *mut c_void,
    tick: Tick,
    last: Option<Instant>,
    space: u64,
    done: u64,
    total: u64,
    failed: Option<Failure>,
}
impl Budget {
    fn check(&mut self, next: u64, force: bool) -> Result<()> {
        if let Some(e) = self.failed {
            return Err(e);
        }
        if self.done.saturating_add(next) > LIMIT || self.total > LIMIT {
            return Err(Limit);
        }
        if force
            || self
                .last
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
        {
            let space = (self.tick)(self.context, self.done, self.total);
            self.space = match space {
                -1 => return Err(Cancel),
                -2 => return Err(Memory),
                n if n < 0 => return Err(Storage),
                n => (n as u64).checked_sub(RESERVE).ok_or(Storage)?,
            };
            self.last = Some(Instant::now());
        }
        if next.max(self.total.saturating_sub(self.done)) > self.space {
            return Err(Storage);
        }
        Ok(())
    }
}

struct Sink {
    file: Option<File>,
    budget: Rc<RefCell<Budget>>,
}
impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = buf.len().min(CHUNK);
        let mut b = self.budget.borrow_mut();
        if let Err(error) = b.check(len as u64, false) {
            b.failed = Some(error);
            return Err(io::Error::other("stopped"));
        }
        if let Some(file) = &mut self.file
            && let Err(e) = file.write_all(&buf[..len])
        {
            b.failed = Some(
                if matches!(
                    e.kind(),
                    io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
                ) {
                    Storage
                } else {
                    Write
                },
            );
            return Err(e);
        }
        b.done += len as u64;
        b.space -= len as u64;
        Ok(len)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Job {
    root: PathBuf,
    files: Vec<Entry>,
    paths: HashSet<String>,
    skipped: usize,
    seen: usize,
    budget: Rc<RefCell<Budget>>,
    published: bool,
    buf: Vec<u8>,
}
impl Drop for Job {
    fn drop(&mut self) {
        if self.published {
            return;
        }
        for entry in &self.files {
            if !entry.directory {
                let _ = fs::remove_file(self.root.join(format!("{}{}", entry.id, entry.media)));
            }
        }
    }
}

fn safe_path(name: &str) -> Option<String> {
    let name = name.replace('\\', "/");
    let path = name.trim_start_matches("./").trim_end_matches('/');
    if path.len() > 3072 || path.encode_utf16().count() > 1024 {
        return None;
    }
    for part in path.split('/') {
        if part.is_empty()
            || part.ends_with([' ', '.'])
            || part.chars().any(|c| c < ' ' || "\x7f<>:\"|?*".contains(c))
        {
            return None;
        }
        let stem = part.split('.').next()?.to_ascii_lowercase();
        if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
            || stem
                .strip_prefix("com")
                .or_else(|| stem.strip_prefix("lpt"))
                .is_some_and(|s| s.chars().count() == 1 && "123456789¹²³".contains(s))
        {
            return None;
        }
    }
    Some(path.to_owned())
}

impl Job {
    fn plan(&self, total: u64) -> Result<()> {
        let mut b = self.budget.borrow_mut();
        b.total = total;
        b.check(0, true)
    }
    fn open(&mut self, name: &str, dir: bool, special: bool) -> Result<Sink> {
        self.seen += 1;
        if self.seen > COUNT {
            return Err(Count);
        }
        let mut sink = Sink {
            file: None,
            budget: self.budget.clone(),
        };
        let path = safe_path(name).filter(|path| {
            !special
                && self
                    .paths
                    .insert(path.nfc().collect::<String>().to_lowercase())
        });
        let Some(path) = path else {
            if !(dir && matches!(name, "." | "./")) {
                self.skipped += 1;
            }
            return Ok(sink);
        };
        let mut entry = Entry {
            path,
            directory: dir,
            size: 0,
            id: String::new(),
            media: String::new(),
        };
        if !dir {
            let random = || getrandom::u32().map_err(|_| Write);
            let [a, b, c, d] = [random()?, random()?, random()?, random()?];
            entry.id = format!("{a}-{b}-{c}-{d}");
            if let Some((_, ext)) = entry.path.rsplit_once('.') {
                let ext = ext.to_ascii_lowercase();
                if MEDIA.contains(&ext.as_str()) {
                    entry.media = format!(".{ext}")
                }
            }
            let file = self.root.join(format!("{}{}", entry.id, entry.media));
            sink.file = Some(File::create_new(file).map_err(|e| {
                if Failure::from(e) == Storage {
                    Storage
                } else {
                    Write
                }
            })?);
        }
        self.files.push(entry);
        Ok(sink)
    }

    fn copy(
        &mut self,
        name: &str,
        dir: bool,
        special: bool,
        size: Option<u64>,
        reader: &mut dyn Read,
    ) -> Result<()> {
        self.budget.borrow_mut().check(size.unwrap_or(0), false)?;
        let mut sink = self.open(name, dir, special)?;
        let mut written = 0;
        loop {
            let n = reader.read(&mut self.buf)?;
            if n == 0 {
                break;
            }
            written += n as u64;
            if size.is_some_and(|s| written > s) {
                return Err(Invalid);
            }
            sink.write_all(&self.buf[..n])?;
        }
        if size.is_some_and(|s| written != s) {
            return Err(Invalid);
        }
        Ok(())
    }
}

fn extract(root: PathBuf, request: Request, context: *mut c_void, tick: Tick) -> Result<String> {
    if request.ids.is_empty()
        || request.ids.len() > COUNT
        || !request.ids.iter().all(|s| valid_id(s))
    {
        return Err(Invalid);
    }
    let mut job = Job {
        root,
        files: vec![],
        skipped: 0,
        seen: 0,
        paths: HashSet::new(),
        published: false,
        buf: vec![0; CHUNK],
        budget: Rc::new(RefCell::new(Budget {
            context,
            tick,
            last: None,
            done: 0,
            total: 0,
            space: 0,
            failed: None,
        })),
    };
    job.plan(0)?;
    let result = codecs::run(&mut job, &request);
    if let Some(e) = job.budget.borrow().failed {
        return Err(e);
    }
    let format = result?;
    let mut bytes = 0;
    for entry in &mut job.files {
        if !entry.directory {
            entry.size = fs::metadata(job.root.join(format!("{}{}", entry.id, entry.media)))?.len();
            bytes += entry.size;
        }
    }
    {
        let mut b = job.budget.borrow_mut();
        if (b.total > 0 && b.done != b.total) || (job.skipped == 0 && b.done != bytes) {
            return Err(Invalid);
        }
        b.check(0, true)?;
    }
    #[derive(Serialize)]
    struct Response<'a> {
        format: String,
        files: &'a [Entry],
        skipped: usize,
    }
    let json = serde_json::to_string(&Response {
        format,
        files: &job.files,
        skipped: job.skipped,
    })
    .map_err(|_| Invalid)?;
    job.published = true; // JS now owns these objects until the catalog is committed.
    Ok(json)
}

/// # Safety
/// Both strings must be valid NUL-terminated UTF-8. Swift retains context and
/// invokes this synchronously, on one worker thread, until the callback returns.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kaibao_extract(
    root: *const c_char,
    json: *const c_char,
    context: *mut c_void,
    tick: Tick,
) -> *mut c_char {
    let result = std::panic::catch_unwind(|| {
        let root = unsafe { CStr::from_ptr(root) }
            .to_str()
            .map_err(|_| Invalid)?;
        let request = serde_json::from_slice(unsafe { CStr::from_ptr(json) }.to_bytes())
            .map_err(|_| Invalid)?;
        extract(root.into(), request, context, tick)
    })
    .unwrap_or(Err(Invalid));
    CString::new(result.unwrap_or_else(|e| format!(r#"{{"error":"{e:?}"}}"#)))
        .unwrap()
        .into_raw()
}

/// # Safety
/// Pass the pointer returned by kaibao_extract exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kaibao_free(p: *mut c_char) {
    drop(unsafe { CString::from_raw(p) })
}
