//! Bounded, read-only probes for local Anima and LoRA weight headers.
//!
//! This module deliberately stops at the format header. It never maps or loads
//! tensor payloads, and it does not replace the pinned model manifest/SHA
//! verification used by the runtime.

use serde_json::Value;
use std::{
    collections::BTreeSet,
    fmt,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
};

/// Maximum format header accepted by this probe. The body is never read.
pub const MAX_HEADER_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum complete weight file accepted for a header-only probe.
///
/// Current Anima 2B/2.9B checkpoints and character LoRAs fit comfortably below
/// this bound. This is a probe safety boundary, not an asset allow-list: the
/// signed model manifest remains authoritative for loading.
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024 * 1024;
// Compatibility aliases for callers that prefer the conventional SIZE names.
pub const MAX_HEADER_SIZE: u64 = MAX_HEADER_BYTES;
pub const MAX_WEIGHT_BYTES: u64 = MAX_FILE_BYTES;

const MAX_PREFIX_BYTES: usize = MAX_HEADER_BYTES as usize + 64;
const MAX_TENSOR_COUNT: u64 = 1_000_000;
const MAX_GGUF_METADATA: u64 = 1_000_000;
const MAX_GGUF_ARRAY_ITEMS: u64 = 1_000_000;
const MAX_STRING_BYTES: u64 = 64 * 1024;
const MAX_DIMS: u32 = 32;
const MAX_DIM: u64 = 1_000_000_000;
const MAX_ELEMENTS: u64 = 1_000_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProbeError {
    Io(io::ErrorKind),
    PrefixTooLarge,
    FileTooLarge,
    HeaderTooLarge,
    Truncated,
    UnknownFormat,
    InvalidUtf8,
    InvalidJson,
    InvalidLayout,
    UnsupportedGgufVersion,
    UnsafeFilename,
}

impl fmt::Display for ProbeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            Self::Io(_) => "unable to read weight file",
            Self::PrefixTooLarge => "probe prefix exceeds the bounded header window",
            Self::FileTooLarge => "weight file exceeds the probe size bound",
            Self::HeaderTooLarge => "weight header exceeds 16 MiB",
            Self::Truncated => "weight header is truncated",
            Self::UnknownFormat => "unsupported weight format",
            Self::InvalidUtf8 => "weight header contains invalid UTF-8",
            Self::InvalidJson => "safetensors header is not valid JSON",
            Self::InvalidLayout => "weight header layout is invalid",
            Self::UnsupportedGgufVersion => "unsupported GGUF version",
            Self::UnsafeFilename => "unsafe weight filename",
        };
        f.write_str(text)
    }
}

impl std::error::Error for ProbeError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WeightFormat {
    Safetensors,
    Gguf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WeightKind {
    Anima2B,
    Anima29B,
    Lora,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeaderProbe {
    pub format: WeightFormat,
    pub kind: WeightKind,
    pub file_bytes: u64,
    pub header_bytes: u64,
    pub tensor_count: u64,
    pub metadata_count: u64,
    pub gguf_version: Option<u32>,
}

pub fn validate_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn is_valid_sha256(value: &str) -> bool {
    validate_sha256(value)
}

/// Check a basename without touching the filesystem. Path separators, control
/// characters, Windows device names, trailing dots/spaces, and unknown weight
/// extensions are rejected.
pub fn validate_filename(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name == "."
        || name == ".."
        || name.ends_with('.')
        || name.ends_with(' ')
        || name.bytes().any(|byte| byte == 0 || byte < 0x20 || byte == 0x7f)
        || name.contains('/')
        || name.contains('\\')
    {
        return false;
    }
    let Some((stem, extension)) = name.rsplit_once('.') else {
        return false;
    };
    if stem.is_empty()
        || !matches!(extension.to_ascii_lowercase().as_str(), "safetensors" | "gguf")
    {
        return false;
    }
    let device = stem.to_ascii_uppercase();
    if matches!(device.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return false;
    }
    if (device.starts_with("COM") || device.starts_with("LPT"))
        && device.len() == 4
        && device.as_bytes()[3].is_ascii_digit()
    {
        return false;
    }
    true
}

pub fn filename_is_safe(name: &str) -> bool {
    validate_filename(name)
}

/// Lexically join a model-root and a relative filename. This is intentionally
/// pure: callers still need their normal no-reparse/open lease before reading.
pub fn safe_model_path(root: &Path, relative: &Path) -> Option<PathBuf> {
    if !root.is_absolute() || relative.is_absolute() {
        return None;
    }
    let mut result = root.to_owned();
    let mut saw_name = false;
    for component in relative.components() {
        match component {
            Component::Normal(value) => {
                if value.to_str()?.bytes().any(|byte| byte == 0) {
                    return None;
                }
                result.push(value);
                saw_name = true;
            }
            Component::CurDir | Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return None;
            }
        }
    }
    if !saw_name {
        return None;
    }
    let file_name = result.file_name()?.to_str()?;
    validate_filename(file_name).then_some(result)
}

pub fn validate_model_path(root: &Path, relative: &Path) -> bool {
    safe_model_path(root, relative).is_some()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LeaseSnapshot {
    pub path: PathBuf,
    pub file_name: String,
    pub bytes: u64,
    pub sha256: String,
    pub modified_ns: i128,
    pub file_id: u128,
}

pub type LeaseState = LeaseSnapshot;
pub type FileLeaseIdentity = LeaseSnapshot;

impl LeaseSnapshot {
    pub fn well_formed(&self) -> bool {
        self.path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name == self.file_name)
            && validate_filename(&self.file_name)
            && validate_sha256(&self.sha256)
            && self.bytes > 0
            && self.bytes <= MAX_FILE_BYTES
    }
}

pub fn lease_unchanged(before: &LeaseSnapshot, after: &LeaseSnapshot) -> bool {
    before.well_formed()
        && after.well_formed()
        && before.path == after.path
        && before.file_name == after.file_name
        && before.bytes == after.bytes
        && before.sha256.eq_ignore_ascii_case(&after.sha256)
        && before.modified_ns == after.modified_ns
        && before.file_id == after.file_id
}

pub fn lease_changed(before: &LeaseSnapshot, after: &LeaseSnapshot) -> bool {
    !lease_unchanged(before, after)
}

pub fn lease_is_unchanged(before: &LeaseSnapshot, after: &LeaseSnapshot) -> bool {
    lease_unchanged(before, after)
}

pub fn identity_matches(
    snapshot: &LeaseSnapshot,
    path: &Path,
    file_name: &str,
    bytes: u64,
    sha256: &str,
) -> bool {
    snapshot.well_formed()
        && path == snapshot.path
        && file_name == snapshot.file_name
        && bytes == snapshot.bytes
        && validate_sha256(sha256)
        && sha256.eq_ignore_ascii_case(&snapshot.sha256)
}

#[derive(Default)]
struct Hints {
    anima: bool,
    two_b: bool,
    two_nine: bool,
    lora: bool,
    lora_markers: u8,
    blocks: BTreeSet<u32>,
}

impl Hints {
    fn feed_filename(&mut self, name: &str) {
        self.feed_text(name, false);
    }

    fn feed_text(&mut self, text: &str, tensor_name: bool) {
        let lower = text.to_ascii_lowercase();
        if lower.contains("anima") || lower.contains("cosmos") || lower.contains("net.blocks.") {
            self.anima = true;
        }
        if lower.contains("2.9b")
            || lower.contains("29b")
            || lower.contains("cosmos29")
            || lower.contains("cosmos-29")
        {
            self.anima = true;
            self.two_nine = true;
        }
        if lower.contains("2b") || lower.contains("cosmos2b") || lower.contains("cosmos-2b") {
            self.two_b = true;
        }
        if lower.contains("lora") {
            self.lora = true;
        }
        if tensor_name
            && (lower.contains("lora_a")
                || lower.contains("lora_b")
                || lower.contains("lora_up")
                || lower.contains("lora_down")
                || lower.contains("lora_te")
                || lower.contains("lora_unet"))
        {
            self.lora = true;
            self.lora_markers = self.lora_markers.saturating_add(1);
        }
        if let Some(rest) = lower.strip_prefix("net.blocks.") {
            let digits = rest.split('.').next().unwrap_or_default();
            if !digits.is_empty()
                && digits.len() <= 8
                && digits.bytes().all(|byte| byte.is_ascii_digit())
                && let Ok(block) = digits.parse::<u32>()
            {
                self.anima = true;
                self.blocks.insert(block);
            }
        }
    }

    fn classify(self) -> WeightKind {
        if self.lora && self.lora_markers > 0 {
            return WeightKind::Lora;
        }
        if !self.anima {
            return WeightKind::Unknown;
        }
        if self.two_nine || self.blocks.len() >= 40 {
            return WeightKind::Anima29B;
        }
        if self.two_b || self.blocks.len() == 28 {
            return WeightKind::Anima2B;
        }
        WeightKind::Unknown
    }
}

fn check_file_size(file_bytes: u64) -> Result<(), ProbeError> {
    if file_bytes == 0 || file_bytes > MAX_FILE_BYTES {
        return Err(ProbeError::FileTooLarge);
    }
    Ok(())
}

pub fn probe_file(
    file: &mut File,
    file_name: Option<&str>,
) -> Result<HeaderProbe, ProbeError> {
    let file_bytes = file
        .metadata()
        .map_err(|error| ProbeError::Io(error.kind()))?
        .len();
    check_file_size(file_bytes)?;
    let prefix_len = usize::try_from(file_bytes.min(MAX_PREFIX_BYTES as u64))
        .map_err(|_| ProbeError::PrefixTooLarge)?;
    let mut prefix = vec![0; prefix_len];
    file.seek(SeekFrom::Start(0))
        .map_err(|error| ProbeError::Io(error.kind()))?;
    file.read_exact(&mut prefix)
        .map_err(|error| ProbeError::Io(error.kind()))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|error| ProbeError::Io(error.kind()))?;
    probe_header(&prefix, file_bytes, file_name)
}

pub fn probe_header(
    prefix: &[u8],
    file_bytes: u64,
    file_name: Option<&str>,
) -> Result<HeaderProbe, ProbeError> {
    check_file_size(file_bytes)?;
    if prefix.len() > MAX_PREFIX_BYTES {
        return Err(ProbeError::PrefixTooLarge);
    }
    if let Some(name) = file_name {
        if !validate_filename(name) {
            return Err(ProbeError::UnsafeFilename);
        }
    }
    if prefix.starts_with(b"GGUF") {
        return probe_gguf(prefix, file_bytes, file_name);
    }
    probe_safetensors(prefix, file_bytes, file_name)
}

fn probe_safetensors(
    prefix: &[u8],
    file_bytes: u64,
    file_name: Option<&str>,
) -> Result<HeaderProbe, ProbeError> {
    if prefix.len() < 8 {
        return Err(ProbeError::Truncated);
    }
    let header_bytes = u64::from_le_bytes(
        prefix[..8]
            .try_into()
            .map_err(|_| ProbeError::Truncated)?,
    );
    if header_bytes == 0 {
        return Err(ProbeError::InvalidLayout);
    }
    if header_bytes > MAX_HEADER_BYTES {
        return Err(ProbeError::HeaderTooLarge);
    }
    let end = 8_u64
        .checked_add(header_bytes)
        .ok_or(ProbeError::HeaderTooLarge)?;
    if end > file_bytes {
        return Err(ProbeError::Truncated);
    }
    let end_usize = usize::try_from(end).map_err(|_| ProbeError::HeaderTooLarge)?;
    if end_usize > prefix.len() {
        return Err(ProbeError::Truncated);
    }
    let header = serde_json::from_slice::<Value>(&prefix[8..end_usize])
        .map_err(|_| ProbeError::InvalidJson)?;
    let object = header.as_object().ok_or(ProbeError::InvalidLayout)?;
    let mut hints = Hints::default();
    if let Some(name) = file_name {
        hints.feed_filename(name);
    }
    let mut ranges = Vec::new();
    let mut tensor_count = 0_u64;
    let payload_bytes = file_bytes - end;
    for (name, value) in object {
        if name == "__metadata__" {
            let metadata = value.as_object().ok_or(ProbeError::InvalidLayout)?;
            for (key, value) in metadata {
                let text = value.as_str().ok_or(ProbeError::InvalidLayout)?;
                hints.feed_text(key, false);
                hints.feed_text(text, false);
            }
            continue;
        }
        tensor_count = tensor_count
            .checked_add(1)
            .ok_or(ProbeError::InvalidLayout)?;
        if tensor_count > MAX_TENSOR_COUNT {
            return Err(ProbeError::InvalidLayout);
        }
        let tensor = value.as_object().ok_or(ProbeError::InvalidLayout)?;
        let dtype = tensor
            .get("dtype")
            .and_then(Value::as_str)
            .ok_or(ProbeError::InvalidLayout)?;
        if dtype.is_empty()
            || dtype.len() > 32
            || !dtype.bytes().all(|byte| (0x20..0x7f).contains(&byte))
        {
            return Err(ProbeError::InvalidLayout);
        }
        let shape = tensor
            .get("shape")
            .and_then(Value::as_array)
            .ok_or(ProbeError::InvalidLayout)?;
        let mut elements = 1_u64;
        for dimension in shape {
            let dimension = dimension.as_u64().ok_or(ProbeError::InvalidLayout)?;
            if dimension > MAX_DIM {
                return Err(ProbeError::InvalidLayout);
            }
            elements = elements
                .checked_mul(dimension)
                .filter(|value| *value <= MAX_ELEMENTS)
                .ok_or(ProbeError::InvalidLayout)?;
        }
        let offsets = tensor
            .get("data_offsets")
            .and_then(Value::as_array)
            .ok_or(ProbeError::InvalidLayout)?;
        if offsets.len() != 2 {
            return Err(ProbeError::InvalidLayout);
        }
        let start = offsets[0].as_u64().ok_or(ProbeError::InvalidLayout)?;
        let finish = offsets[1].as_u64().ok_or(ProbeError::InvalidLayout)?;
        if finish < start || finish > payload_bytes {
            return Err(ProbeError::InvalidLayout);
        }
        ranges.push((start, finish));
        hints.feed_text(name, true);
    }
    if tensor_count == 0 {
        return Err(ProbeError::InvalidLayout);
    }
    ranges.sort_unstable_by_key(|range| range.0);
    for pair in ranges.windows(2) {
        if pair[1].0 < pair[0].1 {
            return Err(ProbeError::InvalidLayout);
        }
    }
    Ok(HeaderProbe {
        format: WeightFormat::Safetensors,
        kind: hints.classify(),
        file_bytes,
        header_bytes,
        tensor_count,
        metadata_count: object
            .get("__metadata__")
            .and_then(Value::as_object)
            .map_or(0, |metadata| metadata.len() as u64),
        gguf_version: None,
    })
}

struct GgufCursor<'a> {
    bytes: &'a [u8],
    position: usize,
}

impl<'a> GgufCursor<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, position: 0 }
    }

    fn take(&mut self, count: usize) -> Result<&'a [u8], ProbeError> {
        let end = self
            .position
            .checked_add(count)
            .ok_or(ProbeError::HeaderTooLarge)?;
        if end > self.bytes.len() {
            return Err(ProbeError::Truncated);
        }
        self.position = end;
        if self.position as u64 > MAX_HEADER_BYTES {
            return Err(ProbeError::HeaderTooLarge);
        }
        Ok(&self.bytes[end - count..end])
    }

    fn u32(&mut self) -> Result<u32, ProbeError> {
        Ok(u32::from_le_bytes(
            self.take(4)?
                .try_into()
                .map_err(|_| ProbeError::Truncated)?,
        ))
    }

    fn u64(&mut self) -> Result<u64, ProbeError> {
        Ok(u64::from_le_bytes(
            self.take(8)?
                .try_into()
                .map_err(|_| ProbeError::Truncated)?,
        ))
    }

    fn string(&mut self) -> Result<&'a str, ProbeError> {
        let length = self.u64()?;
        if length > MAX_STRING_BYTES {
            return Err(ProbeError::InvalidLayout);
        }
        let bytes = self.take(usize::try_from(length).map_err(|_| ProbeError::InvalidLayout)?)?;
        let text = std::str::from_utf8(bytes).map_err(|_| ProbeError::InvalidUtf8)?;
        if text.bytes().any(|byte| byte == 0) {
            return Err(ProbeError::InvalidLayout);
        }
        Ok(text)
    }
}

fn skip_gguf_value(
    cursor: &mut GgufCursor<'_>,
    value_type: u32,
    hints: &mut Hints,
    depth: u8,
) -> Result<(), ProbeError> {
    if depth > 4 {
        return Err(ProbeError::InvalidLayout);
    }
    match value_type {
        0 | 1 | 7 => {
            cursor.take(1)?;
        }
        2 | 3 => {
            cursor.take(2)?;
        }
        4 | 5 | 6 => {
            cursor.take(4)?;
        }
        8 => {
            let text = cursor.string()?;
            hints.feed_text(text, false);
        }
        9 => {
            let element_type = cursor.u32()?;
            let count = cursor.u64()?;
            if count > MAX_GGUF_ARRAY_ITEMS {
                return Err(ProbeError::InvalidLayout);
            }
            for _ in 0..count {
                skip_gguf_value(cursor, element_type, hints, depth + 1)?;
            }
        }
        10 | 11 | 12 => {
            cursor.take(8)?;
        }
        _ => return Err(ProbeError::InvalidLayout),
    }
    Ok(())
}

fn probe_gguf(
    prefix: &[u8],
    file_bytes: u64,
    file_name: Option<&str>,
) -> Result<HeaderProbe, ProbeError> {
    let mut cursor = GgufCursor::new(prefix);
    if cursor.take(4)? != b"GGUF" {
        return Err(ProbeError::UnknownFormat);
    }
    let version = cursor.u32()?;
    if !matches!(version, 2 | 3) {
        return Err(ProbeError::UnsupportedGgufVersion);
    }
    let tensor_count = cursor.u64()?;
    let metadata_count = cursor.u64()?;
    if tensor_count == 0 || tensor_count > MAX_TENSOR_COUNT || metadata_count > MAX_GGUF_METADATA {
        return Err(ProbeError::InvalidLayout);
    }
    let mut hints = Hints::default();
    if let Some(name) = file_name {
        hints.feed_filename(name);
    }
    for _ in 0..metadata_count {
        let key = cursor.string()?;
        if key.is_empty() {
            return Err(ProbeError::InvalidLayout);
        }
        hints.feed_text(key, false);
        let value_type = cursor.u32()?;
        skip_gguf_value(&mut cursor, value_type, &mut hints, 0)?;
    }
    for _ in 0..tensor_count {
        let name = cursor.string()?;
        if name.is_empty() {
            return Err(ProbeError::InvalidLayout);
        }
        hints.feed_text(name, true);
        let dimensions = cursor.u32()?;
        if dimensions > MAX_DIMS {
            return Err(ProbeError::InvalidLayout);
        }
        for _ in 0..dimensions {
            if cursor.u64()? > MAX_DIM {
                return Err(ProbeError::InvalidLayout);
            }
        }
        let tensor_type = cursor.u32()?;
        if tensor_type > 64 {
            return Err(ProbeError::InvalidLayout);
        }
        if cursor.u64()? > file_bytes {
            return Err(ProbeError::InvalidLayout);
        }
    }
    let header_bytes = cursor.position as u64;
    if header_bytes == 0 || header_bytes > MAX_HEADER_BYTES || header_bytes >= file_bytes {
        return Err(ProbeError::InvalidLayout);
    }
    Ok(HeaderProbe {
        format: WeightFormat::Gguf,
        kind: hints.classify(),
        file_bytes,
        header_bytes,
        tensor_count,
        metadata_count,
        gguf_version: Some(version),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn safetensors(names: &[String], file_name: &str) -> Vec<u8> {
        let mut header = serde_json::Map::new();
        for (index, name) in names.iter().enumerate() {
            header.insert(
                name.clone(),
                json!({
                    "dtype": "F16",
                    "shape": [1, 1],
                    "data_offsets": [index as u64 * 2, index as u64 * 2 + 2]
                }),
            );
        }
        let header = serde_json::to_vec(&header).unwrap();
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend(header);
        bytes.resize(bytes.len() + names.len() * 2, 0);
        assert!(probe_header(&bytes, bytes.len() as u64, Some(file_name)).is_ok());
        bytes
    }

    #[test]
    fn detects_anima_2b_and_29b_from_bounded_headers() {
        let two_b = (0..28)
            .map(|index| format!("net.blocks.{index}.attn.to_q.weight"))
            .collect::<Vec<_>>();
        let probe = probe_header(
            &safetensors(&two_b, "anima-base.safetensors"),
            safetensors(&two_b, "anima-base.safetensors").len() as u64,
            Some("anima-base.safetensors"),
        )
        .unwrap();
        assert_eq!(probe.kind, WeightKind::Anima2B);

        let two_nine = (0..40)
            .map(|index| format!("net.blocks.{index}.attn.to_q.weight"))
            .collect::<Vec<_>>();
        let bytes = safetensors(&two_nine, "miaomiao-2.9b.safetensors");
        let probe = probe_header(&bytes, bytes.len() as u64, Some("miaomiao-2.9b.safetensors")).unwrap();
        assert_eq!(probe.kind, WeightKind::Anima29B);
    }

    #[test]
    fn detects_lora_and_keeps_unknown_layout_unknown() {
        let lora = safetensors(
            &[
                "lora_unet_down_blocks_0.lora_down.weight".into(),
                "lora_unet_up_blocks_0.lora_up.weight".into(),
            ],
            "character.safetensors",
        );
        assert_eq!(
            probe_header(&lora, lora.len() as u64, Some("character.safetensors"))
                .unwrap()
                .kind,
            WeightKind::Lora
        );

        let unknown = safetensors(&["model.layers.0.weight".into()], "weights.safetensors");
        assert_eq!(
            probe_header(&unknown, unknown.len() as u64, Some("weights.safetensors"))
                .unwrap()
                .kind,
            WeightKind::Unknown
        );
    }

    #[test]
    fn rejects_header_and_file_bounds_before_allocating() {
        let too_large = (MAX_HEADER_BYTES + 1).to_le_bytes();
        assert_eq!(
            probe_header(&too_large, MAX_FILE_BYTES, Some("weights.safetensors")),
            Err(ProbeError::HeaderTooLarge)
        );
        assert_eq!(
            probe_header(&[0; 8], MAX_FILE_BYTES + 1, Some("weights.safetensors")),
            Err(ProbeError::FileTooLarge)
        );
        assert_eq!(
            probe_header(&[0; 8], 8, Some("../weights.safetensors")),
            Err(ProbeError::UnsafeFilename)
        );
    }

    #[test]
    fn gguf_requires_safe_version_and_bounded_records() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"GGUF");
        bytes.extend_from_slice(&3_u32.to_le_bytes());
        bytes.extend_from_slice(&1_u64.to_le_bytes());
        bytes.extend_from_slice(&1_u64.to_le_bytes());
        let key = b"general.architecture";
        bytes.extend_from_slice(&(key.len() as u64).to_le_bytes());
        bytes.extend_from_slice(key);
        bytes.extend_from_slice(&8_u32.to_le_bytes());
        bytes.extend_from_slice(&5_u64.to_le_bytes());
        bytes.extend_from_slice(b"anima");
        bytes.extend_from_slice(&1_u64.to_le_bytes());
        bytes.extend_from_slice(b"x");
        bytes.extend_from_slice(&1_u32.to_le_bytes());
        bytes.extend_from_slice(&0_u64.to_le_bytes());
        bytes.extend_from_slice(&0_u32.to_le_bytes());
        bytes.extend_from_slice(&0_u64.to_le_bytes());
        bytes.resize(bytes.len() + 64, 0);
        let probe = probe_header(&bytes, bytes.len() as u64, Some("anima.gguf")).unwrap();
        assert_eq!(probe.format, WeightFormat::Gguf);
        assert_eq!(probe.kind, WeightKind::Unknown);
        assert_eq!(
            probe_header(&{
                let mut invalid = bytes.clone();
                invalid[4..8].copy_from_slice(&1_u32.to_le_bytes());
                invalid
            }, bytes.len() as u64, Some("anima.gguf")),
            Err(ProbeError::UnsupportedGgufVersion)
        );
    }

    #[test]
    fn pure_identity_and_lease_guards_detect_all_changes() {
        let make = |sha: &str, path: &str| LeaseSnapshot {
            path: PathBuf::from(path),
            file_name: Path::new(path).file_name().unwrap().to_str().unwrap().into(),
            bytes: 42,
            sha256: sha.into(),
            modified_ns: 7,
            file_id: 9,
        };
        let a = make(&"a".repeat(64), "/models/anima.safetensors");
        assert!(a.well_formed());
        assert!(lease_unchanged(&a, &a));
        assert!(identity_matches(
            &a,
            Path::new("/models/anima.safetensors"),
            "anima.safetensors",
            42,
            &"A".repeat(64),
        ));
        let mut changed = a.clone();
        changed.file_name = "other.safetensors".into();
        assert!(lease_changed(&a, &changed));
        changed = a.clone();
        changed.sha256 = "b".repeat(64);
        assert!(lease_changed(&a, &changed));
        changed = a.clone();
        changed.file_id = 10;
        assert!(lease_changed(&a, &changed));
    }

    #[test]
    fn path_and_filename_checks_are_lexical_only() {
        let root = if cfg!(windows) {
            Path::new(r"C:\models")
        } else {
            Path::new("/models")
        };
        assert_eq!(
            safe_model_path(root, Path::new("anima.safetensors")),
            Some(root.join("anima.safetensors"))
        );
        assert!(safe_model_path(root, Path::new("../anima.safetensors")).is_none());
        assert!(safe_model_path(root, Path::new("sub/../anima.safetensors")).is_none());
        assert!(!validate_filename("CON.safetensors"));
        assert!(!validate_filename("anima.safetensors/other"));
        assert!(!validate_filename("\x7fanima.safetensors"));
        assert!(validate_filename("anima.safetensors"));
        assert!(validate_sha256(&"a".repeat(64)));
        assert!(!validate_sha256(&"z".repeat(64)));
    }

    #[test]
    fn probe_file_reads_only_the_bounded_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("anima.safetensors");
        let bytes = safetensors(&["model.layers.0.weight".into()], "anima.safetensors");
        let mut file = File::create(&path).unwrap();
        file.write_all(&bytes).unwrap();
        file.sync_all().unwrap();
        drop(file);
        let mut file = File::open(path).unwrap();
        let result = probe_file(&mut file, Some("anima.safetensors")).unwrap();
        assert_eq!(result.format, WeightFormat::Safetensors);
        assert_eq!(file.stream_position().unwrap(), 0);
    }
}
