//! WebView2 SharedBuffer zero-copy transport for desktop windows.
//!
//! Encapsulates `ICoreWebView2Environment12::CreateSharedBuffer` and
//! `ICoreWebView2_17::PostSharedBufferToScript` with fixed-size double-buffered
//! slots and a 64-byte seqlock frame version header. Unsupported WebView2
//! runtimes or non-Windows platforms fall back cleanly to HTTP.

use crate::mutex::RecoverMutex;
use huiyu_desktop_protocol::catalog::{self as protocol, HEADER_BYTES as RKYV_HEAD_BYTES};
#[cfg(test)]
use protocol::SNAPSHOT_MAGIC as RKYV_MAGIC;
pub use protocol::projected_file as is_valid_catalog_name;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering, fence};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};

pub const SHM_MAGIC: [u8; 4] = *b"HYSM";
pub const SHM_PROTOCOL_VERSION: u16 = 1;
pub const SHM_HEADER_BYTES: usize = 64;
pub const SLOT_COUNT: usize = 2;

/// 2 MiB fixed preview slot (4 MiB double buffer): fits 512 KiB JPEG and up to ~720p RGBA8.
pub const PREVIEW_SLOT_CAPACITY: usize = 2 * 1024 * 1024;
/// 16 MiB + 4 KiB page-aligned catalog slot (fits MAX 16 MiB rkyv projection payload + 64 B header).
pub const CATALOG_SLOT_CAPACITY: usize = protocol::MAX_ARCHIVE_BYTES + 4096;
pub const MAX_PREVIEW_BYTES: usize = 512 * 1024;
pub const MAX_PREVIEW_RGBA_BYTES: usize = PREVIEW_SLOT_CAPACITY - SHM_HEADER_BYTES;

pub const FORMAT_RGBA8: u32 = 1;
pub const FORMAT_JPEG: u32 = 2;
pub const FORMAT_JSON_UTF8: u32 = 3;
#[allow(dead_code)]
pub const FORMAT_RKYV_RAW: u32 = 4;
pub const FORMAT_BATCH_JSON_UTF8: u32 = 5;

pub const FLAG_READ_ONLY_SNAPSHOT: u32 = 1 << 0;
pub const FLAG_HAS_TAG: u32 = 1 << 1;
pub const FLAG_FINAL_FRAME: u32 = 1 << 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ShmChannelKind {
    Preview,
    Catalog,
}

impl ShmChannelKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "preview" => Some(Self::Preview),
            "catalog" => Some(Self::Catalog),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preview => "preview",
            Self::Catalog => "catalog",
        }
    }

    pub fn id(self) -> u8 {
        match self {
            Self::Preview => 1,
            Self::Catalog => 2,
        }
    }

    pub fn slot_capacity(self) -> usize {
        match self {
            Self::Preview => PREVIEW_SLOT_CAPACITY,
            Self::Catalog => CATALOG_SLOT_CAPACITY,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameMeta {
    pub channel_id: u8,
    pub slot_index: u8,
    pub frame_version: u64,
    pub payload_format: u32,
    pub payload_length: u32,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub flags: u32,
    pub content_tag_lo: u64,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecodedHeader {
    pub protocol_version: u16,
    pub channel_id: u8,
    pub slot_index: u8,
    pub seq_begin: u64,
    pub seq_end: u64,
    pub frame_version: u64,
    pub payload_format: u32,
    pub payload_length: u32,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub flags: u32,
    pub content_tag_lo: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShmAttachReply {
    pub supported: bool,
    pub channel: String,
    pub channel_id: u8,
    pub generation: u64,
    pub slot_count: usize,
    pub slot_capacity: usize,
    pub header_bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShmFrameReceipt {
    pub ok: bool,
    pub fallback: bool,
    pub channel: String,
    pub generation: u64,
    pub slot_index: u8,
    pub frame_version: u64,
    pub seq: u64,
    pub payload_format: u32,
    pub payload_length: u32,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub etag: Option<String>,
    pub version: Option<String>,
}

impl ShmFrameReceipt {
    pub fn fallback(channel: ShmChannelKind) -> Self {
        Self {
            ok: false,
            fallback: true,
            channel: channel.as_str().to_owned(),
            generation: 0,
            slot_index: 0,
            frame_version: 0,
            seq: 0,
            payload_format: 0,
            payload_length: 0,
            width: 0,
            height: 0,
            stride: 0,
            etag: None,
            version: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShmBatchCatalogItem {
    pub name: String,
    pub ok: bool,
    pub fallback: bool,
    pub offset: u32,
    pub length: u32,
    pub etag: Option<String>,
    pub version: Option<String>,
}

impl ShmBatchCatalogItem {
    fn fallback(name: String) -> Self {
        Self {
            name,
            ok: false,
            fallback: true,
            offset: 0,
            length: 0,
            etag: None,
            version: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShmBatchCatalogReceipt {
    pub ok: bool,
    pub fallback: bool,
    pub channel: String,
    pub generation: u64,
    pub slot_index: u8,
    pub frame_version: u64,
    pub seq: u64,
    pub payload_format: u32,
    pub payload_length: u32,
    pub items: Vec<ShmBatchCatalogItem>,
}

impl ShmBatchCatalogReceipt {
    pub fn fallback(names: &[String]) -> Self {
        Self {
            ok: false,
            fallback: true,
            channel: ShmChannelKind::Catalog.as_str().to_owned(),
            generation: 0,
            slot_index: 0,
            frame_version: 0,
            seq: 0,
            payload_format: 0,
            payload_length: 0,
            items: names
                .iter()
                .cloned()
                .map(ShmBatchCatalogItem::fallback)
                .collect(),
        }
    }
}

struct MappedSlot {
    ptr: *mut u8,
    capacity: usize,
    closed: bool,
    last_seq: u64,
}

// Safety: `ptr` points into an OS-mapped WebView2 SharedBuffer that remains valid
// across threads until `closed` is set under this slot's Mutex before `Close()`.
unsafe impl Send for MappedSlot {}

impl MappedSlot {
    fn new(ptr: *mut u8, capacity: usize) -> Self {
        Self {
            ptr,
            capacity,
            closed: false,
            last_seq: 0,
        }
    }

    fn close_mapping(&mut self) {
        self.closed = true;
        self.ptr = std::ptr::null_mut();
        self.capacity = 0;
    }

    fn write_frame<F>(
        &mut self,
        meta: FrameMeta,
        expected_len: Option<usize>,
        writer: F,
    ) -> Result<(u64, u32), String>
    where
        F: FnOnce(&mut [u8]) -> Result<usize, String>,
    {
        if self.closed || self.ptr.is_null() || self.capacity < SHM_HEADER_BYTES {
            return Err("SHM_SLOT_CLOSED".into());
        }
        let max_payload = self.capacity - SHM_HEADER_BYTES;
        if let Some(len) = expected_len {
            if len == 0 || len > max_payload {
                return Err("SHM_PAYLOAD_OUT_OF_BOUNDS".into());
            }
        }
        let next_seq = self.last_seq.checked_add(2).unwrap_or(2);
        let writing_seq = next_seq - 1;
        // Safety: slot Mutex guarantees exclusive writer access; `!closed` guarantees mapping lifetime.
        unsafe {
            let base = self.ptr;
            write_u64_le_volatile(base.add(0x08), writing_seq);
            fence(Ordering::Release);
            let payload_slice = std::slice::from_raw_parts_mut(base.add(SHM_HEADER_BYTES), max_payload);
            let written = match writer(payload_slice) {
                Ok(n) if n > 0 && n <= max_payload => n,
                Ok(_) => {
                    self.last_seq = next_seq;
                    write_u32_le_volatile(base.add(0x1C), 0);
                    return Err("SHM_PAYLOAD_EMPTY_OR_OVERFLOW".into());
                }
                Err(error) => {
                    self.last_seq = next_seq;
                    write_u32_le_volatile(base.add(0x1C), 0);
                    return Err(error);
                }
            };
            let mut header_meta = meta;
            header_meta.payload_length = written as u32;
            write_header_body(base, header_meta);
            fence(Ordering::Release);
            write_u64_le_volatile(base.add(0x38), next_seq);
            fence(Ordering::Release);
            write_u64_le_volatile(base.add(0x08), next_seq);
            self.last_seq = next_seq;
            Ok((next_seq, header_meta.payload_length))
        }
    }
}

#[inline]
unsafe fn write_u32_le_volatile(dst: *mut u8, value: u32) {
    let bytes = value.to_le_bytes();
    for (i, byte) in bytes.into_iter().enumerate() {
        unsafe { std::ptr::write_volatile(dst.add(i), byte) };
    }
}

#[inline]
unsafe fn write_u64_le_volatile(dst: *mut u8, value: u64) {
    if (dst as usize) % std::mem::align_of::<AtomicU64>() == 0 {
        let atomic = unsafe { &*(dst as *const AtomicU64) };
        atomic.store(value.to_le(), Ordering::Release);
    } else {
        let bytes = value.to_le_bytes();
        for (i, byte) in bytes.into_iter().enumerate() {
            unsafe { std::ptr::write_volatile(dst.add(i), byte) };
        }
    }
}

#[inline]
unsafe fn write_header_body(base: *mut u8, meta: FrameMeta) {
    unsafe {
        std::ptr::copy_nonoverlapping(SHM_MAGIC.as_ptr(), base, 4);
        let ver = SHM_PROTOCOL_VERSION.to_le_bytes();
        std::ptr::copy_nonoverlapping(ver.as_ptr(), base.add(0x04), 2);
        std::ptr::write_volatile(base.add(0x06), meta.channel_id);
        std::ptr::write_volatile(base.add(0x07), meta.slot_index);
        write_u64_le_volatile(base.add(0x10), meta.frame_version);
        write_u32_le_volatile(base.add(0x18), meta.payload_format);
        write_u32_le_volatile(base.add(0x1C), meta.payload_length);
        write_u32_le_volatile(base.add(0x20), meta.width);
        write_u32_le_volatile(base.add(0x24), meta.height);
        write_u32_le_volatile(base.add(0x28), meta.stride);
        write_u32_le_volatile(base.add(0x2C), meta.flags);
        write_u64_le_volatile(base.add(0x30), meta.content_tag_lo);
    }
}

/// Pure slice helper used by unit tests and benchmarks to validate header layout.
#[cfg(test)]
pub fn decode_header(buf: &[u8]) -> Option<DecodedHeader> {
    if buf.len() < SHM_HEADER_BYTES || buf[..4] != SHM_MAGIC {
        return None;
    }
    let protocol_version = u16::from_le_bytes([buf[4], buf[5]]);
    if protocol_version != SHM_PROTOCOL_VERSION {
        return None;
    }
    let seq_begin = u64::from_le_bytes(buf[0x08..0x10].try_into().ok()?);
    let seq_end = u64::from_le_bytes(buf[0x38..0x40].try_into().ok()?);
    let payload_length = u32::from_le_bytes(buf[0x1C..0x20].try_into().ok()?);
    if (payload_length as usize) > buf.len() - SHM_HEADER_BYTES {
        return None;
    }
    Some(DecodedHeader {
        protocol_version,
        channel_id: buf[0x06],
        slot_index: buf[0x07],
        seq_begin,
        seq_end,
        frame_version: u64::from_le_bytes(buf[0x10..0x18].try_into().ok()?),
        payload_format: u32::from_le_bytes(buf[0x18..0x1C].try_into().ok()?),
        payload_length,
        width: u32::from_le_bytes(buf[0x20..0x24].try_into().ok()?),
        height: u32::from_le_bytes(buf[0x24..0x28].try_into().ok()?),
        stride: u32::from_le_bytes(buf[0x28..0x2C].try_into().ok()?),
        flags: u32::from_le_bytes(buf[0x2C..0x30].try_into().ok()?),
        content_tag_lo: u64::from_le_bytes(buf[0x30..0x38].try_into().ok()?),
    })
}

#[cfg(windows)]
mod com_handle {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY, ICoreWebView2_17,
        ICoreWebView2Environment12, ICoreWebView2SharedBuffer,
    };
    use windows_core::{Interface, PCWSTR};

    pub struct OwnedSharedBuffer {
        raw: ICoreWebView2SharedBuffer,
        closed: AtomicBool,
    }

    // Safety: COM handles are only closed/dropped via the WebView2 UI thread (or
    // on final teardown after `MappedSlot::close_mapping` prevents all memory access).
    unsafe impl Send for OwnedSharedBuffer {}

    impl OwnedSharedBuffer {
        pub fn new(raw: ICoreWebView2SharedBuffer) -> Self {
            Self {
                raw,
                closed: AtomicBool::new(false),
            }
        }

        pub fn close(&self) {
            if !self.closed.swap(true, Ordering::AcqRel) {
                let _ = unsafe { self.raw.Close() };
            }
        }
    }

    impl Drop for OwnedSharedBuffer {
        fn drop(&mut self) {
            self.close();
        }
    }

    pub struct CreatedDoubleBuffer {
        pub slots: [(*mut u8, usize); SLOT_COUNT],
        pub handles: Vec<OwnedSharedBuffer>,
    }

    // Safety: pointers are valid while `handles` stay open and unclosed.
    unsafe impl Send for CreatedDoubleBuffer {}

    fn encode_wide_nul(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn create_and_post(
        window: &WebviewWindow,
        kind: ShmChannelKind,
        generation: u64,
    ) -> Result<Option<CreatedDoubleBuffer>, String> {
        let capacity = kind.slot_capacity();
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Option<CreatedDoubleBuffer>, String>>(1);
        window
            .with_webview(move |view| {
                let result = (|| -> Result<Option<CreatedDoubleBuffer>, String> {
                    let Ok(env12) = view.environment().cast::<ICoreWebView2Environment12>() else {
                        return Ok(None);
                    };
                    let Ok(core) = (unsafe { view.controller().CoreWebView2() }) else {
                        return Ok(None);
                    };
                    let Ok(core17) = core.cast::<ICoreWebView2_17>() else {
                        return Ok(None);
                    };

                    let mut handles: Vec<OwnedSharedBuffer> = Vec::with_capacity(SLOT_COUNT);
                    let mut slots: [(*mut u8, usize); SLOT_COUNT] =
                        [(std::ptr::null_mut(), 0); SLOT_COUNT];

                    for slot_index in 0..SLOT_COUNT {
                        let shared = match unsafe { env12.CreateSharedBuffer(capacity as u64) } {
                            Ok(buf) => buf,
                            Err(_) => {
                                for h in handles {
                                    h.close();
                                }
                                return Ok(None);
                            }
                        };
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut actual_size: u64 = 0;
                        if unsafe { shared.Buffer(&mut ptr) }.is_err()
                            || unsafe { shared.Size(&mut actual_size) }.is_err()
                            || ptr.is_null()
                            || (actual_size as usize) < capacity
                        {
                            let _ = unsafe { shared.Close() };
                            for h in handles {
                                h.close();
                            }
                            return Ok(None);
                        }
                        unsafe {
                            std::ptr::write_bytes(ptr, 0, SHM_HEADER_BYTES);
                            std::ptr::copy_nonoverlapping(SHM_MAGIC.as_ptr(), ptr, 4);
                            let ver = SHM_PROTOCOL_VERSION.to_le_bytes();
                            std::ptr::copy_nonoverlapping(ver.as_ptr(), ptr.add(0x04), 2);
                            std::ptr::write_volatile(ptr.add(0x06), kind.id());
                            std::ptr::write_volatile(ptr.add(0x07), slot_index as u8);
                        }
                        let meta_json = serde_json::json!({
                            "kind": "aics-shm-slot",
                            "channel": kind.as_str(),
                            "channelId": kind.id(),
                            "generation": generation,
                            "slotIndex": slot_index,
                            "capacity": capacity,
                            "headerBytes": SHM_HEADER_BYTES,
                        })
                        .to_string();
                        let wide = encode_wide_nul(&meta_json);
                        if unsafe {
                            core17.PostSharedBufferToScript(
                                &shared,
                                COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
                                PCWSTR(wide.as_ptr()),
                            )
                        }
                        .is_err()
                        {
                            let _ = unsafe { shared.Close() };
                            for h in handles {
                                h.close();
                            }
                            return Ok(None);
                        }
                        slots[slot_index] = (ptr, capacity);
                        handles.push(OwnedSharedBuffer::new(shared));
                    }
                    Ok(Some(CreatedDoubleBuffer { slots, handles }))
                })();
                let _ = tx.send(result);
            })
            .map_err(|e| format!("SHM_WEBVIEW_DISPATCH: {e}"))?;
        rx.recv().map_err(|_| "SHM_WEBVIEW_CLOSED".to_string())?
    }

    pub fn close_handles(app: &AppHandle, label: &str, handles: Vec<OwnedSharedBuffer>) {
        if handles.is_empty() {
            return;
        }
        let pending = Arc::new(Mutex::new(handles));
        if let Some(window) = app.get_webview_window(label) {
            let ui_pending = Arc::clone(&pending);
            if window
                .with_webview(move |_| {
                    for h in std::mem::take(&mut *ui_pending.recover_lock()) {
                        h.close();
                    }
                })
                .is_ok()
            {
                return;
            }
        }
        let remaining = std::mem::take(&mut *pending.recover_lock());
        if !remaining.is_empty() {
            close_on_main_or_current(app, remaining);
        }
    }

    fn close_on_main_or_current(app: &AppHandle, handles: Vec<OwnedSharedBuffer>) {
        let _ = app.run_on_main_thread(move || {
            for h in handles {
                h.close();
            }
        });
    }
}

struct ChannelEntry {
    generation: u64,
    kind: ShmChannelKind,
    next_frame: AtomicU64,
    slots: [Arc<Mutex<MappedSlot>>; SLOT_COUNT],
    #[cfg(windows)]
    handles: Mutex<Vec<com_handle::OwnedSharedBuffer>>,
}

impl ChannelEntry {
    fn select_slot(&self) -> (u8, u64, Arc<Mutex<MappedSlot>>) {
        let frame_version = self.next_frame.fetch_add(1, Ordering::AcqRel) + 1;
        let slot_index = ((frame_version - 1) as usize % SLOT_COUNT) as u8;
        (slot_index, frame_version, self.slots[slot_index as usize].clone())
    }

    fn disarm(&self) {
        for slot in &self.slots {
            slot.recover_lock().close_mapping();
        }
    }
}

pub struct WebViewShmRegistry {
    next_generation: AtomicU64,
    channels: Mutex<HashMap<(String, ShmChannelKind), Arc<ChannelEntry>>>,
    preview_http: reqwest::Client,
}

impl Default for WebViewShmRegistry {
    fn default() -> Self {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let preview_http = reqwest::Client::builder()
            .no_proxy()
            .pool_max_idle_per_host(4)
            .tcp_nodelay(true)
            .timeout(Duration::from_millis(1500))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            next_generation: AtomicU64::new(1),
            channels: Mutex::new(HashMap::new()),
            preview_http,
        }
    }
}

impl WebViewShmRegistry {
    fn get_channel(&self, label: &str, kind: ShmChannelKind) -> Option<Arc<ChannelEntry>> {
        self.channels
            .recover_lock()
            .get(&(label.to_owned(), kind))
            .cloned()
    }

    fn attach_window(
        &self,
        window: &WebviewWindow,
        kind: ShmChannelKind,
    ) -> Result<ShmAttachReply, String> {
        let label = window.label().to_owned();
        if let Some(existing) = self.get_channel(&label, kind) {
            return Ok(ShmAttachReply {
                supported: true,
                channel: kind.as_str().to_owned(),
                channel_id: kind.id(),
                generation: existing.generation,
                slot_count: SLOT_COUNT,
                slot_capacity: kind.slot_capacity(),
                header_bytes: SHM_HEADER_BYTES,
            });
        }

        #[cfg(not(windows))]
        {
            let _ = window;
            return Ok(ShmAttachReply {
                supported: false,
                channel: kind.as_str().to_owned(),
                channel_id: kind.id(),
                generation: 0,
                slot_count: 0,
                slot_capacity: 0,
                header_bytes: SHM_HEADER_BYTES,
            });
        }

        #[cfg(windows)]
        {
            let generation = self.next_generation.fetch_add(1, Ordering::AcqRel);
            let Some(created) = com_handle::create_and_post(window, kind, generation)? else {
                return Ok(ShmAttachReply {
                    supported: false,
                    channel: kind.as_str().to_owned(),
                    channel_id: kind.id(),
                    generation: 0,
                    slot_count: 0,
                    slot_capacity: 0,
                    header_bytes: SHM_HEADER_BYTES,
                });
            };
            let entry = Arc::new(ChannelEntry {
                generation,
                kind,
                next_frame: AtomicU64::new(0),
                slots: [
                    Arc::new(Mutex::new(MappedSlot::new(
                        created.slots[0].0,
                        created.slots[0].1,
                    ))),
                    Arc::new(Mutex::new(MappedSlot::new(
                        created.slots[1].0,
                        created.slots[1].1,
                    ))),
                ],
                handles: Mutex::new(created.handles),
            });
            let previous = self
                .channels
                .recover_lock()
                .insert((label.clone(), kind), entry);
            if let Some(old) = previous {
                close_entry(window.app_handle(), &label, old);
            }
            Ok(ShmAttachReply {
                supported: true,
                channel: kind.as_str().to_owned(),
                channel_id: kind.id(),
                generation,
                slot_count: SLOT_COUNT,
                slot_capacity: kind.slot_capacity(),
                header_bytes: SHM_HEADER_BYTES,
            })
        }
    }
}

fn close_entry(app: &AppHandle, label: &str, entry: Arc<ChannelEntry>) {
    entry.disarm();
    #[cfg(windows)]
    {
        let handles = std::mem::take(&mut *entry.handles.recover_lock());
        com_handle::close_handles(app, label, handles);
    }
    #[cfg(not(windows))]
    {
        let _ = (app, label);
    }
}

pub fn attach(window: &WebviewWindow, kind: ShmChannelKind) -> Result<ShmAttachReply, String> {
    window
        .app_handle()
        .state::<WebViewShmRegistry>()
        .attach_window(window, kind)
}

pub fn release_channel(app: &AppHandle, label: &str, kind: Option<ShmChannelKind>) {
    let Some(registry) = app.try_state::<WebViewShmRegistry>() else {
        return;
    };
    let removed: Vec<Arc<ChannelEntry>> = {
        let mut map = registry.channels.recover_lock();
        match kind {
            Some(target) => map.remove(&(label.to_owned(), target)).into_iter().collect(),
            None => {
                let keys: Vec<_> = map
                    .keys()
                    .filter(|(win, _)| win == label)
                    .cloned()
                    .collect();
                keys.into_iter().filter_map(|k| map.remove(&k)).collect()
            }
        }
    };
    for entry in removed {
        close_entry(app, label, entry);
    }
}

pub fn release_all(app: &AppHandle) {
    let Some(registry) = app.try_state::<WebViewShmRegistry>() else {
        return;
    };
    let removed: Vec<(String, Arc<ChannelEntry>)> = {
        let mut map = registry.channels.recover_lock();
        map.drain().map(|((label, _), entry)| (label, entry)).collect()
    };
    for (label, entry) in removed {
        close_entry(app, &label, entry);
    }
}

pub fn is_valid_preview_version(version: &str) -> bool {
    version.len() == 32 && version.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_preview_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 256 || path.contains("..") {
        return false;
    }
    let valid_prefix = path.starts_with("/api/tasks/v1/")
        || [
            "/api/anima/jobs/",
            "/api/creative/jobs/",
            "/api/qwen/jobs/",
            "/api/keyframe/jobs/",
            "/api/moss/jobs/",
            "/api/manga/jobs/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix));
    if !valid_prefix {
        return false;
    }
    path.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"/_-".contains(&b))
}

fn has_reparse_or_symlink(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn hex_prefix_u64(hex_str: &str) -> u64 {
    let mut bytes = [0u8; 8];
    let raw = hex_str.as_bytes();
    let nibble = |b: u8| -> u8 {
        match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => 0,
        }
    };
    for i in 0..8 {
        if i * 2 + 1 < raw.len() {
            bytes[i] = (nibble(raw[i * 2]) << 4) | nibble(raw[i * 2 + 1]);
        }
    }
    u64::from_le_bytes(bytes)
}

#[derive(Debug)]
struct VerifiedRkyvSlice {
    file: std::fs::File,
    payload_file_offset: u64,
    payload_len: usize,
    content_tag_lo: u64,
}

fn open_verified_rkyv_slice(
    cache_dir: &Path,
    file_name: &str,
    expected_stamp: &[u8; 32],
    expected_archive_len: u64,
    payload_offset: u64,
    payload_len: u64,
) -> Option<VerifiedRkyvSlice> {
    if expected_archive_len == 0
        || expected_archive_len > protocol::MAX_ARCHIVE_BYTES as u64
        || payload_len == 0
        || payload_offset.checked_add(payload_len)? > expected_archive_len
    {
        return None;
    }
    let payload_len_usize = usize::try_from(payload_len).ok()?;
    if payload_len_usize > CATALOG_SLOT_CAPACITY - SHM_HEADER_BYTES {
        return None;
    }
    if has_reparse_or_symlink(cache_dir) {
        return None;
    }
    let path: PathBuf = cache_dir.join(file_name);
    if has_reparse_or_symlink(&path) {
        return None;
    }
    let mut file = std::fs::File::open(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() != (RKYV_HEAD_BYTES as u64).checked_add(expected_archive_len)? {
        return None;
    }
    let mut head = [0u8; RKYV_HEAD_BYTES];
    file.read_exact(&mut head).ok()?;
    if protocol::SnapshotHeader::for_stamp(&head, expected_stamp)?.archive_len != expected_archive_len {
        return None;
    }
    let payload_file_offset = (RKYV_HEAD_BYTES as u64).checked_add(payload_offset)?;
    let content_tag_lo = u64::from_le_bytes(expected_stamp[..8].try_into().ok()?);
    Some(VerifiedRkyvSlice {
        file,
        payload_file_offset,
        payload_len: payload_len_usize,
        content_tag_lo,
    })
}

struct PackedSliceInput {
    name: String,
    verified: VerifiedRkyvSlice,
    etag: Option<String>,
    version: String,
}

struct PackedSliceMeta {
    offset: u32,
    length: u32,
    etag: Option<String>,
    version: String,
}

fn pack_verified_slices_into_slot(
    slot: &mut MappedSlot,
    channel_id: u8,
    slot_index: u8,
    frame_version: u64,
    inputs: &mut [PackedSliceInput],
) -> Result<(u64, u32, HashMap<String, PackedSliceMeta>), String> {
    let max_payload = slot.capacity.saturating_sub(SHM_HEADER_BYTES);
    let mut fitting: Vec<(usize, u32, u32)> = Vec::with_capacity(inputs.len());
    let mut packed_len = 0usize;
    let mut combined_tag = 0u64;
    for (idx, item) in inputs.iter().enumerate() {
        let len = item.verified.payload_len;
        if len == 0 || len > max_payload.saturating_sub(packed_len) {
            continue;
        }
        let Ok(offset_u32) = u32::try_from(packed_len) else {
            continue;
        };
        let Ok(len_u32) = u32::try_from(len) else {
            continue;
        };
        fitting.push((idx, offset_u32, len_u32));
        packed_len += len;
        combined_tag ^= item.verified.content_tag_lo;
    }
    if fitting.is_empty() || packed_len == 0 {
        return Err("SHM_BATCH_EMPTY".into());
    }
    let meta = FrameMeta {
        channel_id,
        slot_index,
        frame_version,
        payload_format: FORMAT_BATCH_JSON_UTF8,
        payload_length: packed_len as u32,
        width: 0,
        height: 0,
        stride: 0,
        flags: FLAG_READ_ONLY_SNAPSHOT | FLAG_HAS_TAG,
        content_tag_lo: combined_tag,
    };
    let (seq, actual_len) = slot.write_frame(meta, Some(packed_len), |dest| {
        for &(idx, offset, length) in &fitting {
            let start = offset as usize;
            let end = start + length as usize;
            let verified = &mut inputs[idx].verified;
            verified
                .file
                .seek(SeekFrom::Start(verified.payload_file_offset))
                .map_err(|e| format!("SHM_RKYV_SEEK: {e}"))?;
            verified
                .file
                .read_exact(&mut dest[start..end])
                .map_err(|e| format!("SHM_RKYV_READ: {e}"))?;
        }
        Ok(packed_len)
    })?;
    let mut map = HashMap::with_capacity(fitting.len());
    for (idx, offset, length) in fitting {
        let entry = &inputs[idx];
        map.insert(
            entry.name.clone(),
            PackedSliceMeta {
                offset,
                length,
                etag: entry.etag.clone(),
                version: entry.version.clone(),
            },
        );
    }
    Ok((seq, actual_len, map))
}

pub async fn read_catalog_slice(
    window: WebviewWindow,
    name: String,
) -> Result<ShmFrameReceipt, String> {
    if !is_valid_catalog_name(&name) {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
    }
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    let url = window.url().map_err(|_| "SHM_ORIGIN_DENIED".to_string())?;
    if !crate::main_shared::is_gateway_origin(&app, &url) {
        return Err("SHM_ORIGIN_DENIED".into());
    }
    let source_origin = url.origin().ascii_serialization();
    let Some(entry) = app
        .state::<WebViewShmRegistry>()
        .get_channel(&label, ShmChannelKind::Catalog)
    else {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
    };

    let (source_profile_id, cache_dir) = {
        let state = app.state::<crate::state::AppState>();
        (
            state.paths.source_profile_id.clone(),
            state.paths.runtime_root.join("content").join(protocol::CACHE_DIRECTORY),
        )
    };
    let host_reply = {
        let gateway = app.state::<crate::gateway::GatewaySupervisor>();
        let Ok(Some(reply)) = gateway
            .host_request_async(serde_json::json!({
                "action": protocol::SLICE_ACTION,
                "name": name,
                "windowId": label,
                "origin": source_origin,
                "sourceProfileId": source_profile_id,
            }))
            .await
        else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
        };
        reply
    };

    tauri::async_runtime::spawn_blocking(move || {
        let Some(slice) = serde_json::from_value::<protocol::SliceReply<serde_json::Value>>(host_reply.payload)
            .ok().and_then(protocol::SliceReply::into_slice)
        else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
        };
        if slice.file_name != format!("{name}.rkyv") {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
        }
        let Some(expected_stamp) = slice.stamp() else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
        };
        let Some(mut verified) = open_verified_rkyv_slice(
            &cache_dir,
            &slice.file_name,
            &expected_stamp,
            slice.archive_len,
            slice.payload_offset,
            slice.payload_len,
        ) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog));
        };

        let (slot_index, frame_version, slot_arc) = entry.select_slot();
        let meta = FrameMeta {
            channel_id: entry.kind.id(),
            slot_index,
            frame_version,
            payload_format: FORMAT_JSON_UTF8,
            payload_length: verified.payload_len as u32,
            width: 0,
            height: 0,
            stride: 0,
            flags: FLAG_READ_ONLY_SNAPSHOT | FLAG_HAS_TAG,
            content_tag_lo: verified.content_tag_lo,
        };
        let mut slot = slot_arc.recover_lock();
        let written = slot.write_frame(meta, Some(verified.payload_len), |dest| {
            verified
                .file
                .seek(SeekFrom::Start(verified.payload_file_offset))
                .map_err(|e| format!("SHM_RKYV_SEEK: {e}"))?;
            verified
                .file
                .read_exact(&mut dest[..verified.payload_len])
                .map_err(|e| format!("SHM_RKYV_READ: {e}"))?;
            Ok(verified.payload_len)
        });
        match written {
            Ok((seq, actual_len)) => Ok(ShmFrameReceipt {
                ok: true,
                fallback: false,
                channel: ShmChannelKind::Catalog.as_str().to_owned(),
                generation: entry.generation,
                slot_index,
                frame_version,
                seq,
                payload_format: FORMAT_JSON_UTF8,
                payload_length: actual_len,
                width: 0,
                height: 0,
                stride: 0,
                etag: slice.etag.as_str().map(str::to_owned),
                version: Some(slice.stamp_hex),
            }),
            Err(_) => Ok(ShmFrameReceipt::fallback(ShmChannelKind::Catalog)),
        }
    })
    .await
    .map_err(|_| "SHM_CATALOG_WORKER_FAILED".to_string())?
}

pub async fn read_catalog_batch(
    window: WebviewWindow,
    names: Vec<String>,
) -> Result<ShmBatchCatalogReceipt, String> {
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    let url = window.url().map_err(|_| "SHM_ORIGIN_DENIED".to_string())?;
    if !crate::main_shared::is_gateway_origin(&app, &url) {
        return Err("SHM_ORIGIN_DENIED".into());
    }
    if names.is_empty() || names.len() > protocol::MAX_BATCH_SLICES {
        return Ok(ShmBatchCatalogReceipt::fallback(&names));
    }
    let mut valid_unique = Vec::with_capacity(names.len());
    for name in &names {
        if is_valid_catalog_name(name) && !valid_unique.iter().any(|existing: &String| existing == name) {
            valid_unique.push(name.clone());
        }
    }
    if valid_unique.is_empty() {
        return Ok(ShmBatchCatalogReceipt::fallback(&names));
    }
    let source_origin = url.origin().ascii_serialization();
    let Some(entry) = app
        .state::<WebViewShmRegistry>()
        .get_channel(&label, ShmChannelKind::Catalog)
    else {
        return Ok(ShmBatchCatalogReceipt::fallback(&names));
    };

    let (source_profile_id, cache_dir) = {
        let state = app.state::<crate::state::AppState>();
        (
            state.paths.source_profile_id.clone(),
            state.paths.runtime_root.join("content").join(protocol::CACHE_DIRECTORY),
        )
    };
    let host_reply = {
        let gateway = app.state::<crate::gateway::GatewaySupervisor>();
        let Ok(Some(reply)) = gateway
            .host_request_async(serde_json::json!({
                "action": protocol::SLICE_BATCH_ACTION,
                "names": valid_unique,
                "windowId": label,
                "origin": source_origin,
                "sourceProfileId": source_profile_id,
            }))
            .await
        else {
            return Ok(ShmBatchCatalogReceipt::fallback(&names));
        };
        reply
    };

    tauri::async_runtime::spawn_blocking(move || {
        let Ok(batch) = serde_json::from_value::<protocol::BatchSliceReply<serde_json::Value>>(
            host_reply.payload,
        ) else {
            return Ok(ShmBatchCatalogReceipt::fallback(&names));
        };
        let mut by_name = HashMap::with_capacity(batch.slices.len());
        for reply in batch.slices {
            let reply_name = reply.name.clone();
            if let Some(slice) = reply.into_slice() {
                by_name.insert(reply_name, slice);
            }
        }
        let mut inputs = Vec::with_capacity(valid_unique.len());
        for name in &valid_unique {
            let Some(slice) = by_name.remove(name) else {
                continue;
            };
            if slice.file_name != format!("{name}.rkyv") {
                continue;
            }
            let Some(expected_stamp) = slice.stamp() else {
                continue;
            };
            let Some(verified) = open_verified_rkyv_slice(
                &cache_dir,
                &slice.file_name,
                &expected_stamp,
                slice.archive_len,
                slice.payload_offset,
                slice.payload_len,
            ) else {
                continue;
            };
            inputs.push(PackedSliceInput {
                name: name.clone(),
                verified,
                etag: slice.etag.as_str().map(str::to_owned),
                version: slice.stamp_hex,
            });
        }
        if inputs.is_empty() {
            return Ok(ShmBatchCatalogReceipt::fallback(&names));
        }

        let (slot_index, frame_version, slot_arc) = entry.select_slot();
        let mut slot = slot_arc.recover_lock();
        let packed = pack_verified_slices_into_slot(
            &mut slot,
            entry.kind.id(),
            slot_index,
            frame_version,
            &mut inputs,
        );
        match packed {
            Ok((seq, actual_len, packed_map)) => {
                let items = names
                    .into_iter()
                    .map(|name| match packed_map.get(&name) {
                        Some(meta) => ShmBatchCatalogItem {
                            name,
                            ok: true,
                            fallback: false,
                            offset: meta.offset,
                            length: meta.length,
                            etag: meta.etag.clone(),
                            version: Some(meta.version.clone()),
                        },
                        None => ShmBatchCatalogItem::fallback(name),
                    })
                    .collect();
                Ok(ShmBatchCatalogReceipt {
                    ok: true,
                    fallback: false,
                    channel: ShmChannelKind::Catalog.as_str().to_owned(),
                    generation: entry.generation,
                    slot_index,
                    frame_version,
                    seq,
                    payload_format: FORMAT_BATCH_JSON_UTF8,
                    payload_length: actual_len,
                    items,
                })
            }
            Err(_) => Ok(ShmBatchCatalogReceipt::fallback(&names)),
        }
    })
    .await
    .map_err(|_| "SHM_CATALOG_WORKER_FAILED".to_string())?
}

pub async fn read_preview_frame(
    window: WebviewWindow,
    path: String,
    version: String,
    session_token: Option<String>,
) -> Result<ShmFrameReceipt, String> {
    crate::bootstrap::require_atelier(&window)?;
    if !is_valid_preview_path(&path) || !is_valid_preview_version(&version) {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
    }
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let (entry, client, gateway_url) = {
        let registry = app.state::<WebViewShmRegistry>();
        let Some(entry) = registry.get_channel(&label, ShmChannelKind::Preview) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        };
        let gateway_url = app.state::<crate::state::AppState>().gateway_url();
        if !gateway_url.starts_with("http://127.0.0.1:") {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        }
        (entry, registry.preview_http.clone(), gateway_url)
    };

    let suffix = if path.starts_with("/api/tasks/v1/") {
        "&summary=true"
    } else {
        ""
    };
    let target_url = format!("{gateway_url}{path}?previewFrame={version}&previewFormat=rgba8{suffix}");
    let mut req = client
        .get(&target_url)
        .header("Accept", "application/vnd.huiyu.rgba8, image/jpeg");
    if let Some(token) = session_token.filter(|v| !v.is_empty() && v.len() <= 1024) {
        req = req.header("x-aics-workspace-session", token);
    }
    let Ok(mut response) = req.send().await else {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
    };
    if !response.status().is_success() {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let is_rgba = content_type.eq_ignore_ascii_case("application/vnd.huiyu.rgba8");
    let is_jpeg = content_type.eq_ignore_ascii_case("image/jpeg");
    if !is_rgba && !is_jpeg {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
    }
    let is_final = response
        .headers()
        .get("x-preview-final")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == "1");
    let (payload_format, width, height, stride, max_bytes, exact_bytes) = if is_rgba {
        let parse_u32 = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u32>().ok())
        };
        let (Some(w), Some(h)) = (parse_u32("x-preview-width"), parse_u32("x-preview-height")) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        };
        let Some(stride) = w.checked_mul(4) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        };
        let Some(expected_len) = (stride as usize).checked_mul(h as usize) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        };
        if w == 0 || h == 0 || expected_len == 0 || expected_len > MAX_PREVIEW_RGBA_BYTES {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        }
        (FORMAT_RGBA8, w, h, stride, expected_len, Some(expected_len))
    } else {
        (FORMAT_JPEG, 0, 0, 0, MAX_PREVIEW_BYTES, None)
    };
    let content_length = response.content_length();
    if let Some(len) = content_length {
        let Ok(len_usize) = usize::try_from(len) else { return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview)); };
        if len_usize == 0 || len_usize > max_bytes || exact_bytes.is_some_and(|want| len_usize != want) {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        }
    }

    // Stream bounded chunks from loopback, then copy straight into the double-buffered SHM slot.
    let mut chunks = Vec::with_capacity(if is_rgba { 16 } else { 4 });
    let mut total_len: usize = 0;
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview)),
        };
        if chunk.is_empty() {
            continue;
        }
        let Some(next_total) = total_len.checked_add(chunk.len()) else {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        };
        if next_total > max_bytes {
            return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
        }
        total_len = next_total;
        chunks.push(chunk);
    }
    if total_len == 0 || exact_bytes.is_some_and(|want| total_len != want)
        || content_length.is_some_and(|want| total_len as u64 != want) {
        return Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview));
    }

    let (slot_index, frame_version, slot_arc) = entry.select_slot();
    let mut flags = FLAG_READ_ONLY_SNAPSHOT | FLAG_HAS_TAG;
    if is_final {
        flags |= FLAG_FINAL_FRAME;
    }
    let meta = FrameMeta {
        channel_id: entry.kind.id(),
        slot_index,
        frame_version,
        payload_format,
        payload_length: total_len as u32,
        width,
        height,
        stride,
        flags,
        content_tag_lo: hex_prefix_u64(&version),
    };
    let mut slot = slot_arc.recover_lock();
    let written = slot.write_frame(meta, Some(total_len), |dest| {
        let mut cursor = 0usize;
        for chunk in &chunks {
            let bytes: &[u8] = chunk.as_ref();
            let len = bytes.len();
            dest[cursor..cursor + len].copy_from_slice(bytes);
            cursor += len;
        }
        Ok(cursor)
    });
    match written {
        Ok((seq, actual_len)) => Ok(ShmFrameReceipt {
            ok: true,
            fallback: false,
            channel: ShmChannelKind::Preview.as_str().to_owned(),
            generation: entry.generation,
            slot_index,
            frame_version,
            seq,
            payload_format,
            payload_length: actual_len,
            width,
            height,
            stride,
            etag: None,
            version: Some(version),
        }),
        Err(_) => Ok(ShmFrameReceipt::fallback(ShmChannelKind::Preview)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[repr(C, align(64))]
    struct AlignedBuf<const N: usize>([u8; N]);

    #[test]
    fn slot_seqlock_header_roundtrip_and_bounds() {
        let mut mem = AlignedBuf([0u8; 1024]);
        let mut slot = MappedSlot::new(mem.0.as_mut_ptr(), mem.0.len());
        let payload = b"{\"ok\":true,\"items\":[1,2,3]}";
        let meta = FrameMeta {
            channel_id: ShmChannelKind::Catalog.id(),
            slot_index: 0,
            frame_version: 7,
            payload_format: FORMAT_JSON_UTF8,
            payload_length: payload.len() as u32,
            width: 0,
            height: 0,
            stride: 0,
            flags: FLAG_READ_ONLY_SNAPSHOT | FLAG_HAS_TAG,
            content_tag_lo: 0x0102_0304_0506_0708,
        };
        let (seq, len) = slot
            .write_frame(meta, Some(payload.len()), |dst| {
                dst[..payload.len()].copy_from_slice(payload);
                Ok(payload.len())
            })
            .expect("slot write should succeed");
        assert_eq!(seq, 2);
        assert_eq!(seq & 1, 0);
        assert_eq!(len as usize, payload.len());

        let decoded = decode_header(&mem.0).expect("header should decode");
        assert_eq!(decoded.protocol_version, SHM_PROTOCOL_VERSION);
        assert_eq!(decoded.channel_id, ShmChannelKind::Catalog.id());
        assert_eq!(decoded.slot_index, 0);
        assert_eq!(decoded.seq_begin, seq);
        assert_eq!(decoded.seq_end, seq);
        assert_eq!(decoded.frame_version, 7);
        assert_eq!(decoded.payload_format, FORMAT_JSON_UTF8);
        assert_eq!(decoded.payload_length as usize, payload.len());
        assert_eq!(decoded.content_tag_lo, 0x0102_0304_0506_0708);
        assert_eq!(&mem.0[SHM_HEADER_BYTES..SHM_HEADER_BYTES + payload.len()], payload);

        // Overflow payload must be rejected before mutating seq_end.
        assert!(slot
            .write_frame(meta, Some(mem.0.len()), |_| Ok(mem.0.len()))
            .is_err());

        // Closing the slot must prevent any subsequent writes.
        slot.close_mapping();
        assert!(slot
            .write_frame(meta, Some(4), |dst| {
                dst[..4].copy_from_slice(b"test");
                Ok(4)
            })
            .is_err());
    }

    #[test]
    fn rkyv_slice_validation_checks_magic_stamp_and_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = [0xABu8; 32];
        let payload = br#"{"characters":["nene","natsume"]}"#;
        let archive = [b"PAD0".as_slice(), payload.as_slice(), b"TAIL".as_slice()].concat();
        let mut head = [0u8; RKYV_HEAD_BYTES];
        head[..8].copy_from_slice(RKYV_MAGIC);
        head[8..16].copy_from_slice(&(archive.len() as u64).to_le_bytes());
        head[16..48].copy_from_slice(&stamp);
        let path = dir.path().join("characters.json.rkyv");
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(&head).unwrap();
        file.write_all(&archive).unwrap();
        drop(file);

        let mut verified = open_verified_rkyv_slice(
            dir.path(),
            "characters.json.rkyv",
            &stamp,
            archive.len() as u64,
            4,
            payload.len() as u64,
        )
        .expect("valid rkyv slice should open");
        let mut out = vec![0u8; verified.payload_len];
        verified
            .file
            .seek(SeekFrom::Start(verified.payload_file_offset))
            .unwrap();
        verified.file.read_exact(&mut out).unwrap();
        assert_eq!(out.as_slice(), payload);

        // Stale stamp rejected.
        assert!(open_verified_rkyv_slice(
            dir.path(),
            "characters.json.rkyv",
            &[0xCDu8; 32],
            archive.len() as u64,
            4,
            payload.len() as u64,
        )
        .is_none());

        // Out-of-bounds slice rejected.
        assert!(open_verified_rkyv_slice(
            dir.path(),
            "characters.json.rkyv",
            &stamp,
            archive.len() as u64,
            archive.len() as u64,
            8,
        )
        .is_none());
    }

    #[test]
    fn path_and_version_allowlists_reject_traversal() {
        assert!(is_valid_catalog_name("characters.json"));
        assert!(!is_valid_catalog_name("../characters.json"));
        assert!(!is_valid_catalog_name("secrets.json"));

        assert!(is_valid_preview_path("/api/anima/jobs/abc_123-def"));
        assert!(is_valid_preview_path("/api/tasks/v1/550e8400-e29b-41d4-a716-446655440000"));
        assert!(!is_valid_preview_path("/api/anima/jobs/../secrets"));
        assert!(!is_valid_preview_path("http://evil.example/api/anima/jobs/1"));

        assert!(is_valid_preview_version("0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_preview_version("0123456789ABCDEF0123456789abcdef"));
        assert!(!is_valid_preview_version("short"));
    }

    #[test]
    fn batch_packing_commits_single_seqlock_and_marks_overflow_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let write_slice = |file_name: &str, stamp_byte: u8, payload: &[u8]| {
            let stamp = [stamp_byte; 32];
            let mut head = [0u8; RKYV_HEAD_BYTES];
            head[..8].copy_from_slice(RKYV_MAGIC);
            head[8..16].copy_from_slice(&(payload.len() as u64).to_le_bytes());
            head[16..48].copy_from_slice(&stamp);
            let mut f = std::fs::File::create(dir.path().join(file_name)).unwrap();
            f.write_all(&head).unwrap();
            f.write_all(payload).unwrap();
            drop(f);
            open_verified_rkyv_slice(
                dir.path(),
                file_name,
                &stamp,
                payload.len() as u64,
                0,
                payload.len() as u64,
            )
            .unwrap()
        };

        let p1 = br#"{"a":1}"#;
        let p2 = br#"{"b":22222}"#;
        let p3 = [b'x'; 80];
        let mut inputs = vec![
            PackedSliceInput {
                name: "characters.json".into(),
                verified: write_slice("characters.json.rkyv", 0x11, p1),
                etag: Some("\"e1\"".into()),
                version: "11".repeat(32),
            },
            PackedSliceInput {
                name: "scenes.json".into(),
                verified: write_slice("scenes.json.rkyv", 0x22, p2),
                etag: Some("\"e2\"".into()),
                version: "22".repeat(32),
            },
            PackedSliceInput {
                name: "tags.json".into(),
                verified: write_slice("tags.json.rkyv", 0x33, &p3),
                etag: None,
                version: "33".repeat(32),
            },
        ];

        // 64B header + 40B payload capacity: p1 (7B) + p2 (11B) fit; p3 (80B) overflows.
        let mut mem = AlignedBuf([0u8; SHM_HEADER_BYTES + 40]);
        let mut slot = MappedSlot::new(mem.0.as_mut_ptr(), mem.0.len());
        let (seq, total_len, packed) = pack_verified_slices_into_slot(
            &mut slot,
            ShmChannelKind::Catalog.id(),
            0,
            1,
            &mut inputs,
        )
        .expect("batch pack should succeed for fitting items");

        assert_eq!(seq, 2);
        assert_eq!(total_len as usize, p1.len() + p2.len());
        let decoded = decode_header(&mem.0).expect("header should decode");
        assert_eq!(decoded.payload_format, FORMAT_BATCH_JSON_UTF8);
        assert_eq!(decoded.payload_length, total_len);
        assert_eq!(decoded.seq_begin, decoded.seq_end);

        let m1 = packed.get("characters.json").expect("p1 packed");
        let m2 = packed.get("scenes.json").expect("p2 packed");
        assert!(!packed.contains_key("tags.json"), "overflow item must be skipped");
        let payload_area = &mem.0[SHM_HEADER_BYTES..SHM_HEADER_BYTES + total_len as usize];
        assert_eq!(&payload_area[m1.offset as usize..(m1.offset + m1.length) as usize], p1);
        assert_eq!(&payload_area[m2.offset as usize..(m2.offset + m2.length) as usize], p2);
    }
}
