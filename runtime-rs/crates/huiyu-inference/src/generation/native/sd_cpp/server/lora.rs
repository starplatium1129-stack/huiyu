//! Reuse only the pinned CUDA graph and adapters checked against cold RGB and DGL.
use super::*;

fn tested(entry: &LoraIdentity) -> bool {
    matches!(
        entry.sha256.as_str(),
        "48659b6e5d7b0782b4b91c0c56bce37794da704edc1a9a1e986669d0e31af2c2"
            | "3a5fe2e772f027f6248db865e67f38aee50e1bfcd633200ebb3f0818b774b6b4"
    )
}

impl SdCppServer {
    pub(in crate::generation::native) async fn switch_loras(
        &mut self,
        next: &ServerIdentity,
        policy: ReusePolicy,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        if next.model_id != "anima-miaomiao-8step-v1.0-sdcpp"
            || next.backend != "cuda0"
            || next.placement != WeightPlacement::AnimaResident
            || !next.int8_fused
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
                .chain(&self.registered_loras)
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
        for entry in &next.anima_loras {
            if let Some(old) = self
                .registered_loras
                .iter()
                .find(|old| old.path == entry.path)
            {
                if old.sha256 != entry.sha256 {
                    return Ok(false);
                }
            } else {
                if self.registered_loras.iter().any(|old| {
                    old.path
                        .file_name()
                        .zip(entry.path.file_name())
                        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
                }) {
                    return Ok(false);
                }
                added.push(entry.clone());
            }
        }
        // DGL can cache by path. Pin up to two files (at most 192 MiB with
        // the approved hashes), and retire the context instead of rebinding.
        if self.registered_loras.len() + added.len() > 2 {
            return Ok(false);
        }
        // A new adapter can allocate a second merged copy of the DiT.
        let headroom = if added.is_empty() { GIB } else { 3 * GIB };
        if cuda_free_bytes(&next.backend).is_none_or(|free| free < reserve + headroom) {
            return Ok(false);
        }
        if !added.is_empty() {
            let token = cancel.clone();
            let files = tokio::task::spawn_blocking(move || -> Result<_> {
                let mut files = Vec::new();
                for entry in added {
                    let lease = acquire_file_lease(&entry.path, &entry.sha256, &token)?;
                    if !lease.valid() {
                        return Err(invalid_lora());
                    }
                    files.push((entry, lease));
                }
                Ok(files)
            })
            .await
            .map_err(|_| invalid_lora())??;
            let mut paths = Vec::new();
            for (entry, lease) in files {
                paths.push(crate::file_paths::absolute(&entry.path)?);
                self.registered_loras.push(entry);
                self.leases.push(lease);
            }
            self.worker
                .as_mut()
                .ok_or_else(protocol_error)?
                .register_loras(paths)
                .await?;
        }
        self.identity.clone_from(next);
        Ok(true)
    }
}
