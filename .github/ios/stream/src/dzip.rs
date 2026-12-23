use super::*;
use input::{u16le, u32le, u64le};
use std::io::{Seek, SeekFrom};

// Locate the real footer (a UA package may append a 64-byte trailer). For
// spanned ZIP, translate disk-relative central offsets into the virtual file.
pub fn prepare(src: &mut Input, ua: bool, split: bool, job: &Job) -> Result<()> {
    let tail = src.len.min(65535 + 22 + 64);
    if tail < 22 {
        return Err(Invalid);
    }
    let mut buf = vec![0; tail as usize];
    let base = src.len - tail;
    src.seek(SeekFrom::Start(base))?;
    src.read_exact(&mut buf)?;
    let magic = if ua { b"UA" } else { b"PK" };
    let i = (0..=buf.len() - 22)
        .rev()
        .find(|&i| {
            let end = i + 22 + u16le(&buf, i + 20) as usize;
            &buf[i..i + 2] == magic
                && buf[i + 2..i + 4] == [5, 6]
                && (end == buf.len() || end + 64 == buf.len())
        })
        .ok_or(Invalid)?;
    let end = base + i as u64;
    src.len = end + 22 + u16le(&buf, i + 20) as u64;
    let count = u16le(&buf, i + 10);
    let size = u32le(&buf, i + 12);
    let offset = u32le(&buf, i + 16);
    if end >= 20 && src.at::<4>(end - 20)? == *b"PK\x06\x07" {
        if ua || split {
            return Err(Unsupported);
        }
        let ptr = u64le(&src.at::<20>(end - 20)?, 8);
        let z = src.at::<56>(ptr)?;
        if !z.starts_with(b"PK\x06\x06") {
            return Err(Invalid);
        }
        if u64le(&z, 32) > COUNT as u64 {
            return Err(Count);
        }
        if u64le(&z, 40) > 16 * MIB || u64le(&z, 4) > 16 * MIB {
            return Err(Memory);
        }
        return Ok(());
    }
    if count as usize > COUNT {
        return Err(Count);
    }
    if size as u64 > 16 * MIB {
        return Err(Memory);
    }
    if !ua && !split {
        return Ok(());
    }
    let start = src.disk(u16le(&buf, i + 6))? + offset as u64;
    if start + size as u64 != end
        || (!split && (u16le(&buf, i + 4) != 0 || u16le(&buf, i + 8) != count))
    {
        return Err(Invalid);
    }
    let mut edits = vec![];
    if ua {
        edits.push((end, b"PK".to_vec()));
    }
    if split {
        edits.push((end + 4, vec![0; 4]));
        edits.push((end + 8, count.to_le_bytes().to_vec()));
        edits.push((
            end + 16,
            u32::try_from(start)
                .map_err(|_| Unsupported)?
                .to_le_bytes()
                .to_vec(),
        ));
    }
    let mut pos = start;
    for _ in 0..count {
        job.budget.borrow_mut().check(0, false)?;
        let h = src.at::<46>(pos)?;
        if &h[..2] != magic || h[2..4] != [1, 2] {
            return Err(Invalid);
        }
        let local = src.disk(u16le(&h, 34))? + u32le(&h, 42) as u64;
        let l = src.at::<30>(local)?;
        if &l[..2] != magic || l[2..4] != [3, 4] || u16le(&l, 8) != u16le(&h, 10) {
            return Err(Invalid);
        }
        let data_end =
            local + 30 + u16le(&l, 26) as u64 + u16le(&l, 28) as u64 + u32le(&h, 20) as u64;
        if data_end > start {
            return Err(Invalid);
        }
        if ua {
            if (u16le(&h, 8) | u16le(&l, 6)) & 0x2040 != 0 || u32le(&h, 24) == u32::MAX {
                return Err(Unsupported);
            }
            edits.push((local, b"PK".to_vec()));
            edits.push((pos, b"PK".to_vec()));
            if h[8] & 8 != 0 && data_end + 16 <= start && src.at::<4>(data_end)? == *b"UA\x07\x08" {
                edits.push((data_end, b"PK".to_vec()));
            }
        }
        if split {
            edits.push((pos + 34, vec![0; 2]));
            edits.push((
                pos + 42,
                u32::try_from(local)
                    .map_err(|_| Unsupported)?
                    .to_le_bytes()
                    .to_vec(),
            ));
        }
        pos += 46 + u16le(&h, 28) as u64 + u16le(&h, 30) as u64 + u16le(&h, 32) as u64;
    }
    if pos != end {
        return Err(Invalid);
    }
    src.overlay(edits)
}

// REDengine v2 uses independent 64 KiB LZF blocks and a trailing directory.
pub fn red(job: &mut Job, mut src: Input) -> Result<()> {
    let h = src.at::<32>(0)?;
    if &h[..4] != b"DZIP" || u32le(&h, 4) != 2 {
        return Err(Unsupported);
    }
    let count = u32le(&h, 8) as usize;
    if count > COUNT {
        return Err(Count);
    }
    let start = u64le(&h, 16);
    if start < 32 || start > src.len {
        return Err(Invalid);
    }
    src.seek(SeekFrom::Start(start))?;
    let mut checksum = 0xffffffffu64;
    let mut mix = |v: u64| checksum = (checksum ^ v).wrapping_mul(0x100000001b3);
    let mut entries = vec![];
    let mut total = 0u64;
    for _ in 0..count {
        let mut b = [0; 2];
        src.read_exact(&mut b)?;
        let n = u16le(&b, 0) as usize;
        if !(1..=3073).contains(&n) {
            return Err(Invalid);
        }
        let mut name = vec![0; n];
        src.read_exact(&mut name)?;
        if name.pop() != Some(0) || name.contains(&0) {
            return Err(Unsupported);
        }
        for &byte in &name {
            mix(byte as u64)
        }
        if !name.is_empty() {
            mix(name.len() as u64)
        }
        let mut fields = [0; 32];
        src.read_exact(&mut fields)?;
        let [_, size, offset, packed] = [0, 8, 16, 24].map(|at| {
            let v = u64le(&fields, at);
            mix(v);
            v
        });
        if offset < 32 || offset > start || packed > start - offset || packed > u32::MAX as u64 {
            return Err(Invalid);
        }
        total = total.checked_add(size).ok_or(Limit)?;
        entries.push((
            String::from_utf8_lossy(&name).into_owned(),
            size,
            offset,
            packed,
        ));
    }
    if checksum != u64le(&h, 24) {
        return Err(Invalid);
    }
    job.plan(total)?;
    let mut encoded = vec![0; 131072];
    for (name, size, offset, packed) in entries {
        let mut sink = job.open(&name, false, false)?;
        let blocks = size.div_ceil(65536);
        if blocks * 4 > packed {
            return Err(Invalid);
        }
        let mut from = if blocks > 0 {
            u32le(&src.at::<4>(offset)?, 0) as u64
        } else {
            0
        };
        for i in 0..blocks {
            let to = if i + 1 == blocks {
                packed
            } else {
                u32le(&src.at::<4>(offset + 4 * (i + 1))?, 0) as u64
            };
            if from < blocks * 4 || to < from || to > packed || to - from > encoded.len() as u64 {
                return Err(Invalid);
            }
            src.seek(SeekFrom::Start(offset + from))?;
            let data = &mut encoded[..(to - from) as usize];
            src.read_exact(data)?;
            let out = &mut job.buf[..(size - 65536 * i).min(65536) as usize];
            expand(data, out)?;
            sink.write_all(out)?;
            from = to;
        }
    }
    Ok(())
}

fn expand(input: &[u8], out: &mut [u8]) -> Result<()> {
    let mut bytes = input.iter().copied();
    let mut pos = 0usize;
    while let Some(c) = bytes.next() {
        if c < 32 {
            for _ in 0..=c {
                *out.get_mut(pos).ok_or(Invalid)? = bytes.next().ok_or(Invalid)?;
                pos += 1;
            }
        } else {
            let mut len = (c >> 5) as usize;
            if len == 7 {
                len += bytes.next().ok_or(Invalid)? as usize
            }
            let delta = ((c as usize & 31) << 8) + bytes.next().ok_or(Invalid)? as usize + 1;
            if pos < delta || pos + len + 2 > out.len() {
                return Err(Invalid);
            }
            for _ in 0..len + 2 {
                out[pos] = out[pos - delta];
                pos += 1
            }
        }
    }
    if pos != out.len() {
        return Err(Invalid);
    }
    Ok(())
}
