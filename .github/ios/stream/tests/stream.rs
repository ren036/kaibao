use kaibao_stream::{kaibao_extract, kaibao_free};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_void},
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const SOURCE: &str = "1-2-3-4";
const MIB: u64 = 1 << 20;
const SPACE: i64 = 64 << 30;
struct Meter {
    space: i64,
    interrupt: i64,
    done: u64,
}
extern "C" fn tick(ptr: *mut c_void, done: u64, _: u64) -> i64 {
    let m = unsafe { &mut *ptr.cast::<Meter>() };
    m.done = done;
    if done > 0 && m.interrupt < 0 {
        m.interrupt
    } else {
        m.space
    }
}
fn run(root: &Path, format: &str, password: &str, space: i64, interrupt: i64) -> Value {
    let request =
        json!({"ids":[SOURCE],"name":"data","format":format,"split":"","password":password});
    invoke(root, request, space, interrupt)
}
fn invoke(root: &Path, request: Value, space: i64, interrupt: i64) -> Value {
    let mut meter = Meter {
        space,
        interrupt,
        done: 0,
    };
    let req = CString::new(request.to_string()).unwrap();
    let p = CString::new(root.to_str().unwrap()).unwrap();
    unsafe {
        let ptr = kaibao_extract(
            p.as_ptr(),
            req.as_ptr(),
            (&mut meter as *mut Meter).cast(),
            tick,
        );
        let v: Value = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes()).unwrap();
        kaibao_free(ptr);
        if v["error"].is_string() {
            assert_eq!(
                root.read_dir().unwrap().count(),
                request["ids"].as_array().unwrap().len()
            );
        } else if v["skipped"] == 0 {
            assert_eq!(
                meter.done,
                v["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|f| f["size"].as_u64().unwrap())
                    .sum::<u64>()
            );
        }
        v
    }
}

// Generate the payload without ever materializing it in RAM. Only replace the
// three marker fields in this single-entry archive. Leave the payload untouched.
fn ua(root: &Path, len: u64, method: CompressionMethod) {
    let mut z = ZipWriter::new(File::create(root.join(SOURCE)).unwrap());
    z.start_file(
        "视频/片段.MP4",
        SimpleFileOptions::default().compression_method(method),
    )
    .unwrap();
    io::copy(&mut io::repeat(42).take(len), &mut z).unwrap();
    let mid = z.finish().unwrap();
    drop(mid);
    let mut f = File::options()
        .read(true)
        .write(true)
        .open(root.join(SOURCE))
        .unwrap();
    let end = f.seek(SeekFrom::End(-22)).unwrap();
    f.seek(SeekFrom::Start(end + 16)).unwrap();
    let mut b = [0; 4];
    f.read_exact(&mut b).unwrap();
    for off in [0, u32::from_le_bytes(b) as u64, end] {
        f.seek(SeekFrom::Start(off)).unwrap();
        f.write_all(b"UA").unwrap();
    }
    f.seek(SeekFrom::End(0)).unwrap();
    f.write_all(&[0; 64]).unwrap();
}
fn check_ua(len: u64, method: CompressionMethod) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    ua(root, len, method);
    let v = run(root, "DZIP", "", SPACE, 0);
    let entry = &v["files"][0];
    assert_eq!(entry["size"], len, "{v}");
    assert_eq!(entry["media"], ".mp4");
    let mut file = File::open(root.join(format!("{}.mp4", entry["id"].as_str().unwrap()))).unwrap();
    assert_eq!(file.metadata().unwrap().len(), len);
    for pos in [0, len / 2, len - 1] {
        file.seek(SeekFrom::Start(pos)).unwrap();
        let mut b = [0];
        file.read_exact(&mut b).unwrap();
        assert_eq!(b, [42]);
    }
    let mut marker = [0; 2];
    File::open(root.join(SOURCE))
        .unwrap()
        .read_exact(&mut marker)
        .unwrap();
    assert_eq!(&marker, b"UA");
}
#[test]
fn ua_rollback_and_media() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    ua(root, MIB * 2, CompressionMethod::Deflated);
    for (space, interrupt, reason) in [
        (129 << 20, 0, "Storage"),
        (SPACE, -1, "Cancel"),
        (SPACE, -2, "Memory"),
    ] {
        assert_eq!(run(root, "DZIP", "", space, interrupt)["error"], reason);
    }
    let mut f = File::options().write(true).open(root.join(SOURCE)).unwrap();
    f.seek(SeekFrom::Start(58)).unwrap();
    f.write_all(&[0xff; 20]).unwrap();
    assert_eq!(run(root, "DZIP", "", SPACE, 0)["error"], "Invalid");
    check_ua(2 * MIB, CompressionMethod::Deflated);
}
#[test]
fn passwords_and_paths() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut z = ZipWriter::new(File::create(root.join(SOURCE)).unwrap());
    let opt = SimpleFileOptions::default().with_aes_encryption(zip::AesMode::Aes256, "测试");
    for name in ["../outside", "folder/text", "folder/TEXT", "/absolute"] {
        z.start_file(name, opt).unwrap();
        z.write_all(b"yes").unwrap();
    }
    z.finish().unwrap();
    for pass in ["", "bad"] {
        assert_eq!(run(root, "ZIP", pass, SPACE, 0)["error"], "Password")
    }
    let v = run(root, "ZIP", "测试", SPACE, 0);
    assert_eq!(v["skipped"], 3, "{v}");
    assert_eq!(v["files"][0]["path"], "folder/text");
}
#[test]
#[ignore = "writes about 2.2 GiB of temporary test data"]
fn large_ua() {
    check_ua(615_723_827, CompressionMethod::Stored);
    check_ua(1025 * MIB, CompressionMethod::Deflated);
}

#[test]
fn numbered_zip_reads_across_header_and_footer_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut zip = ZipWriter::new(io::Cursor::new(Vec::new()));
    zip.start_file("docs/data", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"123456").unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    let ids: Vec<_> = bytes
        .chunks(13)
        .enumerate()
        .map(|(i, part)| {
            let id = format!("1-2-3-{i}");
            std::fs::write(root.join(&id), part).unwrap();
            id
        })
        .collect();
    let result = invoke(
        root,
        json!({"ids":ids,"name":"docs","format":"ZIP","split":"number","password":""}),
        SPACE,
        0,
    );
    assert_eq!(result["files"][0]["size"], 6, "{result}");
}

#[test]
fn redengine_v2_lzf() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut bytes = vec![0u8; 32];
    bytes[..4].copy_from_slice(b"DZIP");
    bytes[4] = 2;
    bytes[8] = 1;
    bytes[16] = 40;
    bytes.extend([4, 0, 0, 0, 2, b'a', b'b', b'c']);
    bytes.extend([2, 0, b'x', 0]);
    let fields = [0u64, 3, 32, 8];
    let mut checksum = 0xffffffffu64;
    for value in [b'x' as u64, 1].into_iter().chain(fields) {
        checksum = (checksum ^ value).wrapping_mul(0x100000001b3);
    }
    bytes[24..32].copy_from_slice(&checksum.to_le_bytes());
    for field in fields {
        bytes.extend(field.to_le_bytes());
    }
    std::fs::write(root.join(SOURCE), bytes).unwrap();
    let result = run(root, "RED DZIP", "", SPACE, 0);
    assert_eq!(result["format"], "DZIP", "{result}");
    let id = result["files"][0]["id"].as_str().unwrap();
    assert_eq!(std::fs::read(root.join(id)).unwrap(), b"abc");
}
