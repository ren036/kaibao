use super::*;
use input::{u32le, u64le};
use ruzstd::decoding::StreamingDecoder;
use std::io::{BufRead, BufReader, Seek};

pub fn run(job: &mut Job, req: &Request) -> Result<String> {
    let mut format = req.format.clone();
    let mut src = Input::new(&job.root, &req.ids)?;
    match format.as_str() {
        "ZIP" | "DZIP" => {
            dzip::prepare(&mut src, format == "DZIP", req.split == "zip", job)?;
            unzip(job, src, &req.password)?;
        }
        "RED DZIP" => {
            dzip::red(job, src)?;
            format = "DZIP".into()
        }
        "7Z" => seven(job, src, &req.password)?,
        "RAR" => rar(job, src, req)?,
        "分卷合并" => {
            job.plan(src.len)?;
            job.copy(&req.name, false, false, Some(src.len), &mut src)?;
        }
        "TAR" | "GZ" | "XZ" | "BZ2" | "LZ4" | "LZMA" | "ZST" => {
            format = stream(job, src, req)?;
        }
        _ => return Err(Unsupported),
    }
    Ok(format)
}

fn zip_error(err: zip::result::ZipError) -> Failure {
    use zip::result::ZipError as Z;
    match err {
        Z::InvalidPassword | Z::UnsupportedArchive(Z::PASSWORD_REQUIRED) => Password,
        Z::CompressionMethodNotSupported(_) | Z::UnsupportedArchive(_) => Unsupported,
        Z::Io(e) => e.into(),
        _ => Invalid,
    }
}
fn unzip(job: &mut Job, src: Input, password: &str) -> Result<()> {
    let mut zip = zip::ZipArchive::new(BufReader::with_capacity(CHUNK, src)).map_err(zip_error)?;
    if zip.len() > COUNT {
        return Err(Count);
    }
    let mut total = 0u64;
    for i in 0..zip.len() {
        let e = zip.by_index_data(i).map_err(zip_error)?;
        if e.encrypted() && password.is_empty() {
            return Err(Password);
        }
        total = total.checked_add(e.size()).ok_or(Limit)?;
    }
    job.plan(total)?;
    for i in 0..zip.len() {
        let mut f = if password.is_empty() {
            zip.by_index(i)
        } else {
            zip.by_index_decrypt(i, password.as_bytes())
        }
        .map_err(zip_error)?;
        let special = !matches!(
            f.unix_mode().unwrap_or(0) & 0o170000,
            0 | 0o100000 | 0o040000
        );
        let name = f.name().map_err(zip_error)?.into_owned();
        job.copy(&name, f.is_dir(), special, Some(f.size()), &mut f)?;
    }
    Ok(())
}

fn seven_error(e: sevenz_rust2::Error) -> Failure {
    use sevenz_rust2::Error::*;
    match e {
        PasswordRequired | MaybeBadPassword(_) => Password,
        MaxMemLimited { .. } => Memory,
        UnsupportedCompressionMethod(_) | Unsupported(_) => Failure::Unsupported,
        _ => Invalid,
    }
}
fn seven(job: &mut Job, mut src: Input, password: &str) -> Result<()> {
    let header = src.at::<32>(0)?;
    if u64le(&header, 20) > 16 * MIB {
        return Err(Memory);
    }
    src.rewind()?;
    let mut archive =
        sevenz_rust2::ArchiveReader::new(BufReader::with_capacity(CHUNK, src), password.into())
            .map_err(seven_error)?;
    archive.set_thread_count(1);
    let info = archive.archive();
    if info.files.len() > COUNT {
        return Err(Count);
    }
    let mut encrypted = false;
    for block in &info.blocks {
        let mut dictionary = 0u64;
        for coder in &block.coders {
            let props = coder.properties();
            match coder.encoder_method_id() {
                [6, 0xf1, 7, 1] => encrypted = true,
                [3, 1, 1] if props.len() >= 5 => dictionary += u32le(props, 1) as u64,
                [0x21] => {
                    let bits = *props.first().ok_or(Invalid)?;
                    if bits > 40 {
                        return Err(Invalid);
                    }
                    dictionary += (2 | (bits as u64 & 1)) << (bits / 2 + 11);
                }
                _ => {}
            }
        }
        if dictionary > 96 * MIB {
            return Err(Memory);
        }
    }
    if encrypted && password.is_empty() {
        return Err(Password);
    }
    job.plan(
        info.files
            .iter()
            .fold(0u64, |n, f| n.saturating_add(f.size())),
    )?;
    let mut failure = None;
    let result = archive.for_each_entries(|entry, reader| {
        let special = entry.is_anti_item() || entry.windows_attributes() & 0x400 != 0;
        if let Err(e) = job.copy(
            entry.name(),
            entry.is_directory(),
            special,
            Some(entry.size()),
            reader,
        ) {
            failure = Some(if encrypted && e == Invalid {
                Password
            } else {
                e
            });
            return Err(sevenz_rust2::Error::BadTerminatedHeader(0));
        }
        Ok(true)
    });
    if let Some(e) = failure {
        return Err(e);
    }
    result.map_err(seven_error)
}

fn rar_error(e: rars::Error) -> Failure {
    use rars::ErrorKind as R;
    match e.kind() {
        R::PasswordRequired | R::BadPassword => Password,
        R::ResourceLimit => Memory,
        R::UnsupportedFeature | R::UnsupportedFormat => Unsupported,
        _ => Invalid,
    }
}
fn rar(job: &mut Job, src: Input, req: &Request) -> Result<()> {
    let opts = rars::ArchiveReadOptions::with_optional_password(
        (!req.password.is_empty()).then_some(req.password.as_bytes()),
    )
    .with_max_header_count(20004)
    .with_max_header_bytes(16 * MIB)
    .with_max_reader_workspace_bytes(128 * MIB)
    .with_rar50_dictionary_size_limit(96 * MIB)
    .with_rar50_buffered_decode_limit(32 * MIB)
    .with_max_total_output_bytes(LIMIT);
    let mut volumes = vec![];
    if matches!(req.split.as_str(), "part" | "rar") {
        for id in &req.ids {
            job.budget.borrow_mut().check(0, false)?;
            volumes.push(
                rars::ArchiveReader::read_path_with_options(job.root.join(id), opts)
                    .map_err(rar_error)?,
            );
        }
    } else {
        volumes.push(rars::ArchiveReader::read_reader_with_options(src, opts).map_err(rar_error)?);
    }
    let members = rars::volume_members(&volumes).map_err(rar_error)?;
    if members.len() > COUNT {
        return Err(Count);
    }
    let mut total = 0u64;
    for member in &members {
        let m = &member.meta;
        if m.is_split_after {
            return Err(Invalid);
        }
        if m.is_redirection {
            return Err(Unsupported);
        }
        if m.is_encrypted && req.password.is_empty() {
            return Err(Password);
        }
        total = total.checked_add(m.unpacked_size).ok_or(Limit)?;
    }
    job.plan(total)?;
    let mut failure = None;
    let result = rars::extract_volumes_to_with_options(&volumes, opts, |entry| {
        let name = String::from_utf8_lossy(&entry.name);
        match job.open(&name, entry.is_directory, false) {
            Ok(file) => Ok(Box::new(file)),
            Err(e) => {
                failure = Some(e);
                Err(io::Error::other("stopped").into())
            }
        }
    });
    if let Some(e) = failure {
        return Err(e);
    }
    result.map_err(rar_error)
}

// A Zstandard stream can contain several independent frames. Stop only
// when the underlying input ends, even for a frame boundary inside a TAR.
struct ZstdFrames(Option<StreamingDecoder<BufReader<Input>, ruzstd::decoding::FrameDecoder>>);
impl Read for ZstdFrames {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while let Some(frame) = self.0.as_mut() {
            let n = frame.read(buf)?;
            if n != 0 || buf.is_empty() {
                return Ok(n);
            }
            let mut input = self.0.take().unwrap().into_inner();
            if input.fill_buf()?.is_empty() {
                break;
            }
            self.0 = Some(
                StreamingDecoder::new_with_max_window_size(input, 64 * MIB)
                    .map_err(io::Error::other)?,
            );
        }
        Ok(0)
    }
}

fn stream(job: &mut Job, src: Input, req: &Request) -> Result<String> {
    let mut name = req.name.clone();
    let input = BufReader::with_capacity(CHUNK, src);
    let mut reader: Box<dyn Read> = match req.format.as_str() {
        "TAR" => Box::new(input),
        "GZ" => {
            let gz = flate2::read::MultiGzDecoder::new(input);
            if let Some(file) = gz
                .header()
                .and_then(|h| h.filename())
                .and_then(|n| std::str::from_utf8(n).ok())
                .and_then(safe_path)
            {
                name = file
            }
            Box::new(gz)
        }
        "XZ" => Box::new(lzma_rust2::XzReader::new_mem_limit(input, true, 96 * 1024)),
        "LZMA" => Box::new(lzma_rust2::LzmaReader::new_mem_limit(
            input,
            96 * 1024,
            None,
        )?),
        "BZ2" => Box::new(bzip2::read::MultiBzDecoder::new(input)),
        "LZ4" => Box::new(lz4_flex::frame::FrameDecoder::new(input)),
        "ZST" => Box::new(ZstdFrames(Some(
            StreamingDecoder::new_with_max_window_size(input, 64 * MIB).map_err(|_| Invalid)?,
        ))),
        _ => return Err(Unsupported),
    };
    let mut head = Vec::with_capacity(512);
    reader.by_ref().take(512).read_to_end(&mut head)?;
    let tar = head.len() == 512
        && std::str::from_utf8(&head[148..156])
            .ok()
            .and_then(|s| u32::from_str_radix(s.trim_matches([' ', '\0']), 8).ok())
            == Some(
                head[..148]
                    .iter()
                    .chain(&head[156..])
                    .map(|&x| x as u32)
                    .sum::<u32>()
                    + 8 * 32,
            );
    let mut contents = io::Cursor::new(head).chain(reader);
    if tar || req.format == "TAR" {
        let mut archive = tar::Archive::new(&mut contents);
        for entry in archive.entries()? {
            let mut entry = entry?;
            let kind = entry.header().entry_type();
            let name = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
            job.copy(
                &name,
                kind.is_dir(),
                !kind.is_dir() && !kind.is_file(),
                Some(entry.size()),
                &mut entry,
            )?;
        }
        // Drain padding and verify the outer stream's trailer, including CRC.
        let mut padding = 0;
        loop {
            job.budget.borrow_mut().check(0, false)?;
            let n = contents.read(&mut job.buf)?;
            if n == 0 {
                break;
            }
            padding += n;
            if padding > 16 * 1024 * 1024 || job.buf[..n].iter().any(|&x| x != 0) {
                return Err(Invalid);
            }
        }
        if req.format != "TAR" {
            return Ok(format!("TAR.{}", req.format));
        }
    } else {
        job.copy(&name, false, false, None, &mut contents)?;
    }
    Ok(req.format.clone())
}
