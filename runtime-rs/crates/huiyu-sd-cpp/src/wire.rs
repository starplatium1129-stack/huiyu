//! Exact named-pipe protocol shared by the two ends of `--anima-worker`.
//! Frame sizes are checked before opening or allocating a mapping.
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{collections::BTreeMap, fs::File, io::{self, Read}, path::PathBuf};
use uuid::Uuid;

#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Budget {
    pub budget: u64,
    pub usage: u64,
}

impl Budget {
    pub fn tight(self) -> bool {
        self.budget.saturating_sub(self.usage) < 2 * crate::device::GIB
    }
}

const MAX_CONTROL: usize = 4 * 1024 * 1024;
pub(crate) const MAX_PREVIEW: usize = 1024 * 1024;
pub(crate) const MAX_REF_IMAGES: usize = 8;

pub(crate) fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid sd.cpp worker frame")
}

#[derive(Serialize, Deserialize)]
pub struct Launch {
    pub dir: PathBuf,
    pub backend: String,
    pub context: Value,
    pub loras: BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub weight_residency_ttl_secs: Option<u64>,
    #[serde(default)]
    pub normal_idle_secs: Option<u64>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Frame {
    pub(crate) id: Uuid,
    pub(crate) output: [u32; 2],
    pub(crate) input: Option<[u32; 2]>,
    pub(crate) mask: bool,
    #[serde(default)]
    pub(crate) ref_images: Vec<[u32; 2]>,
}

pub(crate) fn pixels([w, h]: [u32; 2]) -> io::Result<usize> {
    if !(2..=16384).contains(&w) || !(2..=16384).contains(&h) || w * h > 64 * 1024 * 1024 {
        return Err(invalid());
    }
    Ok((w * h) as usize)
}

impl Frame {
    pub(crate) fn capacity(&self) -> io::Result<usize> {
        let out = pixels(self.output)? * 3;
        if self.mask && self.input != Some(self.output) {
            return Err(invalid());
        }
        if !self.ref_images.is_empty() && (self.input.is_some() || self.mask || self.ref_images.len() > MAX_REF_IMAGES) {
            return Err(invalid());
        }
        let input_bytes = if !self.ref_images.is_empty() {
            let mut total = 0usize;
            for &dims in &self.ref_images {
                total = total
                    .checked_add(pixels(dims)? * 3)
                    .ok_or_else(invalid)?;
            }
            total
        } else {
            self.input.map(pixels).transpose()?.unwrap_or(0) * if self.mask { 4 } else { 3 }
        };
        Ok(out.max(input_bytes))
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct WireRequest<P> {
    pub(crate) frame: Frame,
    pub(crate) payload: P,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum WireCommand<P> {
    Generate(WireRequest<P>),
    RegisterLorasV1(Vec<PathBuf>),
    Unload,
}

pub(crate) type Request = WireRequest<Value>;
pub(crate) type Command = WireCommand<Value>;

#[derive(Serialize, Deserialize)]
pub(crate) enum Event {
    Ready,
    Progress {
        step: u64,
        total: u64,
        preview: usize,
        #[serde(default)]
        width: u32,
        #[serde(default)]
        height: u32,
    },
    Decoding,
    VideoMemory(Budget),
    Complete {
        recipe: String,
    },
    Unloaded,
    LorasRegisteredV1,
    Cancelled,
    Failure(String),
}

pub(crate) fn encode(value: &impl Serialize) -> io::Result<Vec<u8>> {
    // Serialize behind the reserved length in one buffer. Both borrowed
    // parent commands and owned child commands have the same JSON layout.
    let mut frame = Vec::with_capacity(128);
    frame.extend_from_slice(&[0; 4]);
    serde_json::to_writer(&mut frame, value)?;
    let len = frame.len() - 4;
    if len > MAX_CONTROL {
        return Err(invalid());
    }
    frame[..4].copy_from_slice(&(len as u32).to_le_bytes());
    Ok(frame)
}

pub(crate) fn body(len: u32) -> io::Result<Vec<u8>> {
    if len == 0 || len as usize > MAX_CONTROL {
        return Err(invalid());
    }
    Ok(vec![0; len as usize])
}

pub(crate) fn receive<T: DeserializeOwned>(pipe: &mut File) -> io::Result<T> {
    let mut header = [0; 4];
    pipe.read_exact(&mut header)?;
    let mut bytes = body(u32::from_le_bytes(header))?;
    pipe.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_bounds_before_allocating_or_opening_a_mapping() {
        assert!(body(u32::MAX).is_err());
        assert!(body(0).is_err());
        assert!(pixels([u32::MAX, 1]).is_err());
        let mut frame = Frame {
            id: Uuid::new_v4(),
            output: [832, 1216],
            input: None,
            mask: true,
            ref_images: Vec::new(),
        };
        assert!(frame.capacity().is_err());
        frame.input = Some([1216, 832]);
        assert!(frame.capacity().is_err());
        frame.input = Some(frame.output);
        assert_eq!(frame.capacity().unwrap(), 832 * 1216 * 4);

        let mut ref_frame = Frame {
            id: Uuid::new_v4(),
            output: [512, 512],
            input: None,
            mask: false,
            ref_images: vec![[768, 1024], [512, 512]],
        };
        assert_eq!(
            ref_frame.capacity().unwrap(),
            (768 * 1024 + 512 * 512) * 3
        );
        ref_frame.input = Some([512, 512]);
        assert!(ref_frame.capacity().is_err());
    }
}
