use std::io::{Cursor, Read};
use unarc_rs::ace::AceArchive;

const LIMIT: u64 = 192 * 1024 * 1024;
const INVALID: u32 = 1;
const PASSWORD: u32 = 2;
const TOO_LARGE: u32 = 3;

// Each call uses a fresh, short-lived wasm instance. Copy entries to JS as they
// become available, without building a second copy of the archive in wasm.
#[link(wasm_import_module = "env")]
extern "C" {
    fn emit(name: *const u8, len: usize, data: *const u8, size: usize, directory: bool);
}

#[no_mangle]
pub extern "C" fn allocate(size: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; size].into_boxed_slice()) as *mut u8
}

/// # Safety
/// The input and password must fit in the buffer returned by allocate.
#[no_mangle]
pub unsafe extern "C" fn decode(
    input: *const u8,
    len: usize,
    pass_len: usize,
    format: u32,
    output_limit: u32,
) -> u32 {
    let limit = LIMIT.min(output_limit as u64);
    let bytes = std::slice::from_raw_parts(input, len);
    let pass = std::slice::from_raw_parts(input.add(len), pass_len);
    if format == 2 {
        return lha(bytes, limit);
    }
    if format == 0 {
        let mut output = Vec::new();
        let mut reader = lz4_flex::frame::FrameDecoder::new(bytes).take(limit + 1);
        if reader.read_to_end(&mut output).is_err() {
            return INVALID;
        }
        if output.len() as u64 > limit {
            return TOO_LARGE;
        }
        emit(input, 0, output.as_ptr(), output.len(), false);
        return 0;
    }
    let Ok(mut archive) = AceArchive::new(Cursor::new(bytes)) else {
        return INVALID;
    };
    if archive.is_multivolume() {
        return INVALID;
    }
    if !pass.is_empty() {
        archive.set_password(String::from_utf8_lossy(pass).into_owned());
    }
    let mut remaining = limit;
    for index in 0..=10000 {
        let header = match archive.get_next_entry() {
            Ok(Some(entry)) => entry,
            Ok(None) => return 0,
            Err(_) => return INVALID,
        };
        if index == 10000 || header.original_size > remaining || header.packed_size > len as u64 {
            return TOO_LARGE;
        }
        let encrypted = header.is_encrypted();
        if encrypted && pass.is_empty() {
            return PASSWORD;
        }
        let data = if header.is_directory() {
            if archive.skip(&header).is_err() {
                return INVALID;
            }
            Vec::new()
        } else {
            match archive.read(&header) {
                Ok(data) if data.len() as u64 == header.original_size => data,
                _ if encrypted => return PASSWORD,
                _ => return INVALID,
            }
        };
        remaining -= data.len() as u64;
        emit(
            header.filename.as_ptr(),
            header.filename.len(),
            data.as_ptr(),
            data.len(),
            header.is_directory(),
        );
    }
    TOO_LARGE
}

// Prefer extended Unicode names (0x44/0x45) over the legacy code-page alias.
fn lha_path(header: &delharc::LhaHeader) -> Vec<u8> {
    let mut path = Vec::new();
    let mut name = header.filename.to_vec();
    for extra in header.iter_extra() {
        match extra {
            [1, data @ ..] => name = data.to_vec(),
            [2, data @ ..] => {
                path = data
                    .iter()
                    .map(|&b| if b == 255 { b'/' } else { b })
                    .collect()
            }
            _ => {}
        }
    }
    for extra in header.iter_extra() {
        if let [kind @ (0x44 | 0x45), data @ ..] = extra {
            let words: Vec<_> = data
                .chunks_exact(2)
                .map(|w| u16::from_le_bytes([w[0], w[1]]))
                .collect();
            let text = String::from_utf16_lossy(&words).replace('\u{ffff}', "/");
            if *kind == 0x44 {
                name = text.into_bytes()
            } else {
                path = text.into_bytes()
            }
        }
    }
    path.extend(name);
    path
}

fn lha(bytes: &[u8], limit: u64) -> u32 {
    let Ok(mut reader) = delharc::LhaDecodeReader::new(Cursor::new(bytes)) else {
        return INVALID;
    };
    let mut remaining = limit;
    for _ in 0..10000 {
        let header = reader.header();
        let path = lha_path(header);
        let directory = header.is_directory();
        let size = header.original_size;
        if size > remaining {
            return TOO_LARGE;
        }
        if header.parse_unix_permissions().is_some_and(|p| p.is_link()) {
            return INVALID;
        }
        let mut data = Vec::new();
        if !directory {
            if !reader.is_decoder_supported()
                || reader
                    .by_ref()
                    .take(size + 1)
                    .read_to_end(&mut data)
                    .is_err()
                || reader.crc_check().is_err()
                || data.len() as u64 != size
            {
                return INVALID;
            }
            remaining -= size;
        }
        unsafe {
            emit(
                path.as_ptr(),
                path.len(),
                data.as_ptr(),
                data.len(),
                directory,
            );
        }
        match reader.seek_next_file() {
            Ok(true) => {}
            Ok(false) => return 0,
            Err(_) => return INVALID,
        }
    }
    TOO_LARGE
}
