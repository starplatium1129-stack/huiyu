//! Bounded CPU main-memory LRU pool for multi-LoRA hot-switching on resident Anima workers.
//!
//! Keeps every registered filename immutable for the lifetime of the worker context (so
//! path-keyed DGL graphs remain valid) while lifting the legacy 2-file hardcoded allowlist
//! to a bounded pool (up to 8 LoRAs / 2 GiB CPU RAM) with LRU tracking and unified VRAM
//! reclamation before falling back to worker recycle.
use super::*;
use std::collections::VecDeque;

const MIB: u64 = 1 << 20;
const MAX_POOL_LORAS: usize = 8;
const MAX_SINGLE_LORA_BYTES: u64 = 512 * MIB;
const MAX_POOL_BYTES: u64 = 2 * GIB;

fn strict_allowlist_enabled() -> bool {
    std::env::var_os("HUIYU_ANIMA_LORA_STRICT_ALLOWLIST").as_deref()
        == Some(std::ffi::OsStr::new("1"))
}

fn tested(entry: &LoraIdentity) -> bool {
    if !strict_allowlist_enabled() {
        return true;
    }
    matches!(
        entry.sha256.as_str(),
        "48659b6e5d7b0782b4b91c0c56bce37794da704edc1a9a1e986669d0e31af2c2"
            | "3a5fe2e772f027f6248db865e67f38aee50e1bfcd633200ebb3f0818b774b6b4"
    )
}

fn is_anima_architecture(model_id: &str) -> bool {
    super::super::adapters::model(model_id)
        .is_some_and(|spec| spec["family"].as_str() == Some("anima"))
}

/// Bounded CPU main-memory LRU pool tracking LoRAs registered in one resident sd-cpp worker.
#[derive(Clone, Debug, Default)]
pub(super) struct LoraLruPool {
    entries: VecDeque<LoraIdentity>,
    total_bytes: u64,
}

impl LoraLruPool {
    pub(super) fn from_initial(loras: &[LoraIdentity]) -> Self {
        let mut pool = Self::default();
        for entry in loras {
            let size = std::fs::metadata(&entry.path).map_or(0, |meta| meta.len());
            pool.insert(entry.clone(), size);
        }
        pool
    }

    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(super) fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &LoraIdentity> {
        self.entries.iter()
    }

    pub(super) fn find_by_path(&self, path: &Path) -> Option<&LoraIdentity> {
        self.entries.iter().find(|entry| entry.path == path)
    }

    pub(super) fn has_filename_collision(&self, path: &Path) -> bool {
        self.entries.iter().any(|old| {
            old.path
                .file_name()
                .zip(path.file_name())
                .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
        })
    }

    pub(super) fn touch(&mut self, path: &Path) {
        if let Some(pos) = self.entries.iter().position(|entry| entry.path == path) {
            if let Some(item) = self.entries.remove(pos) {
                self.entries.push_back(item);
            }
        }
    }

    pub(super) fn can_admit(&self, added_sizes: &[u64]) -> bool {
        if self.entries.len() + added_sizes.len() > MAX_POOL_LORAS {
            return false;
        }
        let mut next_bytes = self.total_bytes;
        for &size in added_sizes {
            if size == 0 || size > MAX_SINGLE_LORA_BYTES {
                return false;
            }
            next_bytes = next_bytes.saturating_add(size);
            if next_bytes > MAX_POOL_BYTES {
                return false;
            }
        }
        true
    }

    pub(super) fn insert(&mut self, identity: LoraIdentity, size_bytes: u64) {
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
        self.entries.push_back(identity);
    }
}

impl SdCppServer {
    pub(in crate::generation::native) async fn switch_loras(
        &mut self,
        next: &ServerIdentity,
        policy: ReusePolicy,
        control: Option<&Arc<dyn crate::generation::InferenceControl>>,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        // Hot switching is an architecture capability, not a model-id allowlist. The
        // manifest family is the stable contract shared by all Anima checkpoints.
        if !is_anima_architecture(&next.model_id)
            || next.backend != "cuda0"
            || next.placement != WeightPlacement::AnimaResident
            || !next.int8_fused
            || !self.identity.int8_fused
            || !self.anima_prepacked
            || !self.split_kernels
            || self.worker.is_none()
            || !self.model_loaded
            || self.worker_cancelled()
            || self.pending_handoff.is_some()
            || next.has_loras == next.anima_loras.is_empty()
            || self.identity.anima_loras == next.anima_loras
            || !next
                .anima_loras
                .iter()
                .chain(self.registered_loras.iter())
                .all(tested)
            || std::env::var_os("HUIYU_ANIMA_LORA_REUSE").as_deref()
                == Some(std::ffi::OsStr::new("0"))
        {
            return Ok(false);
        }
        // Keep every other context, placement, budget and lease requirement.
        let mut base = next.clone();
        base.has_loras = self.identity.has_loras;
        base.anima_loras.clone_from(&self.identity.anima_loras);
        let reserve = match policy {
            ReusePolicy::Anima(bytes) => bytes,
            ReusePolicy::Exact => 2 * GIB,
            ReusePolicy::Moss { .. } => return Ok(false),
        };
        if !self.can_reuse(&base, ReusePolicy::Exact)
            || huiyu_core::host_memory::host_memory_snapshot()
                .is_none_or(|m| m.avail_phys.min(m.avail_commit) < 2 * GIB)
        {
            return Ok(false);
        }
        let mut added = Vec::new();
        let mut added_sizes = Vec::new();
        for entry in &next.anima_loras {
            if let Some(old) = self.registered_loras.find_by_path(&entry.path) {
                if old.sha256 != entry.sha256 {
                    return Ok(false);
                }
            } else {
                if self.registered_loras.has_filename_collision(&entry.path)
                    || added.iter().any(|pending: &LoraIdentity| {
                        pending
                            .path
                            .file_name()
                            .zip(entry.path.file_name())
                            .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
                    })
                {
                    return Ok(false);
                }
                let size = std::fs::metadata(&entry.path).map_or(0, |meta| meta.len());
                added_sizes.push(size);
                added.push(entry.clone());
            }
        }
        // Pin up to MAX_POOL_LORAS (8) files within MAX_POOL_BYTES (2 GiB) CPU RAM;
        // once the bounded pool is full, recycle the context cleanly instead of rebinding paths.
        if !added.is_empty() && !self.registered_loras.can_admit(&added_sizes) {
            return Ok(false);
        }
        // A new adapter can allocate a second merged copy of the DiT.
        let headroom = if added.is_empty() { GIB } else { 3 * GIB };
        let needed = reserve.saturating_add(headroom);
        if cuda_free_bytes(&next.backend).is_none_or(|free| free < needed) {
            if super::super::upscaler_resident() {
                super::super::release_upscaler().await;
            }
            if cuda_free_bytes(&next.backend).is_none_or(|free| free < needed)
                && let Some(control) = control
            {
                let _ = control.reclaim_vram_for_drawing(needed, true).await;
            }
            if cuda_free_bytes(&next.backend).is_none_or(|free| free < needed) {
                return Ok(false);
            }
        }
        if !added.is_empty() {
            let token = cancel.clone();
            let pending: Vec<_> = added.into_iter().zip(added_sizes).collect();
            let files = tokio::task::spawn_blocking(move || -> Result<_> {
                let mut files = Vec::new();
                for (entry, size) in pending {
                    let lease = acquire_file_lease(&entry.path, &entry.sha256, &token)?;
                    if !lease.valid() {
                        return Err(invalid_lora());
                    }
                    files.push((entry, size, lease));
                }
                Ok(files)
            })
            .await
            .map_err(|_| invalid_lora())??;
            let mut paths = Vec::new();
            for (entry, size, lease) in files {
                paths.push(crate::file_paths::absolute(&entry.path)?);
                self.registered_loras.insert(entry, size);
                self.leases.push(lease);
            }
            self.worker
                .as_mut()
                .ok_or_else(protocol_error)?
                .register_loras(paths)
                .await?;
        }
        for entry in &next.anima_loras {
            self.registered_loras.touch(&entry.path);
        }
        self.identity.clone_from(next);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lora(name: &str) -> LoraIdentity {
        LoraIdentity::for_test(
            PathBuf::from(format!("loras/{name}.safetensors")),
            format!("sha-{name}"),
            0.8,
        )
    }

    #[test]
    fn pool_admits_up_to_eight_loras_within_cpu_ram_budget_and_tracks_lru() {
        let mut pool = LoraLruPool::default();
        for i in 0..MAX_POOL_LORAS {
            assert!(pool.can_admit(&[96 * MIB]));
            pool.insert(lora(&format!("style_{i}")), 96 * MIB);
        }
        assert_eq!(pool.len(), MAX_POOL_LORAS);
        assert_eq!(pool.total_bytes(), (MAX_POOL_LORAS as u64) * 96 * MIB);
        // 9th LoRA exceeds MAX_POOL_LORAS -> cleanly triggers recycle.
        assert!(!pool.can_admit(&[46 * MIB]));

        // Touching the oldest entry moves it to the MRU back.
        let first_path = lora("style_0").path;
        pool.touch(&first_path);
        assert_eq!(pool.entries.back().unwrap().path, first_path);
    }

    #[test]
    fn anima_family_is_not_limited_to_the_8step_model_id() {
        assert!(is_anima_architecture("anima-miaomiao-v1.6-sdcpp"));
        assert!(!is_anima_architecture("moss-miaomiao-base-v1.1-sdcpp"));
    }

    #[test]
    fn pool_enforces_single_file_and_total_byte_caps() {
        let mut pool = LoraLruPool::default();
        assert!(!pool.can_admit(&[600 * MIB])); // > 512 MiB single-file limit
        assert!(pool.can_admit(&[400 * MIB, 400 * MIB, 400 * MIB, 400 * MIB]));
        for name in ["a", "b", "c", "d"] {
            pool.insert(lora(name), 400 * MIB);
        }
        assert!(pool.can_admit(&[448 * MIB]));
        assert!(!pool.can_admit(&[449 * MIB])); // 1600 + 449 > 2048 MiB
    }
}
