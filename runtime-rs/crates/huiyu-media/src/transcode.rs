use crate::execution::Output;
use huiyu_core::error::{ApiError, Result};
use serde_json::Value;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio_util::sync::CancellationToken;

mod mp4_probe {
    use super::*;

    const MAX_MOOV_BYTES: usize = 4 * 1024 * 1024;
    const IDENTITY_MATRIX: [u32; 9] = [
        0x0001_0000, 0, 0,
        0, 0x0001_0000, 0,
        0, 0, 0x4000_0000,
    ];

    #[derive(Clone, PartialEq, Eq)]
    pub(super) struct VideoSig {
        pub width: u32,
        pub height: u32,
        pub timescale: u32,
        pub stts_delta: u32,
        pub avcc: Vec<u8>,
        pub colr: Option<Vec<u8>>,
    }

    #[derive(Clone, PartialEq, Eq)]
    pub(super) struct AudioSig {
        pub timescale: u32,
        pub channels: u16,
        pub sample_rate: u32,
        pub esds: Vec<u8>,
    }

    #[derive(Clone, PartialEq, Eq)]
    pub(super) struct Mp4Sig {
        pub video: VideoSig,
        pub audio: Option<AudioSig>,
    }

    fn u16_be(b: &[u8]) -> Option<u16> {
        Some(u16::from_be_bytes(b.get(..2)?.try_into().ok()?))
    }

    fn u32_be(b: &[u8]) -> Option<u32> {
        Some(u32::from_be_bytes(b.get(..4)?.try_into().ok()?))
    }

    /// Zero-allocation ISOBMFF box cursor (back-ported from `blood-runtime/huiyu-media-core`).
    /// Replaces per-level `Vec` allocations with a stack cursor over `&[u8]`.
    struct BoxCursor<'a> {
        rest: &'a [u8],
    }

    impl<'a> BoxCursor<'a> {
        #[inline]
        fn new(buf: &'a [u8]) -> Self {
            Self { rest: buf }
        }

        #[inline]
        fn next_box(&mut self) -> Option<std::result::Result<([u8; 4], &'a [u8]), ()>> {
            if self.rest.is_empty() {
                return None;
            }
            if self.rest.len() < 8 {
                return Some(Err(()));
            }
            let size32 = u32::from_be_bytes([self.rest[0], self.rest[1], self.rest[2], self.rest[3]]);
            let kind = [self.rest[4], self.rest[5], self.rest[6], self.rest[7]];
            let (header, total) = if size32 == 1 {
                if self.rest.len() < 16 {
                    return Some(Err(()));
                }
                let size64 = u64::from_be_bytes([
                    self.rest[8], self.rest[9], self.rest[10], self.rest[11],
                    self.rest[12], self.rest[13], self.rest[14], self.rest[15],
                ]);
                let Ok(total) = usize::try_from(size64) else {
                    return Some(Err(()));
                };
                (16usize, total)
            } else if size32 == 0 {
                (8usize, self.rest.len())
            } else {
                (8usize, size32 as usize)
            };
            if total < header || total > self.rest.len() {
                return Some(Err(()));
            }
            let payload = &self.rest[header..total];
            self.rest = &self.rest[total..];
            Some(Ok((kind, payload)))
        }

        #[inline]
        fn validate_remaining(mut self) -> bool {
            while let Some(res) = self.next_box() {
                if res.is_err() {
                    return false;
                }
            }
            true
        }
    }

    fn parse_tkhd_identity(data: &[u8]) -> bool {
        let Some(&version) = data.first() else {
            return false;
        };
        let matrix_offset = match version {
            0 => 40,
            1 => 52,
            _ => return false,
        };
        let Some(slice) = data.get(matrix_offset..matrix_offset + 36) else {
            return false;
        };
        for (i, &expected) in IDENTITY_MATRIX.iter().enumerate() {
            if u32_be(&slice[i * 4..i * 4 + 4]) != Some(expected) {
                return false;
            }
        }
        true
    }

    fn parse_mdhd_timescale(data: &[u8]) -> Option<u32> {
        let version = *data.first()?;
        let offset = match version {
            0 => 12,
            1 => 20,
            _ => return None,
        };
        let ts = u32_be(data.get(offset..offset + 4)?)?;
        (ts > 0).then_some(ts)
    }

    fn parse_hdlr_type(data: &[u8]) -> Option<[u8; 4]> {
        data.get(8..12)?.try_into().ok()
    }

    fn parse_stts_constant(data: &[u8]) -> Option<u32> {
        if data.len() < 16 {
            return None;
        }
        let count = u32_be(&data[4..8])?;
        if count != 1 {
            return None;
        }
        let delta = u32_be(&data[12..16])?;
        (delta > 0).then_some(delta)
    }

    fn parse_video_stsd(data: &[u8], timescale: u32, stts_delta: u32) -> Option<VideoSig> {
        if data.len() < 8 || u32_be(&data[4..8])? != 1 {
            return None;
        }
        let mut entries = BoxCursor::new(&data[8..]);
        let (kind, entry) = entries.next_box()?.ok()?;
        if !entries.validate_remaining() {
            return None;
        }
        if &kind != b"avc1" || entry.len() < 78 {
            return None;
        }
        let width = u32::from(u16_be(&entry[24..26])?);
        let height = u32::from(u16_be(&entry[26..28])?);
        let mut sub_boxes = BoxCursor::new(&entry[78..]);
        let mut avcc = None;
        let mut colr = None;
        while let Some(sub) = sub_boxes.next_box() {
            let (sub_kind, sub_data) = sub.ok()?;
            match &sub_kind {
                b"avcC" => {
                    // Profiles 66/77/88/100 are strictly 8-bit 4:2:0 (yuv420p).
                    if sub_data.len() < 7 || !matches!(sub_data[1], 66 | 77 | 88 | 100) {
                        return None;
                    }
                    avcc = Some(sub_data);
                }
                b"pasp" => {
                    if sub_data.len() < 8 {
                        return None;
                    }
                    let h = u32_be(&sub_data[0..4])?;
                    let v = u32_be(&sub_data[4..8])?;
                    if h == 0 || v == 0 || h != v {
                        return None;
                    }
                }
                b"colr" => {
                    colr = Some(sub_data);
                }
                _ => {}
            }
        }
        Some(VideoSig {
            width,
            height,
            timescale,
            stts_delta,
            avcc: avcc?.to_vec(),
            colr: colr.map(|c| c.to_vec()),
        })
    }

    fn parse_audio_stsd(data: &[u8], timescale: u32) -> Option<AudioSig> {
        if data.len() < 8 || u32_be(&data[4..8])? != 1 {
            return None;
        }
        let mut entries = BoxCursor::new(&data[8..]);
        let (kind, entry) = entries.next_box()?.ok()?;
        if !entries.validate_remaining() {
            return None;
        }
        if &kind != b"mp4a" || entry.len() < 28 {
            return None;
        }
        let channels = u16_be(&entry[16..18])?;
        let sample_rate = u32_be(&entry[24..28])? >> 16;
        if channels == 0 || sample_rate == 0 {
            return None;
        }
        let mut sub_boxes = BoxCursor::new(&entry[28..]);
        let mut esds = None;
        while let Some(sub) = sub_boxes.next_box() {
            let (k, d) = sub.ok()?;
            if esds.is_none() && &k == b"esds" && !d.is_empty() {
                esds = Some(d);
            }
        }
        Some(AudioSig {
            timescale,
            channels,
            sample_rate,
            esds: esds?.to_vec(),
        })
    }

    fn probe_moov(moov: &[u8]) -> Option<Mp4Sig> {
        let mut moov_boxes = BoxCursor::new(moov);
        let mut video = None;
        let mut audio = None;
        let mut track_count = 0usize;
        while let Some(mb) = moov_boxes.next_box() {
            let (kind, data) = mb.ok()?;
            if &kind == b"mvex" {
                return None;
            }
            if &kind != b"trak" {
                continue;
            }
            track_count += 1;
            if track_count > 2 {
                return None;
            }
            let mut trak_boxes = BoxCursor::new(data);
            let mut tkhd_ok = false;
            let mut mdia_data = None;
            while let Some(tb) = trak_boxes.next_box() {
                let (tk, td) = tb.ok()?;
                match &tk {
                    b"edts" => return None,
                    b"tkhd" => tkhd_ok = parse_tkhd_identity(td),
                    b"mdia" => mdia_data = Some(td),
                    _ => {}
                }
            }
            if !tkhd_ok {
                return None;
            }
            let mut mdia_boxes = BoxCursor::new(mdia_data?);
            let mut timescale = None;
            let mut handler = None;
            let mut minf_data = None;
            while let Some(mdb) = mdia_boxes.next_box() {
                let (mk, md) = mdb.ok()?;
                match &mk {
                    b"mdhd" => timescale = parse_mdhd_timescale(md),
                    b"hdlr" => handler = parse_hdlr_type(md),
                    b"minf" => minf_data = Some(md),
                    _ => {}
                }
            }
            let timescale = timescale?;
            let handler = handler?;
            let mut minf_boxes = BoxCursor::new(minf_data?);
            let mut stbl_data = None;
            while let Some(mfb) = minf_boxes.next_box() {
                let (k, d) = mfb.ok()?;
                if stbl_data.is_none() && &k == b"stbl" {
                    stbl_data = Some(d);
                }
            }
            let mut stbl_boxes = BoxCursor::new(stbl_data?);
            let mut stsd = None;
            let mut stts = None;
            while let Some(stb) = stbl_boxes.next_box() {
                let (sk, sd) = stb.ok()?;
                match &sk {
                    b"stsd" => stsd = Some(sd),
                    b"stts" => stts = Some(sd),
                    _ => {}
                }
            }
            match &handler {
                b"vide" => {
                    if video.is_some() || track_count != 1 {
                        return None;
                    }
                    let delta = parse_stts_constant(stts?)?;
                    video = Some(parse_video_stsd(stsd?, timescale, delta)?);
                }
                b"soun" => {
                    if audio.is_some() || track_count != 2 {
                        return None;
                    }
                    audio = Some(parse_audio_stsd(stsd?, timescale)?);
                }
                _ => return None,
            }
        }
        Some(Mp4Sig {
            video: video?,
            audio,
        })
    }

    pub(super) fn probe(path: &Path) -> Option<Mp4Sig> {
        let mut file = File::open(path).ok()?;
        let file_len = file.metadata().ok()?.len();
        let mut offset = 0u64;
        let mut ftyp_ok = false;
        let mut moov_bytes = None;
        let mut hdr = [0u8; 16];
        while offset + 8 <= file_len {
            file.seek(SeekFrom::Start(offset)).ok()?;
            file.read_exact(&mut hdr[..8]).ok()?;
            let size32 = u32_be(&hdr[0..4])?;
            let kind: [u8; 4] = hdr[4..8].try_into().ok()?;
            let (header_len, box_size) = if size32 == 1 {
                if offset + 16 > file_len {
                    return None;
                }
                file.read_exact(&mut hdr[8..16]).ok()?;
                (16u64, u64::from_be_bytes(hdr[8..16].try_into().ok()?))
            } else if size32 == 0 {
                (8u64, file_len - offset)
            } else {
                (8u64, u64::from(size32))
            };
            if box_size < header_len || offset + box_size > file_len {
                return None;
            }
            let payload_len = (box_size - header_len) as usize;
            if &kind == b"ftyp" {
                if !(4..=4096).contains(&payload_len) {
                    return None;
                }
                let mut brand = [0u8; 4];
                file.read_exact(&mut brand).ok()?;
                if !matches!(
                    &brand,
                    b"isom" | b"mp41" | b"mp42" | b"iso2" | b"avc1" | b"M4V "
                ) {
                    return None;
                }
                ftyp_ok = true;
            } else if &kind == b"moov" {
                if payload_len > MAX_MOOV_BYTES {
                    return None;
                }
                let mut buf = vec![0u8; payload_len];
                file.read_exact(&mut buf).ok()?;
                moov_bytes = Some(buf);
                if ftyp_ok {
                    break;
                }
            }
            offset += box_size;
        }
        if !ftyp_ok {
            return None;
        }
        probe_moov(&moov_bytes?)
    }

    #[cfg(test)]
    pub(super) fn probe_bytes(bytes: &[u8]) -> Option<Mp4Sig> {
        let mut top = BoxCursor::new(bytes);
        let mut ftyp_ok = false;
        let mut moov = None;
        while let Some(tb) = top.next_box() {
            let (kind, data) = tb.ok()?;
            if &kind == b"ftyp" {
                if !(4..=4096).contains(&data.len()) {
                    return None;
                }
                if !matches!(&data[0..4], b"isom" | b"mp41" | b"mp42" | b"iso2" | b"avc1" | b"M4V ") {
                    return None;
                }
                ftyp_ok = true;
            } else if &kind == b"moov" {
                if data.len() > MAX_MOOV_BYTES {
                    return None;
                }
                moov = Some(data);
                if ftyp_ok {
                    break;
                }
            }
        }
        if !ftyp_ok {
            return None;
        }
        probe_moov(moov?)
    }
}

fn error(status: u16, code: &str, message: impl Into<String>) -> ApiError {
    ApiError::new(status, code, message)
}
use std::process::Stdio;
use tokio::sync::{Mutex, Semaphore};
#[derive(Default)]
pub struct Ffmpeg {
    processes: Arc<huiyu_core::processes::Processes>,
}
impl Ffmpeg {
    async fn run(&self, args: Vec<String>, cancel: CancellationToken) -> Result<()> {
        let mut command = tokio::process::Command::new("ffmpeg");
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut process = self.processes.spawn(&mut command)?;
        let result = tokio::select! {
            _ = cancel.cancelled() => Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消")),
            _ = tokio::time::sleep(Duration::from_secs(600)) => Err(error(504, "FFMPEG_TIMEOUT", "视频处理超时")),
            status = process.wait_status() => match status {
                Ok(exit) if exit.success() => Ok(()),
                Ok(_) => Err(error(502, "FFMPEG_FAILED", "ffmpeg 执行失败")),
                Err(error) => Err(error),
            },
        };
        process.stop().await?;
        result
    }
    async fn close(&self) {
        self.processes.close().await
    }
}
pub struct Queue {
    capacity: Arc<Semaphore>,
    serial: Mutex<()>,
    runner: Ffmpeg,
}
impl Default for Queue {
    fn default() -> Self {
        Self::new()
    }
}
impl Queue {
    pub fn new() -> Self {
        Self {
            capacity: Arc::new(Semaphore::new(4)),
            serial: Mutex::new(()),
            runner: Ffmpeg::default(),
        }
    }
    async fn acquire(
        &self,
        cancel: &CancellationToken,
    ) -> Result<(
        tokio::sync::OwnedSemaphorePermit,
        tokio::sync::MutexGuard<'_, ()>,
    )> {
        let _permit = self
            .capacity
            .clone()
            .try_acquire_owned()
            .map_err(|_| error(503, "QUEUE_FULL", "视频处理队列已满"))?;
        let _serial = tokio::select! {lock=self.serial.lock()=>lock,_=cancel.cancelled()=>return Err(error(499,"VIDEO_BATCH_CANCELLED","视频处理已取消"))};
        if cancel.is_cancelled() {
            return Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消"));
        }
        Ok((_permit, _serial))
    }
    pub async fn run(&self, args: Vec<String>, cancel: CancellationToken) -> Result<()> {
        let _guard = self.acquire(&cancel).await?;
        self.runner.run(args, cancel).await
    }
    async fn compatible(
        &self,
        outputs: &[Output],
        canvas: &Value,
        audio: bool,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        use futures_util::stream::{self, StreamExt};
        use tokio::io::AsyncReadExt;
        let _guard = self.acquire(cancel).await?;
        let mut paths = Vec::with_capacity(outputs.len());
        for output in outputs {
            let Output::File { path, .. } = output else {
                return Ok(false);
            };
            paths.push(path.clone());
        }
        if paths.is_empty() {
            return Ok(false);
        }
        if let (Some(canvas_w), Some(canvas_h)) = (
            canvas["width"].as_u64().and_then(|v| u32::try_from(v).ok()),
            canvas["height"].as_u64().and_then(|v| u32::try_from(v).ok()),
        ) {
            let fast_paths = paths.clone();
            let fast_result = tokio::task::spawn_blocking(move || -> Option<bool> {
                let mut first: Option<mp4_probe::Mp4Sig> = None;
                for path in &fast_paths {
                    let sig = mp4_probe::probe(path)?;
                    if sig.video.width != canvas_w
                        || sig.video.height != canvas_h
                        || (audio && sig.audio.is_none())
                    {
                        return Some(false);
                    }
                    if let Some(prev) = &first {
                        if prev != &sig {
                            // Different avcC/dimensions/audio presence guarantees incompatibility;
                            // defer ambiguous container differences to ffprobe.
                            return (prev.video.avcc != sig.video.avcc
                                || prev.audio.is_some() != sig.audio.is_some())
                            .then_some(false);
                        }
                    } else {
                        first = Some(sig);
                    }
                }
                Some(first.is_some())
            })
            .await
            .ok()
            .flatten();
            if let Some(compatible) = fast_result {
                return Ok(compatible);
            }
        }
        let processes = self.runner.processes.clone();
        let probe_one = |path: PathBuf| {
            let processes = processes.clone();
            let cancel = cancel.clone();
            async move {
                let mut cmd = tokio::process::Command::new("ffprobe");
                cmd.args("-v error -protocol_whitelist file -show_entries stream=codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio,time_base,r_frame_rate,avg_frame_rate,profile,level,extradata_hash,sample_rate,channel_layout,color_space,color_range,color_transfer,color_primaries:stream_side_data=rotation -show_data_hash sha256 -of json".split_whitespace())
                    .arg(&path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null());
                let mut child = match processes.spawn(&mut cmd) {
                    Ok(child) => child,
                    Err(e) if e.code == "PROCESS_UNAVAILABLE" => return Ok(None),
                    Err(e) => return Err(e),
                };
                let mut bytes = Vec::new();
                let status = tokio::select! {
                    _=cancel.cancelled()=>Err(error(499,"VIDEO_BATCH_CANCELLED","视频处理已取消")),
                    _=tokio::time::sleep(Duration::from_secs(30))=>Err(error(504,"FFMPEG_TIMEOUT","视频探测超时")),
                    result=async{
                        if let Some(out)=child.take_output().0 {out.take(65537).read_to_end(&mut bytes).await?;}
                        if bytes.len()>65536{return Ok(false)}
                        Ok(child.wait_status().await?.success())
                    }=>result,
                };
                child.stop().await?;
                if !status? {
                    return Ok(None);
                }
                Ok(serde_json::from_slice::<Value>(&bytes).ok())
            }
        };
        // Probe up to 4 clips concurrently while preserving exact order and validation.
        let mut probed = stream::iter(paths.into_iter().map(probe_one)).buffered(4);
        let mut first: Option<Vec<Value>> = None;
        while let Some(item) = probed.next().await {
            let Some(info) = item? else {
                return Ok(false);
            };
            let Some(tracks) = info["streams"].as_array() else {
                return Ok(false);
            };
            let v = &info["streams"][0];
            if !(1..=2).contains(&tracks.len())
                || v["codec_name"] != "h264"
                || v["width"] != canvas["width"]
                || v["height"] != canvas["height"]
                || v["pix_fmt"] != "yuv420p"
                || v["sample_aspect_ratio"] != "1:1"
                || !v["side_data_list"].is_null()
                || tracks
                    .iter()
                    .any(|s| !s["extradata_hash"].is_string() || !s["time_base"].is_string())
                || ((audio || tracks.len() == 2) && info["streams"][1]["codec_name"] != "aac")
                || first.as_ref().is_some_and(|s| s != tracks)
            {
                return Ok(false);
            }
            first = Some(tracks.clone());
        }
        Ok(first.is_some())
    }
    pub async fn close(&self) {
        self.runner.close().await
    }
}
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
const MAX_TAIL_SIDECAR_BYTES: u64 = 64 * 1024 * 1024;

/// Deterministic sidecar PNG path paired with a generated MP4 clip.
pub fn tail_sidecar_path(video: &Path) -> PathBuf {
    let mut name = std::ffi::OsString::from(".");
    if let Some(file_name) = video.file_name() {
        name.push(file_name);
    }
    name.push(".tail.png");
    video.with_file_name(name)
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x0400 != 0 {
            return true;
        }
    }
    false
}

/// Validates a pre-extracted sidecar PNG alongside `video` and atomically stages
/// it to `target` without touching FFmpeg. Any missing, stale, symlink/reparse,
/// or corrupt sidecar returns `false` so `tail()` falls back cleanly.
fn try_use_tail_sidecar(video: &Path, target: &Path) -> bool {
    let sidecar = tail_sidecar_path(video);
    let Ok(video_meta) = std::fs::symlink_metadata(video) else {
        return false;
    };
    let Ok(video_mtime) = video_meta.modified() else {
        return false;
    };
    let Ok(sidecar_lstat) = std::fs::symlink_metadata(&sidecar) else {
        return false;
    };
    if !sidecar_lstat.is_file() || is_reparse_or_symlink(&sidecar_lstat) {
        return false;
    }
    let Ok(mut src) = File::open(&sidecar) else {
        return false;
    };
    let Ok(opened_meta) = src.metadata() else {
        return false;
    };
    if !opened_meta.is_file()
        || is_reparse_or_symlink(&opened_meta)
        || opened_meta.len() < PNG_SIGNATURE.len() as u64
        || opened_meta.len() > MAX_TAIL_SIDECAR_BYTES
    {
        return false;
    }
    let Ok(sidecar_mtime) = opened_meta.modified() else {
        return false;
    };
    if sidecar_mtime < video_mtime {
        return false;
    }
    let mut sig = [0u8; 8];
    if src.read_exact(&mut sig).is_err() || sig != PNG_SIGNATURE {
        return false;
    }
    let Some(parent) = target.parent() else {
        return false;
    };
    let tmp = parent.join(format!(
        ".tail-stage-{}.png.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let staged = (|| -> std::io::Result<()> {
        let mut out = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        use std::io::Write;
        out.write_all(&sig)?;
        std::io::copy(&mut src, &mut out)?;
        out.flush()?;
        drop(out);
        std::fs::rename(&tmp, target)?;
        Ok(())
    })();
    if staged.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return false;
    }
    true
}

pub async fn tail(
    queue: &Queue,
    input_path: impl FnOnce(&str) -> Result<PathBuf>,
    result: &Output,
    native: bool,
    cancel: CancellationToken,
) -> Result<String> {
    let Output::File { path, .. } = result else {
        return Err(error(500, "VIDEO_RESULT_INVALID", "视频结果缺少文件"));
    };
    if cancel.is_cancelled() {
        return Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消"));
    }
    let prefix = if native {
        "huiyu_video_frame"
    } else {
        "aics_video_input"
    };
    let name = format!("{prefix}_{}.png", uuid::Uuid::new_v4().simple());
    let target = input_path(&name)?;
    tokio::fs::create_dir_all(target.parent().unwrap()).await?;
    let video_path = path.clone();
    let target_path = target.clone();
    if tokio::task::spawn_blocking(move || try_use_tail_sidecar(&video_path, &target_path))
        .await
        .unwrap_or(false)
    {
        if cancel.is_cancelled() {
            let _ = tokio::fs::remove_file(&target).await;
            return Err(error(499, "VIDEO_BATCH_CANCELLED", "视频处理已取消"));
        }
        return Ok(name);
    }
    let mut args = [
        "-y",
        "-sseof",
        "-0.1",
        "-i",
        path.to_str()
            .ok_or_else(|| error(500, "VIDEO_RESULT_INVALID", "视频路径无效"))?,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect::<Vec<_>>();
    if !native {
        args.extend(["-frames:v", "1"].map(str::to_owned));
    }
    // Native H3 links the actual last frame; the image muxer overwrites it until EOF.
    args.extend(["-update", "1", target.to_str().unwrap()].map(str::to_owned));
    if let Err(e) = queue.run(args, cancel).await {
        let _ = tokio::fs::remove_file(target).await;
        return Err(e);
    }
    if !tokio::fs::metadata(&target)
        .await
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err(error(500, "VIDEO_TAIL_FAILED", "尾帧抽取未产生文件"));
    }
    Ok(name)
}
pub async fn concat(
    queue: &Queue,
    outputs_root: &Path,
    id: &str,
    outputs: &[Output],
    canvas: &Value,
    require_audio: bool,
    cancel: CancellationToken,
) -> Result<Output> {
    let root = outputs_root.join("video");
    tokio::fs::create_dir_all(&root).await?;
    let canonical_root = tokio::fs::canonicalize(&root).await?;
    let operation = uuid::Uuid::new_v4().simple().to_string();
    let list = root.join(format!("batch_{id}_{operation}.txt"));
    let pending = root.join(format!(".batch_{id}_{operation}.part.mp4"));
    let target = root.join(format!("batch_{id}_{operation}.mp4"));
    let result = async {

        let mut lines=String::new();for output in outputs{let Output::File{path,..}=output else{return Err(error(500,"VIDEO_RESULT_INVALID","视频结果缺少文件"))};let canonical=tokio::fs::canonicalize(path).await?;if path.to_string_lossy().contains(['\n','\r']) || !canonical.starts_with(&canonical_root){return Err(error(403,"VIDEO_RESULT_INVALID","视频结果超出授权目录"))}lines.push_str(&format!("file '{}'\n",path.to_string_lossy().replace('\'',"'\\''")));}tokio::fs::write(&list,lines).await?;
        let filter=format!("scale={}:{}:force_original_aspect_ratio=decrease,pad={}:{}:(ow-iw)/2:(oh-ih)/2,setsar=1",canvas["width"],canvas["height"],canvas["width"],canvas["height"]);
        let mut attempts=Vec::new();
        if queue.compatible(outputs,canvas,require_audio,&cancel).await? {attempts.push(("copy",true));}
        for audio in [true,false] {
            if !audio && require_audio {break;}
            attempts.extend([("h264_nvenc",audio),("libx264",audio)]);
        }
        let mut attempts=attempts.into_iter().peekable();
        while let Some((codec,audio))=attempts.next(){
            let mut args=["-y","-f","concat","-safe","0","-i",&list.to_string_lossy()].map(str::to_owned).to_vec();
            if require_audio {args.extend(["-map","0:v:0","-map","0:a:0"].map(str::to_owned));}
            if codec=="copy" {args.extend(["-c","copy"].map(str::to_owned));}
            else {
                args.extend(["-vf",&filter,"-c:v",codec,"-pix_fmt","yuv420p"].map(str::to_owned));
                if codec=="h264_nvenc" {args.extend(["-preset","p5","-cq","19","-b:v","0"].map(str::to_owned));}
                else {args.extend(["-preset","medium","-crf","19"].map(str::to_owned));}
                if audio {args.extend(["-c:a","aac","-b:a","192k"].map(str::to_owned));}
                else {args.push("-an".into());}
            }
            args.push(pending.to_string_lossy().into_owned());
            match queue.run(args,cancel.clone()).await {
                Ok(())=>break,
                Err(e) if e.code=="FFMPEG_FAILED" && !cancel.is_cancelled() && attempts.peek().is_some()=>{
                    let _=tokio::fs::remove_file(&pending).await;
                }
                Err(e)=>return Err(e),
            }
        }
        if cancel.is_cancelled(){return Err(error(499,"VIDEO_BATCH_CANCELLED","视频拼接已取消"))}let bytes=tokio::fs::metadata(&pending).await?.len();if bytes==0{return Err(error(500,"BATCH_CONCAT_FAILED","视频拼接失败"))}tokio::fs::rename(&pending,&target).await?;Ok(Output::File{path:target.clone(),mime:"video/mp4".into(),bytes})
    }.await;
    let _ = tokio::fs::remove_file(list).await;
    let _ = tokio::fs::remove_file(pending).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(target).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "huiyu-transcode-test-{}",
                uuid::Uuid::new_v4().simple()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn minimal_png_bytes() -> Vec<u8> {
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, 2, 2);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[42u8; 2 * 2 * 3]).unwrap();
        writer.finish().unwrap();
        out
    }

    #[tokio::test]
    async fn tail_uses_valid_sidecar_without_spawning_ffmpeg() {
        let dir = TestDir::new();
        let mp4 = dir.path().join("clip.mp4");
        let sidecar = tail_sidecar_path(&mp4);
        let target_dir = dir.path().join("inputs");
        std::fs::write(&mp4, b"not-a-real-mp4").unwrap();
        let png_bytes = minimal_png_bytes();
        std::fs::write(&sidecar, &png_bytes).unwrap();
        // Ensure sidecar mtime >= mp4 mtime explicitly.
        let now = SystemTime::now();
        File::options()
            .write(true)
            .open(&sidecar)
            .unwrap()
            .set_modified(now + Duration::from_secs(2))
            .unwrap();

        let queue = Queue::new();
        let output = Output::File {
            path: mp4.clone(),
            mime: "video/mp4".into(),
            bytes: 14,
        };
        let target_root = target_dir.clone();
        let name = tail(
            &queue,
            |n| Ok(target_root.join(n)),
            &output,
            true,
            CancellationToken::new(),
        )
        .await
        .expect("valid sidecar should bypass ffmpeg");
        assert!(name.starts_with("huiyu_video_frame_"));
        let copied = std::fs::read(target_dir.join(&name)).unwrap();
        assert_eq!(copied, png_bytes);
    }

    #[test]
    fn tail_sidecar_rejects_missing_stale_invalid_and_symlink() {
        let dir = TestDir::new();
        let mp4 = dir.path().join("clip.mp4");
        let sidecar = tail_sidecar_path(&mp4);
        let target = dir.path().join("out.png");
        let png_bytes = minimal_png_bytes();
        std::fs::write(&mp4, b"video").unwrap();

        // Missing sidecar -> fallback
        assert!(!try_use_tail_sidecar(&mp4, &target));
        assert!(!target.exists());

        // Invalid PNG signature -> fallback
        std::fs::write(&sidecar, b"NOT_A_PNG_PAYLOAD").unwrap();
        assert!(!try_use_tail_sidecar(&mp4, &target));
        assert!(!target.exists());

        // Stale mtime (older than mp4) -> fallback
        std::fs::write(&sidecar, &png_bytes).unwrap();
        let now = SystemTime::now();
        File::options()
            .write(true)
            .open(&mp4)
            .unwrap()
            .set_modified(now + Duration::from_secs(10))
            .unwrap();
        File::options()
            .write(true)
            .open(&sidecar)
            .unwrap()
            .set_modified(now)
            .unwrap();
        assert!(!try_use_tail_sidecar(&mp4, &target));
        assert!(!target.exists());

        // Fresh mtime -> hit
        File::options()
            .write(true)
            .open(&sidecar)
            .unwrap()
            .set_modified(now + Duration::from_secs(12))
            .unwrap();
        assert!(try_use_tail_sidecar(&mp4, &target));
        assert_eq!(std::fs::read(&target).unwrap(), png_bytes);
        let _ = std::fs::remove_file(&target);

        // Symlink sidecar -> rejected
        let _ = std::fs::remove_file(&sidecar);
        let real_png = dir.path().join("real.png");
        std::fs::write(&real_png, &png_bytes).unwrap();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&real_png, &sidecar);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&real_png, &sidecar);
        if linked.is_ok() {
            assert!(!try_use_tail_sidecar(&mp4, &target));
            assert!(!target.exists());
        }
    }

    #[test]
    #[ignore]
    fn bench_wave_and_mp4_probe_vs_blood() {
        use std::hint::black_box;
        use std::time::Instant;

        fn make_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut b = Vec::with_capacity(8 + payload.len());
            b.extend_from_slice(&((8 + payload.len()) as u32).to_be_bytes());
            b.extend_from_slice(kind);
            b.extend_from_slice(payload);
            b
        }

        // Exact same 48 kHz mono 16-bit streaming WAV fixture as Blood `bench_build_wav`
        let mut wav = Vec::with_capacity(44 + 192_000);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&u32::MAX.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&48_000u32.to_le_bytes());
        wav.extend_from_slice(&96_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&0u32.to_le_bytes());
        wav.resize(44 + 192_000, 0x22);

        // Exact same H.264 720p24 + AAC 48 kHz MP4 fixture as Blood `bench_build_mp4`
        let mut ftyp_p = Vec::new();
        ftyp_p.extend_from_slice(b"isom");
        ftyp_p.extend_from_slice(&512u32.to_be_bytes());
        let ftyp = make_box(b"ftyp", &ftyp_p);

        let mut tkhd_p = vec![0u8; 84];
        tkhd_p[40..44].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        tkhd_p[56..60].copy_from_slice(&0x0001_0000u32.to_be_bytes());
        tkhd_p[72..76].copy_from_slice(&0x4000_0000u32.to_be_bytes());
        let tkhd = make_box(b"tkhd", &tkhd_p);

        let mut mdhd_p = vec![0u8; 24];
        mdhd_p[12..16].copy_from_slice(&24_000u32.to_be_bytes());
        let mdhd = make_box(b"mdhd", &mdhd_p);

        let mut hdlr_p = vec![0u8; 8];
        hdlr_p.extend_from_slice(b"vide");
        let hdlr = make_box(b"hdlr", &hdlr_p);

        let mut stts_p = Vec::new();
        stts_p.extend_from_slice(&0u32.to_be_bytes());
        stts_p.extend_from_slice(&1u32.to_be_bytes());
        stts_p.extend_from_slice(&73u32.to_be_bytes());
        stts_p.extend_from_slice(&1000u32.to_be_bytes());
        let stts = make_box(b"stts", &stts_p);

        let avcc = make_box(b"avcC", &[1, 100, 0, 31, 0xFF, 0xE1, 0, 4]);
        let mut pasp_p = Vec::new();
        pasp_p.extend_from_slice(&1u32.to_be_bytes());
        pasp_p.extend_from_slice(&1u32.to_be_bytes());
        let pasp = make_box(b"pasp", &pasp_p);
        let colr = make_box(b"colr", b"nclx\x00\x01\x00\x01\x00\x01\x00");

        let mut avc1_p = vec![0u8; 78];
        avc1_p[24..26].copy_from_slice(&1280u16.to_be_bytes());
        avc1_p[26..28].copy_from_slice(&720u16.to_be_bytes());
        avc1_p.extend_from_slice(&avcc);
        avc1_p.extend_from_slice(&pasp);
        avc1_p.extend_from_slice(&colr);
        let avc1 = make_box(b"avc1", &avc1_p);

        let mut stsd_p = Vec::new();
        stsd_p.extend_from_slice(&0u32.to_be_bytes());
        stsd_p.extend_from_slice(&1u32.to_be_bytes());
        stsd_p.extend_from_slice(&avc1);
        let stsd = make_box(b"stsd", &stsd_p);

        let mut stbl_p = Vec::new();
        stbl_p.extend_from_slice(&stsd);
        stbl_p.extend_from_slice(&stts);
        let minf = make_box(b"minf", &make_box(b"stbl", &stbl_p));
        let mut mdia_p = Vec::new();
        mdia_p.extend_from_slice(&mdhd);
        mdia_p.extend_from_slice(&hdlr);
        mdia_p.extend_from_slice(&minf);
        let mut vtrak_p = Vec::new();
        vtrak_p.extend_from_slice(&tkhd);
        vtrak_p.extend_from_slice(&make_box(b"mdia", &mdia_p));
        let vtrak = make_box(b"trak", &vtrak_p);

        let mut amdhd_p = vec![0u8; 24];
        amdhd_p[12..16].copy_from_slice(&48_000u32.to_be_bytes());
        let amdhd = make_box(b"mdhd", &amdhd_p);
        let mut ahdlr_p = vec![0u8; 8];
        ahdlr_p.extend_from_slice(b"soun");
        let ahdlr = make_box(b"hdlr", &ahdlr_p);
        let esds = make_box(b"esds", &[0, 0, 0, 0, 3, 25]);
        let mut mp4a_p = vec![0u8; 28];
        mp4a_p[16..18].copy_from_slice(&2u16.to_be_bytes());
        mp4a_p[24..28].copy_from_slice(&(48_000u32 << 16).to_be_bytes());
        mp4a_p.extend_from_slice(&esds);
        let mp4a = make_box(b"mp4a", &mp4a_p);
        let mut astsd_p = Vec::new();
        astsd_p.extend_from_slice(&0u32.to_be_bytes());
        astsd_p.extend_from_slice(&1u32.to_be_bytes());
        astsd_p.extend_from_slice(&mp4a);
        let astbl = make_box(b"stbl", &make_box(b"stsd", &astsd_p));
        let aminf = make_box(b"minf", &astbl);
        let mut amdia_p = Vec::new();
        amdia_p.extend_from_slice(&amdhd);
        amdia_p.extend_from_slice(&ahdlr);
        amdia_p.extend_from_slice(&aminf);
        let mut atrak_p = Vec::new();
        atrak_p.extend_from_slice(&tkhd);
        atrak_p.extend_from_slice(&make_box(b"mdia", &amdia_p));
        let atrak = make_box(b"trak", &atrak_p);

        let mut moov_p = Vec::new();
        moov_p.extend_from_slice(&vtrak);
        moov_p.extend_from_slice(&atrak);
        let moov = make_box(b"moov", &moov_p);
        let mut mp4 = Vec::new();
        mp4.extend_from_slice(&ftyp);
        mp4.extend_from_slice(&moov);

        assert_eq!(crate::wave::pcm_video_frames(&wav, 24), Some(48));
        let sig = mp4_probe::probe_bytes(&mp4).expect("valid mp4");
        assert_eq!((sig.video.width, sig.video.height), (1280, 720));

        // 1) wave::pcm_video_frames (9 samples x 500_000 iters)
        let mut w_samples = Vec::new();
        for _ in 0..9 {
            let t0 = Instant::now();
            let mut acc = 0u64;
            for _ in 0..500_000 {
                acc = acc.wrapping_add(crate::wave::pcm_video_frames(black_box(&wav), 24).unwrap_or(0));
            }
            black_box(acc);
            w_samples.push(t0.elapsed().as_nanos() as f64 / 500_000.0);
        }
        w_samples.sort_by(|a, b| a.total_cmp(b));

        // 2) mp4_probe::probe_bytes (9 samples x 100_000 iters)
        let mut m_samples = Vec::new();
        for _ in 0..9 {
            let t0 = Instant::now();
            let mut acc = 0u64;
            for _ in 0..100_000 {
                if let Some(s) = mp4_probe::probe_bytes(black_box(&mp4)) {
                    acc = acc.wrapping_add(u64::from(s.video.width) + u64::from(s.video.height));
                }
            }
            black_box(acc);
            m_samples.push(t0.elapsed().as_nanos() as f64 / 100_000.0);
        }
        m_samples.sort_by(|a, b| a.total_cmp(b));

        println!(
            "RUST_MEDIA_BENCH wave_ns={:.2} mp4_probe_ns={:.2}",
            w_samples[4], m_samples[4]
        );
    }
}
