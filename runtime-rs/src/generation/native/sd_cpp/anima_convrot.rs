//! Materialize the pinned sd.cpp Q8_0 -> H256 INT8 path once per checkpoint.
//! The native INT8 matrices are inputs to sd.cpp's fused CUDA kernels. Keep
//! the original checkpoint and all non-transformer tensors unchanged.
use super::leases::{FileLease, acquire_trusted_graph_lease, open_pinned_file};
use crate::{fast_trust, file_identity, onnx_runtime};
use half::f16;
use rayon::prelude::*;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, Write},
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const CACHE_PREFIX: &str = "sd-anima-q8-h256-v1";
const QUANT: &[u8] = br#"{"format":"int8_tensorwise","convrot":true,"convrot_groupsize":256}"#;
const MAX_PACKED: u64 = 3 << 30;
// 2560 / 10240 projections have up to 1.5625x as many weights as 2048 / 8192.
const MAX_WIDE_PACKED: u64 = 5 << 30;
const MAX_HEADER: usize = 512 * 1024;

// GGML Q8_0 rounds halfway cases away from zero, stores a half scale per
// 32 weights, then CUDA's requantize.cu rounds the rotated rows to nearest
// even. Skipping either rounding step changes images for the same seed.
fn pack_row(raw: &[u8], bf16: bool, values: &mut [f32], output: &mut [u8]) -> f32 {
    for (block, bytes) in values.chunks_exact_mut(32).zip(raw.chunks_exact(64)) {
        for (v, pair) in block.iter_mut().zip(bytes.chunks_exact(2)) {
            let bits = u16::from_le_bytes([pair[0], pair[1]]);
            *v = if bf16 {
                f32::from_bits(u32::from(bits) << 16)
            } else {
                f16::from_bits(bits).to_f32()
            };
        }
        let scale = block.iter().map(|v| v.abs()).fold(0.0, f32::max) / 127.0;
        let inverse = if scale > 0.0 { scale.recip() } else { 0.0 };
        let scaled = f16::from_f32(scale).to_f32() / 16.0;
        for v in block {
            *v = (*v * inverse).round() * scaled;
        }
    }
    // Four H4 butterflies per group. Preserve the device's addition order.
    for stride in [1, 4, 16, 64] {
        for group in values.chunks_exact_mut(4 * stride) {
            for i in 0..stride {
                let [a, b, c, d] = [0, 1, 2, 3].map(|j| group[i + stride * j]);
                group[i] = a + b + c - d;
                group[i + stride] = a + b - c + d;
                group[i + 2 * stride] = a - b + c + d;
                group[i + 3 * stride] = -a + b + c + d;
            }
        }
    }
    let max = values.iter().map(|v| v.abs()).fold(0.0, f32::max);
    let inverse = if max > 0.0 { 127.0 / max } else { 0.0 };
    for (byte, value) in output.iter_mut().zip(values) {
        *byte = (*value * inverse).round_ties_even() as i8 as u8;
    }
    max / 127.0
}

struct Tensor {
    bytes: usize,
    // Only the block's 2D projection weights go through ConvRot.
    project: Option<(usize, bool)>,
}

fn plan(header: &Value, data_size: u64) -> Option<(Vec<Tensor>, Vec<u8>, u64)> {
    let mut entries: Vec<_> = header
        .as_object()?
        .iter()
        .filter(|(k, _)| *k != "__metadata__")
        .collect();
    entries.sort_by_key(|(_, t)| t["data_offsets"][0].as_u64());
    let mut tensors = Vec::new();
    let mut limit = MAX_PACKED;
    let mut result = json!({});
    let (mut offset, mut written, mut matrices) = (0, 0usize, 0);
    let mut add = |name: &str, dtype: &str, shape: &Value, bytes: usize| {
        result[name] =
            json!({"dtype":dtype,"shape":shape,"data_offsets":[written, written + bytes]});
        written += bytes;
    };
    for (name, entry) in entries {
        let start = entry["data_offsets"][0].as_u64()?;
        let end = entry["data_offsets"][1].as_u64()?;
        let bytes = usize::try_from(end.checked_sub(start)?).ok()?;
        if start != offset || end > data_size || bytes > 128 << 20 {
            return None;
        }
        offset = end;
        let dtype = entry["dtype"].as_str()?;
        let shape = &entry["shape"];
        let project = if name.starts_with("net.blocks.") && shape.as_array()?.len() == 2 {
            let prefix = name.strip_suffix(".weight")?;
            let rows = shape[0].as_u64()? as usize;
            let width = shape[1].as_u64()? as usize;
            if !matches!(dtype, "BF16" | "F16")
                || !(1..=10240).contains(&rows)
                || (rows > 8192 && (rows != 10240 || width != 2560))
                || !matches!(width, 256 | 1024 | 2048 | 2560 | 8192 | 10240)
                || bytes != rows * width * 2
            {
                return None;
            }
            if matches!(width, 2560 | 10240) {
                limit = MAX_WIDE_PACKED;
            }
            add(name, "I8", shape, rows * width);
            add(
                &format!("{prefix}.weight_scale"),
                "F32",
                &json!([rows, 1]),
                rows * 4,
            );
            add(
                &format!("{prefix}.comfy_quant"),
                "U8",
                &json!([QUANT.len()]),
                QUANT.len(),
            );
            matrices += 1;
            Some((width, dtype == "BF16"))
        } else {
            add(name, dtype, shape, bytes);
            None
        };
        tensors.push(Tensor { bytes, project });
    }
    // The two registered network layouts contain 28 or 40 blocks of 16 matrices.
    if offset != data_size || !matches!(matrices, 448 | 640) || written as u64 > limit {
        return None;
    }
    let mut header = serde_json::to_vec(&result).ok()?;
    header.resize(header.len().next_multiple_of(8), b' ');
    let file_bytes = (8 + header.len() + written) as u64;
    (header.len() <= MAX_HEADER).then_some((tensors, header, file_bytes))
}

fn pack(
    mut input: &File,
    output: &mut File,
    budget: u64,
    cancel: &CancellationToken,
) -> Option<String> {
    input.rewind().ok()?;
    let mut len = [0; 8];
    input.read_exact(&mut len).ok()?;
    let len = u64::from_le_bytes(len);
    if len > MAX_HEADER as u64 {
        return None;
    }
    let data_size = input.metadata().ok()?.len().checked_sub(8 + len)?;
    let mut raw = vec![0; len as usize];
    input.read_exact(&mut raw).ok()?;
    let (tensors, header, file_bytes) = plan(&serde_json::from_slice(&raw).ok()?, data_size)?;
    if file_bytes > budget {
        return None;
    }
    let mut hash = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    let mut emit = |data: &[u8]| {
        output.write_all(data).ok()?;
        hash.update(data);
        Some(())
    };
    emit(&(header.len() as u64).to_le_bytes())?;
    emit(&header)?;
    let mut weights = Vec::new();
    let mut scales = Vec::new();
    // Large projections still write row-major weights, then every row
    // scale. Only the current row group needs to stay in memory.
    const PACK_READ_BYTES: usize = 8 << 20;
    for tensor in tensors {
        if cancel.is_cancelled() {
            return None;
        }
        let Some((width, bf16)) = tensor.project else {
            raw.resize(tensor.bytes.min(PACK_READ_BYTES), 0);
            let mut remaining = tensor.bytes;
            while remaining > 0 {
                if cancel.is_cancelled() {
                    return None;
                }
                let size = remaining.min(raw.len());
                let chunk = &mut raw[..size];
                input.read_exact(chunk).ok()?;
                emit(chunk)?;
                remaining -= size;
            }
            continue;
        };
        let row_bytes = width * 2;
        let rows = tensor.bytes / row_bytes;
        let rows_per_chunk = PACK_READ_BYTES / row_bytes;
        scales.resize(rows * 4, 0);
        for first in (0..rows).step_by(rows_per_chunk) {
            if cancel.is_cancelled() {
                return None;
            }
            let end = (first + rows_per_chunk).min(rows);
            let count = end - first;
            raw.resize(count * row_bytes, 0);
            input.read_exact(&mut raw).ok()?;
            weights.resize(count * width, 0);
            weights
                .par_chunks_exact_mut(width)
                .zip(scales[first * 4..end * 4].par_chunks_exact_mut(4))
                .zip(raw.par_chunks_exact(row_bytes))
                .with_min_len(32)
                .for_each_init(
                    || vec![0.0; width],
                    |scratch, ((row, scale), input)| {
                        scale.copy_from_slice(&pack_row(input, bf16, scratch, row).to_le_bytes());
                    },
                );
            emit(&weights)?;
        }
        emit(&scales)?;
        emit(QUANT)?;
    }
    Some(hex::encode(hash.finish().as_ref()))
}

fn cache_path(cache: &Path, source_sha: &str) -> Option<PathBuf> {
    (source_sha.len() == 64 && source_sha.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| cache.join(format!("{CACHE_PREFIX}-{source_sha}.safetensors")))
}

/// Share only across identical verified checkpoints. A failed conversion
/// still falls back to stock sd.cpp without displacing any other model.
pub(super) fn prepare(
    source: &FileLease,
    source_sha: &str,
    cache: &Path,
    cancel: &CancellationToken,
) -> Option<FileLease> {
    if fast_trust::strict() || cancel.is_cancelled() || !source.valid() {
        return None;
    }
    let path = cache_path(cache, source_sha)?;
    let _pins = onnx_runtime::pin_parents(&path).ok()?;
    match fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() && !onnx_runtime::reparse(&m) => {
            if let Some(hit) = acquire_trusted_graph_lease(&path, source_sha) {
                return Some(hit);
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        _ => return None,
    }
    // Older runtimes shared one slot. Keep it read-only and reuse it only
    // when its receipt and file identity match this exact source.
    let legacy = cache.join(format!("{CACHE_PREFIX}.safetensors"));
    if let Some(hit) = acquire_trusted_graph_lease(&legacy, source_sha) {
        return Some(hit);
    }
    // Reserve against the planned result, keeping the same 4 GiB safety margin.
    let budget = crate::resources::available_space(cache)
        .ok()?
        .checked_sub(4 << 30)?;
    // Permit atomic rename but deny external reads/writes of the staging file.
    let mut temp = tempfile::Builder::new()
        .make_in(cache, |p| {
            File::options()
                .create_new(true)
                .write(true)
                .read(true)
                .share_mode(4)
                .open(p)
        })
        .ok()?;
    let sha = pack(source.handle()?, temp.as_file_mut(), budget, cancel)?;
    if cancel.is_cancelled() {
        return None;
    }
    let id = file_identity::file(temp.as_file()).ok()?;
    drop(temp.persist(&path).ok()?);
    let (mut published, _parents) = open_pinned_file(&path).ok()?;
    // Reopen read-only before recording trust. Cover the gap between closing
    // the writer and acquiring a lease, including in-place modifications.
    if file_identity::file(&published).ok()? != id
        || fast_trust::full_sha256(&mut published, cancel).ok()? != sha
    {
        return None;
    }
    let stamp = fast_trust::Fingerprint::of(&published).ok()?;
    fast_trust::record_graph(&path, &sha, &stamp, source_sha);
    acquire_trusted_graph_lease(&path, source_sha)
}

#[cfg(test)]
mod tests {
    use super::super::leases::acquire_file_lease;
    use super::*;

    #[test]
    #[ignore = "requires both pinned Anima checkpoints under HUIYU_INFERENCE_MODELS_ROOT"]
    fn real_anima_packing() {
        let root =
            std::path::PathBuf::from(std::env::var_os("HUIYU_INFERENCE_MODELS_ROOT").unwrap());
        let cancel = CancellationToken::new();
        let dir = tempfile::tempdir().unwrap();
        let mut packed_models = Vec::new();
        for id in [
            "anima-miaomiao-v1.6-sdcpp",
            "anima-miaomiao-3d-2.9b-v1.0-sdcpp",
        ] {
            let asset = super::super::adapters::sd_cpp_assets(id)
                .unwrap()
                .into_iter()
                .find(|a| a.flag == "diffusion-model")
                .unwrap();
            let (path, sha) = asset.resolve(&root, id).unwrap();
            let source = acquire_file_lease(&path, sha, &cancel).unwrap();
            let start = std::time::Instant::now();
            let packed = prepare(&source, sha, dir.path(), &cancel).expect("prepared weights");
            let cold = start.elapsed();
            let start = std::time::Instant::now();
            let hit = prepare(&source, sha, dir.path(), &cancel).expect("cache hit");
            assert_eq!(packed.identity(), hit.identity());
            println!("{id} cold={cold:?} hit={:?}", start.elapsed());
            packed_models.push((source, sha.to_owned(), packed.identity().cloned()));
            assert_eq!(
                fs::read_dir(dir.path()).unwrap().count(),
                packed_models.len()
            );
        }
        for (source, sha, original) in packed_models {
            let hit = prepare(&source, &sha, dir.path(), &cancel).unwrap();
            assert_eq!(hit.identity(), original.as_ref());
        }
    }

    #[test]
    fn h256_matches_the_normalized_hadamard_basis_for_both_input_types() {
        for bf16 in [false, true] {
            let mut input = [0u8; 1024];
            let mut result = [1u8; 512];
            // An impulse in the first group. The second must remain zero.
            let bits = if bf16 {
                half::bf16::from_f32(127.).to_bits()
            } else {
                f16::from_f32(127.).to_bits()
            };
            input[..2].copy_from_slice(&bits.to_le_bytes());
            let scale = pack_row(&input, bf16, &mut [0.0; 512], &mut result);
            assert_eq!(scale, 1. / 16.);
            for (i, &byte) in result[..256].iter().enumerate() {
                let sign = (i & (i >> 1) & 0x55).count_ones() % 2;
                assert_eq!(byte as i8, if sign == 0 { 127 } else { -127 });
            }
            assert_eq!(result[256..], [0; 256]);
            assert_eq!(
                pack_row(&[0; 1024], bf16, &mut [0.0; 512], &mut result),
                0.0
            );
            assert_eq!(result, [0; 512]);
        }
    }

    #[test]
    fn preserves_both_quantization_rounding_rules() {
        let mut raw = [0u8; 1024];
        // The first group sets a row maximum of 254/16. In the second,
        // Q8_0 rounds 2.5 to 3, then H256 yields 130 and 124.
        for (index, value) in [(0, 127.), (1, 127.), (256, 127.), (257, 2.5)] {
            raw[2 * index..2 * index + 2].copy_from_slice(&f16::from_f32(value).to_le_bytes());
        }
        let mut row = [0; 512];
        assert_eq!(pack_row(&raw, false, &mut [0.; 512], &mut row), 0.125);
        assert_eq!(&row[256..260], &[65, 65, 62, (-62i8) as u8]);
        // 129/2 and 125/2 must round to the nearest even integers.
        raw[514..516].copy_from_slice(&f16::from_f32(2.).to_le_bytes());
        pack_row(&raw, false, &mut [0.; 512], &mut row);
        assert_eq!(&row[256..260], &[64, 64, 62, (-62i8) as u8]);
    }

    #[test]
    fn wide_projection_budget_is_bounded_and_layout_specific() {
        // Only synthesize headers. No multi-GiB tensor allocations are needed.
        fn layout(count: u64, rows: u64, width: u64) -> Option<u64> {
            let mut header = json!({});
            let size = rows * width * 2;
            for i in 0..count {
                header[format!("net.blocks.{i}.q_proj.weight")] = json!({
                    "dtype":"F16","shape":[rows,width],"data_offsets":[i*size,(i+1)*size]
                });
            }
            plan(&header, size * count).map(|(_, _, bytes)| bytes)
        }
        assert!(layout(448, 1024, 10240).unwrap() > MAX_PACKED);
        assert!(layout(640, 2560, 2560).unwrap() > MAX_PACKED);
        assert!(layout(448, 10240, 2560).is_none()); // over 5 GiB
        assert!(layout(448, 1024, 8192).is_none()); // legacy budget remains 3 GiB
        assert!(layout(448, 2, 2304).is_none());
        assert!(layout(448, 8193, 256).is_none());
        assert!(layout(449, 2, 2560).is_none());
    }

    #[test]
    fn rejects_unknown_layout_and_inconsistent_offsets() {
        let mut header = json!({"net.blocks.0.layer.weight":{"dtype":"F16","shape":[2,256],"data_offsets":[0,1024]}});
        assert!(plan(&header, 1024).is_none());
        header["net.blocks.0.layer.weight"]["data_offsets"] = json!([12, 1036]);
        assert!(plan(&header, 1036).is_none());
        header["net.blocks.0.layer.weight"]["shape"] = json!([2, u64::MAX]);
        assert!(plan(&header, 1036).is_none());
    }

    #[test]
    fn cache_is_bound_to_the_verified_source_and_rejects_tampering() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("net.safetensors");
        let mut header = json!({});
        for i in 0..448 {
            header[format!("net.blocks.{i}.q_proj.weight")] = json!({
                "dtype":"BF16", "shape":[2,256], "data_offsets":[i * 1024, (i+1) * 1024]
            });
        }
        let header = serde_json::to_vec(&header).unwrap();
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend(header);
        bytes.resize(bytes.len() + 448 * 1024, 0);
        fs::write(&path, &bytes).unwrap();
        let sha =
            hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &bytes).as_ref());
        let cancel = CancellationToken::new();
        let source = acquire_file_lease(&path, &sha, &cancel).unwrap();
        let cached = cache_path(temp.path(), &sha).unwrap();
        assert!(cache_path(temp.path(), "").is_none());
        assert!(cache_path(temp.path(), &format!("../{}", "a".repeat(61))).is_none());
        let stopped = CancellationToken::new();
        stopped.cancel();
        assert!(prepare(&source, &sha, temp.path(), &stopped).is_none());
        assert!(!cached.exists());
        if fast_trust::strict()
            || crate::resources::available_space(temp.path()).unwrap() <= (4 << 30)
        {
            assert!(prepare(&source, &sha, temp.path(), &cancel).is_none());
            return;
        }
        let packed = prepare(&source, &sha, temp.path(), &cancel).expect("publish packed weights");
        assert!(packed.valid());
        assert!(acquire_trusted_graph_lease(&cached, &"a".repeat(64)).is_none());
        assert!(File::options().write(true).open(&cached).is_err());
        let hit = prepare(&source, &sha, temp.path(), &cancel).unwrap();
        assert_eq!(packed.identity(), hit.identity());
        let original = packed.identity().cloned();
        drop((hit, packed));

        let mut other_bytes = bytes.clone();
        *other_bytes.last_mut().unwrap() = 1;
        let other_path = temp.path().join("other.safetensors");
        fs::write(&other_path, &other_bytes).unwrap();
        let other_sha = hex::encode(
            aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, &other_bytes).as_ref(),
        );
        let other = acquire_file_lease(&other_path, &other_sha, &cancel).unwrap();
        let second = prepare(&other, &other_sha, temp.path(), &cancel).unwrap();
        assert_ne!(second.path, cached);
        let again = prepare(&source, &sha, temp.path(), &cancel).unwrap();
        assert_eq!(again.identity(), original.as_ref());
        drop(again);

        fs::write(&cached, b"changed").unwrap();
        assert!(acquire_trusted_graph_lease(&cached, &sha).is_none());
        assert!(second.valid());
        assert_eq!(fs::read(path).unwrap(), bytes);

        // Simulate an upgrade with the old single slot still on disk.
        let legacy = temp.path().join(format!("{CACHE_PREFIX}.safetensors"));
        drop(second);
        fs::rename(cache_path(temp.path(), &other_sha).unwrap(), &legacy).unwrap();
        let (mut file, _parents) = open_pinned_file(&legacy).unwrap();
        let digest = fast_trust::full_sha256(&mut file, &cancel).unwrap();
        let stamp = fast_trust::Fingerprint::of(&file).unwrap();
        fast_trust::record_graph(&legacy, &digest, &stamp, &other_sha);
        assert_eq!(
            prepare(&other, &other_sha, temp.path(), &cancel)
                .unwrap()
                .path,
            legacy
        );
        assert_eq!(
            prepare(&source, &sha, temp.path(), &cancel).unwrap().path,
            cached
        );
    }
}
