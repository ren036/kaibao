use super::*;
use std::io::{Seek, SeekFrom};

// A seekable view over numbered volumes. Keep just one descriptor open.
// ZIP/DZIP corrections overlay only validated record fields, never payloads.
pub struct Input {
    parts: Vec<(u64, PathBuf)>,
    current: Option<(usize, File)>,
    pos: u64,
    pub len: u64,
    edits: Vec<(u64, u8)>,
}
impl Input {
    pub fn new(root: &std::path::Path, ids: &[String]) -> Result<Self> {
        let mut parts = vec![];
        let mut len = 0u64;
        for id in ids {
            let path = root.join(id);
            let meta = path.symlink_metadata()?;
            if !meta.is_file() || meta.len() == 0 {
                return Err(Invalid);
            }
            parts.push((len, path));
            len = len.checked_add(meta.len()).ok_or(Invalid)?;
        }
        Ok(Self {
            parts,
            current: None,
            pos: 0,
            len,
            edits: vec![],
        })
    }

    pub fn at<const N: usize>(&mut self, pos: u64) -> Result<[u8; N]> {
        self.seek(SeekFrom::Start(pos))?;
        let mut buf = [0; N];
        self.read_exact(&mut buf)?;
        Ok(buf)
    }
    pub fn disk(&self, index: u16) -> Result<u64> {
        self.parts.get(index as usize).map(|p| p.0).ok_or(Invalid)
    }
    pub fn overlay(&mut self, mut edits: Vec<(u64, Vec<u8>)>) -> Result<()> {
        edits.sort_unstable_by_key(|e| e.0);
        let mut last = 0;
        for (pos, bytes) in edits {
            if pos < last || pos + bytes.len() as u64 > self.len {
                return Err(Invalid);
            }
            last = pos + bytes.len() as u64;
            self.edits.extend((pos..).zip(bytes));
        }
        Ok(())
    }
}
impl Seek for Input {
    fn seek(&mut self, offset: SeekFrom) -> io::Result<u64> {
        let pos = match offset {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(n) => self.len.checked_add_signed(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
        }
        .ok_or(io::ErrorKind::InvalidInput)?;
        if pos != self.pos {
            if let Some((index, file)) = &mut self.current
                && let Some(off) = pos.checked_sub(self.parts[*index].0)
            {
                file.seek(SeekFrom::Start(off))?;
            }
            self.pos = pos;
        }
        Ok(pos)
    }
}
impl Read for Input {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.len || out.is_empty() {
            return Ok(0);
        }
        let index = self.parts.partition_point(|p| p.0 <= self.pos) - 1;
        if self.current.as_ref().is_none_or(|(i, _)| *i != index) {
            let (start, path) = &self.parts[index];
            let mut f = File::open(path)?;
            f.seek(SeekFrom::Start(self.pos - start))?;
            self.current = Some((index, f));
        }
        let limit = out.len().min((self.len - self.pos) as usize);
        let n = self.current.as_mut().unwrap().1.read(&mut out[..limit])?;
        let first = self.edits.partition_point(|e| e.0 < self.pos);
        for &(p, byte) in &self.edits[first..] {
            if p >= self.pos + n as u64 {
                break;
            }
            out[(p - self.pos) as usize] = byte;
        }
        self.pos += n as u64;
        Ok(n)
    }
}

pub fn u16le(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes(b[at..at + 2].try_into().unwrap())
}
pub fn u32le(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}
pub fn u64le(b: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
}
