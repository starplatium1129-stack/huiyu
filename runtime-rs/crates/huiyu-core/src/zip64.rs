//! Bounded pure-Rust ZIP / ZIP64 reader and streaming extractor shared across
//! media pack installation, native `sd-cpp` runtime setup, and shared CUDA unpacking.

use crate::error::ApiError;
use flate2::{Crc, bufread::DeflateDecoder};
use std::{
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
};
use tokio_util::sync::CancellationToken;

pub const EOCD_SIG: u32 = 0x0605_4b50;
pub const ZIP64_LOCATOR_SIG: u32 = 0x0706_4b50;
pub const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
pub const CD_SIG: u32 = 0x0201_4b50;
pub const LFH_SIG: u32 = 0x0403_4b50;

#[derive(Clone, Debug)]
pub struct ZipEntry {
    pub name: String,
    pub flags: u16,
    pub method: u16,
    pub crc32: u32,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub local_header_offset: u64,
    pub external_attrs: u32,
}

impl ZipEntry {
    pub fn is_unix_symlink(&self) -> bool {
        ((self.external_attrs >> 16) & 0o170000) == 0o120000
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ZipLimits {
    pub max_files: usize,
    pub max_cd_bytes: u64,
}

#[derive(Debug)]
pub enum ZipError {
    Io(io::Error),
    Invalid(String),
    Cancelled,
}

impl From<io::Error> for ZipError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl ZipError {
    pub fn into_api_error(self, cancel_message: &str) -> ApiError {
        match self {
            Self::Io(error) => ApiError::from(error),
            Self::Invalid(message) => ApiError::new(502, "ARCHIVE_INVALID", message),
            Self::Cancelled => ApiError::new(499, "ABORT_ERR", cancel_message),
        }
    }

    pub fn into_string(self, io_prefix: &str) -> String {
        match self {
            Self::Io(error) => format!("{io_prefix}：{error}"),
            Self::Invalid(message) => message,
            Self::Cancelled => "CANCELLED".into(),
        }
    }
}

pub fn read_u16(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

pub fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

pub fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        b[off],
        b[off + 1],
        b[off + 2],
        b[off + 3],
        b[off + 4],
        b[off + 5],
        b[off + 6],
        b[off + 7],
    ])
}

pub fn crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    for (i, slot) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if (c & 1) != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *slot = c;
    }
    table
}

pub fn crc32_update(table: &[u32; 256], mut crc: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        crc = table[((crc ^ u32::from(b)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc
}

pub fn is_safe_flat_filename(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// Parses EOCD, optional ZIP64 locator/EOCD, and the central directory while
/// rejecting multi-disk archives, encrypted entries, and out-of-bounds offsets.
/// Returns `(entries, central_directory_offset)`.
pub fn read_entries(file: &mut File, limits: ZipLimits) -> Result<(Vec<ZipEntry>, u64), ZipError> {
    let len = file.seek(SeekFrom::End(0))?;
    if len < 22 {
        return Err(ZipError::Invalid("压缩包不完整（小于最小 ZIP 头）".into()));
    }
    let tail_len = len.min(65535 + 22) as usize;
    let tail_start = len - tail_len as u64;
    file.seek(SeekFrom::Start(tail_start))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)?;

    let mut eocd_pos = None;
    for pos in (0..=tail_len - 22).rev() {
        if read_u32(&tail, pos) == EOCD_SIG {
            let comment_len = read_u16(&tail, pos + 20) as usize;
            if pos + 22 + comment_len == tail_len {
                eocd_pos = Some(pos);
                break;
            }
        }
    }
    let eocd_pos = eocd_pos.ok_or_else(|| ZipError::Invalid("无法识别 ZIP 目录结构".into()))?;
    let eocd_file_offset = tail_start + eocd_pos as u64;
    let disk_number = read_u16(&tail, eocd_pos + 4);
    let cd_start_disk = read_u16(&tail, eocd_pos + 6);
    let entries_on_disk = read_u16(&tail, eocd_pos + 8);
    let mut entry_count = u64::from(read_u16(&tail, eocd_pos + 10));
    let mut cd_size = u64::from(read_u32(&tail, eocd_pos + 12));
    let mut cd_offset = u64::from(read_u32(&tail, eocd_pos + 16));

    let needs_zip64 = entry_count == 0xffff
        || entries_on_disk == 0xffff
        || cd_size == 0xffff_ffff
        || cd_offset == 0xffff_ffff
        || disk_number == 0xffff
        || cd_start_disk == 0xffff;
    if needs_zip64 {
        if eocd_file_offset < 20 {
            return Err(ZipError::Invalid("ZIP64 定位器越界".into()));
        }
        let mut loc = [0u8; 20];
        file.seek(SeekFrom::Start(eocd_file_offset - 20))?;
        file.read_exact(&mut loc)?;
        if read_u32(&loc, 0) != ZIP64_LOCATOR_SIG {
            return Err(ZipError::Invalid("缺少有效的 ZIP64 定位器".into()));
        }
        let z64_disk = read_u32(&loc, 4);
        let z64_offset = read_u64(&loc, 8);
        let total_disks = read_u32(&loc, 16);
        if z64_disk != 0 || total_disks > 1 || z64_offset.saturating_add(56) > eocd_file_offset - 20
        {
            return Err(ZipError::Invalid("不支持多卷或越界 ZIP64 压缩包".into()));
        }
        let mut z64 = [0u8; 56];
        file.seek(SeekFrom::Start(z64_offset))?;
        file.read_exact(&mut z64)?;
        if read_u32(&z64, 0) != ZIP64_EOCD_SIG {
            return Err(ZipError::Invalid("ZIP64 目录头签名无效".into()));
        }
        let z64_disk_num = read_u32(&z64, 16);
        let z64_cd_disk = read_u32(&z64, 20);
        let z64_disk_entries = read_u64(&z64, 24);
        entry_count = read_u64(&z64, 32);
        cd_size = read_u64(&z64, 40);
        cd_offset = read_u64(&z64, 48);
        if z64_disk_num != 0 || z64_cd_disk != 0 || z64_disk_entries != entry_count {
            return Err(ZipError::Invalid("不支持多卷 ZIP64 压缩包".into()));
        }
    } else if disk_number != 0 || cd_start_disk != 0 || u64::from(entries_on_disk) != entry_count {
        return Err(ZipError::Invalid("不支持多卷 ZIP 压缩包".into()));
    }

    if entry_count > limits.max_files as u64
        || cd_size > limits.max_cd_bytes
        || cd_offset.saturating_add(cd_size) > eocd_file_offset
    {
        return Err(ZipError::Invalid("ZIP 中央目录超出安全限制或已损坏".into()));
    }
    file.seek(SeekFrom::Start(cd_offset))?;
    let mut cd = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd)?;

    let mut entries = Vec::with_capacity(entry_count as usize);
    let mut cursor = 0usize;
    for _ in 0..entry_count {
        if cursor + 46 > cd.len() || read_u32(&cd, cursor) != CD_SIG {
            return Err(ZipError::Invalid("ZIP 中央目录记录已损坏".into()));
        }
        let flags = read_u16(&cd, cursor + 8);
        if flags & 0x0001 != 0 {
            return Err(ZipError::Invalid("不支持加密的 ZIP 条目".into()));
        }
        let method = read_u16(&cd, cursor + 10);
        let crc32 = read_u32(&cd, cursor + 16);
        let mut compressed_size = u64::from(read_u32(&cd, cursor + 20));
        let mut uncompressed_size = u64::from(read_u32(&cd, cursor + 24));
        let name_len = read_u16(&cd, cursor + 28) as usize;
        let extra_len = read_u16(&cd, cursor + 30) as usize;
        let comment_len = read_u16(&cd, cursor + 32) as usize;
        let entry_disk = read_u16(&cd, cursor + 34);
        if entry_disk != 0 && entry_disk != 0xffff {
            return Err(ZipError::Invalid("不支持多卷 ZIP 条目".into()));
        }
        let external_attrs = read_u32(&cd, cursor + 38);
        let mut local_header_offset = u64::from(read_u32(&cd, cursor + 42));

        let name_start = cursor + 46;
        let extra_start = name_start + name_len;
        let next = extra_start + extra_len + comment_len;
        if next > cd.len() {
            return Err(ZipError::Invalid("ZIP 条目长度越界".into()));
        }
        let name = std::str::from_utf8(&cd[name_start..extra_start])
            .map_err(|_| ZipError::Invalid("ZIP 文件名编码无效".into()))?
            .to_owned();

        let mut ex = extra_start;
        let ex_end = extra_start + extra_len;
        while ex < ex_end {
            if ex + 4 > ex_end {
                return Err(ZipError::Invalid("ZIP Extra Field 已截断".into()));
            }
            let id = read_u16(&cd, ex);
            let sz = read_u16(&cd, ex + 2) as usize;
            let body = ex + 4;
            if body + sz > ex_end {
                return Err(ZipError::Invalid("ZIP Extra Field 已截断".into()));
            }
            if id == 0x0001 {
                let mut pos = body;
                let zip64_end = body + sz;
                if uncompressed_size == 0xffff_ffff {
                    if pos + 8 > zip64_end {
                        return Err(ZipError::Invalid("ZIP64 Extra Field 已截断".into()));
                    }
                    uncompressed_size = read_u64(&cd, pos);
                    pos += 8;
                }
                if compressed_size == 0xffff_ffff {
                    if pos + 8 > zip64_end {
                        return Err(ZipError::Invalid("ZIP64 Extra Field 已截断".into()));
                    }
                    compressed_size = read_u64(&cd, pos);
                    pos += 8;
                }
                if local_header_offset == 0xffff_ffff {
                    if pos + 8 > zip64_end {
                        return Err(ZipError::Invalid("ZIP64 Extra Field 已截断".into()));
                    }
                    local_header_offset = read_u64(&cd, pos);
                }
                break;
            }
            ex = body + sz;
        }
        if uncompressed_size == 0xffff_ffff
            || compressed_size == 0xffff_ffff
            || local_header_offset == 0xffff_ffff
        {
            return Err(ZipError::Invalid("ZIP64 Extra Field 缺失或已截断".into()));
        }
        entries.push(ZipEntry {
            name,
            flags,
            method,
            crc32,
            compressed_size,
            uncompressed_size,
            local_header_offset,
            external_attrs,
        });
        cursor = next;
    }
    Ok((entries, cd_offset))
}

/// Positional read slice over a shared `&File`, enabling concurrent entry
/// decompression from a single opened ZIP archive handle without mutating the
/// caller's logical read sequence.
pub struct PositionedSlice<'a> {
    file: &'a File,
    offset: u64,
    remaining: u64,
}

impl<'a> PositionedSlice<'a> {
    pub fn new(file: &'a File, offset: u64, len: u64) -> Self {
        Self {
            file,
            offset,
            remaining: len,
        }
    }
}

fn read_at_offset(file: &File, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        file.seek_read(buf, offset)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_at(buf, offset)
    }
}

fn read_exact_at(file: &File, mut offset: u64, mut buf: &mut [u8]) -> io::Result<()> {
    while !buf.is_empty() {
        match read_at_offset(file, offset, buf) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "unexpected EOF while reading ZIP data",
                ));
            }
            Ok(n) => {
                offset = offset.saturating_add(n as u64);
                buf = &mut buf[n..];
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

impl Read for PositionedSlice<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 || buf.is_empty() {
            return Ok(0);
        }
        let max_len = (buf.len() as u64).min(self.remaining) as usize;
        let n = read_at_offset(self.file, self.offset, &mut buf[..max_len])?;
        self.offset = self.offset.saturating_add(n as u64);
        self.remaining -= n as u64;
        Ok(n)
    }
}

/// Validates the local file header against the central directory entry using
/// positional reads on `&File` and returns the byte offset of the compressed payload.
pub fn locate_entry_data(
    file: &File,
    entry: &ZipEntry,
    data_limit: u64,
    verify_lfh_metadata: bool,
) -> Result<u64, ZipError> {
    if entry.local_header_offset.saturating_add(30) > data_limit {
        return Err(ZipError::Invalid("ZIP 本地文件头越界".into()));
    }
    let mut lfh = [0u8; 30];
    read_exact_at(file, entry.local_header_offset, &mut lfh)?;
    if read_u32(&lfh, 0) != LFH_SIG {
        return Err(ZipError::Invalid(format!("ZIP 本地文件头损坏：{}", entry.name)));
    }
    let lfh_flags = read_u16(&lfh, 6);
    let lfh_method = read_u16(&lfh, 8);
    if (lfh_flags & 0x0001) != 0 || lfh_method != entry.method {
        return Err(ZipError::Invalid(format!(
            "ZIP 本地文件头与中央目录不一致：{}",
            entry.name
        )));
    }
    if verify_lfh_metadata && (lfh_flags & 0x0008) == 0 && (entry.flags & 0x0008) == 0 {
        let lfh_crc = read_u32(&lfh, 14);
        let lfh_comp = u64::from(read_u32(&lfh, 18));
        let lfh_uncomp = u64::from(read_u32(&lfh, 22));
        if lfh_crc != entry.crc32
            || (lfh_comp != 0xffff_ffff && lfh_comp != entry.compressed_size)
            || (lfh_uncomp != 0xffff_ffff && lfh_uncomp != entry.uncompressed_size)
        {
            return Err(ZipError::Invalid(format!(
                "ZIP 本地文件头元数据不匹配：{}",
                entry.name
            )));
        }
    }
    let data_start = entry
        .local_header_offset
        .checked_add(30 + u64::from(read_u16(&lfh, 26)) + u64::from(read_u16(&lfh, 28)))
        .ok_or_else(|| ZipError::Invalid("ZIP 偏移溢出".into()))?;
    if data_start
        .checked_add(entry.compressed_size)
        .is_none_or(|end| end > data_limit)
        || (entry.method == 0 && entry.compressed_size != entry.uncompressed_size)
    {
        return Err(ZipError::Invalid(format!("ZIP 文件数据区越界：{}", entry.name)));
    }
    Ok(data_start)
}

/// Validates the local file header against the central directory entry and seeks
/// `file` to the start of the compressed payload.
pub fn seek_entry_data(
    file: &mut File,
    entry: &ZipEntry,
    data_limit: u64,
    verify_lfh_metadata: bool,
) -> Result<(), ZipError> {
    let data_start = locate_entry_data(file, entry, data_limit, verify_lfh_metadata)?;
    file.seek(SeekFrom::Start(data_start))?;
    Ok(())
}

fn stream_from_reader<R, F>(
    limited: R,
    entry: &ZipEntry,
    max_bytes: u64,
    buf: &mut [u8],
    cancel: &CancellationToken,
    mut on_chunk: F,
) -> Result<(u64, u32), ZipError>
where
    R: Read,
    F: FnMut(&[u8]) -> io::Result<()>,
{
    let mut reader: Box<dyn Read + '_> = match entry.method {
        0 => Box::new(limited),
        8 => {
            let cap = (entry.compressed_size as usize).clamp(8 * 1024, 256 * 1024);
            Box::new(DeflateDecoder::new(BufReader::with_capacity(cap, limited)))
        }
        other => {
            return Err(ZipError::Invalid(format!(
                "不支持的 ZIP 压缩算法 {other}：{}",
                entry.name
            )));
        }
    };
    let mut crc = Crc::new();
    let mut written = 0u64;
    loop {
        if cancel.is_cancelled() {
            return Err(ZipError::Cancelled);
        }
        let n = reader.read(buf)?;
        if n == 0 {
            break;
        }
        written = written.saturating_add(n as u64);
        if written > max_bytes {
            return Err(ZipError::Invalid(format!(
                "ZIP 条目解压超出声明大小：{}",
                entry.name
            )));
        }
        let chunk = &buf[..n];
        on_chunk(chunk)?;
        crc.update(chunk);
    }
    Ok((written, crc.sum()))
}

/// Streams a stored (`0`) or deflated (`8`) entry already positioned at its data offset,
/// enforcing `max_bytes` and cancellation, and returns `(bytes_written, computed_crc32)`.
pub fn stream_entry<F>(
    file: &mut File,
    entry: &ZipEntry,
    max_bytes: u64,
    _table: &[u32; 256],
    buf: &mut [u8],
    cancel: &CancellationToken,
    on_chunk: F,
) -> Result<(u64, u32), ZipError>
where
    F: FnMut(&[u8]) -> io::Result<()>,
{
    stream_from_reader(
        file.take(entry.compressed_size),
        entry,
        max_bytes,
        buf,
        cancel,
        on_chunk,
    )
}

/// Streams a stored (`0`) or deflated (`8`) entry from `data_start` via positional
/// reads on a shared `&File`, safe to invoke concurrently across worker threads.
pub fn stream_entry_at<F>(
    file: &File,
    data_start: u64,
    entry: &ZipEntry,
    max_bytes: u64,
    buf: &mut [u8],
    cancel: &CancellationToken,
    on_chunk: F,
) -> Result<(u64, u32), ZipError>
where
    F: FnMut(&[u8]) -> io::Result<()>,
{
    stream_from_reader(
        PositionedSlice::new(file, data_start, entry.compressed_size),
        entry,
        max_bytes,
        buf,
        cancel,
        on_chunk,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rayon::prelude::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn locate_and_stream_entry_at_reads_stored_and_deflated_entries_in_parallel() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("sample.zip");
        let expected: Vec<(String, Vec<u8>)> = (0..16)
            .map(|i| {
                let payload = format!("entry-{i}-").repeat(2048 + i * 31).into_bytes();
                (format!("dir/file_{i}.txt"), payload)
            })
            .collect();
        {
            let mut archive = zip::ZipWriter::new(File::create(&zip_path).unwrap());
            for (idx, (name, bytes)) in expected.iter().enumerate() {
                let method = if idx % 2 == 0 {
                    zip::CompressionMethod::Deflated
                } else {
                    zip::CompressionMethod::Stored
                };
                archive
                    .start_file(name, SimpleFileOptions::default().compression_method(method))
                    .unwrap();
                archive.write_all(bytes).unwrap();
            }
            archive.finish().unwrap();
        }

        let mut file = File::open(&zip_path).unwrap();
        let (entries, data_limit) = read_entries(
            &mut file,
            ZipLimits {
                max_files: 64,
                max_cd_bytes: 1024 * 1024,
            },
        )
        .unwrap();
        let cancel = CancellationToken::new();
        let file_ref = &file;

        let extracted: Vec<(String, Vec<u8>, u32)> = entries
            .par_iter()
            .map(|entry| {
                let data_start = locate_entry_data(file_ref, entry, data_limit, true).unwrap();
                let mut buf = vec![0u8; 32 * 1024];
                let mut out = Vec::new();
                let (written, crc) = stream_entry_at(
                    file_ref,
                    data_start,
                    entry,
                    entry.uncompressed_size,
                    &mut buf,
                    &cancel,
                    |chunk| {
                        out.extend_from_slice(chunk);
                        Ok(())
                    },
                )
                .unwrap();
                assert_eq!(written, entry.uncompressed_size);
                assert_eq!(crc, entry.crc32);
                (entry.name.clone(), out, crc)
            })
            .collect();

        assert_eq!(extracted.len(), expected.len());
        for ((name, bytes), (got_name, got_bytes, _)) in expected.iter().zip(extracted.iter()) {
            assert_eq!(name, got_name);
            assert_eq!(bytes, got_bytes);
        }
    }
}
