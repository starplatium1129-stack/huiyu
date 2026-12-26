//! CLIPSeg using the pinned ONNX export and local CLIP tokenizer files.
//! The mask filters follow MASK_PROCESSING_LICENSE.txt, as in clipseg_mask.py.
use super::aux_onnx::Auxiliary;
use crate::{
    error::{ApiError, Result},
    onnx_runtime,
};
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{DynamicImage, GrayImage};
use ort::value::Tensor;
use rayon::prelude::*;
use regex::Regex;
use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::{Arc, LazyLock},
};
use tokio_util::sync::CancellationToken;
use unicode_normalization::UnicodeNormalization;

const ID: &str = "clipseg-rd64-refined-onnx";
const GRAPH: &str = "clipseg-rd64-refined-onnx/onnx/model.onnx";
const SIDE: usize = 352;
const AREA: usize = SIDE * SIDE;
const BOS: i64 = 49406;
const EOS: i64 = 49407;
const CONTEXT: usize = 77;
pub(super) type Cache = onnx_runtime::resident::Cache<Resident>;

pub(super) struct Resident {
    pub(super) session: Auxiliary,
    tokenizer: Tokenizer,
}

pub fn available(models_root: &Path) -> bool {
    onnx_runtime::is_installed(models_root)
        && onnx_runtime::auxiliary_model(ID)
            .files
            .iter()
            .all(|file| file.present(models_root))
}

pub(super) fn model_dir(models_root: &Path) -> std::path::PathBuf {
    models_root.join(&onnx_runtime::auxiliary_model(ID).path)
}

pub fn phrases(prompt: &str) -> Result<Vec<&str>> {
    let phrases: Vec<_> = prompt
        .split('|')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if !(1..=32).contains(&phrases.len()) || prompt.chars().count() > 4096 {
        return Err(ApiError::invalid(
            "自动识别词最多 4096 字符、32 个以 | 分隔的区域词",
        ));
    }
    Ok(phrases)
}

struct Tokenizer {
    ids: Vec<i64>,
    ranks: HashMap<[u32; 2], (usize, u32)>,
    bytes: [[u32; 2]; 256],
}

impl Tokenizer {
    fn new(vocab: HashMap<String, i64>, merges: &str) -> Result<Self> {
        // Intern intermediate pieces too. A partial vocabulary may only
        // contain final words, so EOS cannot serve as a merge key.
        let mut symbols = HashMap::new();
        let mut ids = Vec::new();
        let mut intern = |text: &str| {
            if let Some(&symbol) = symbols.get(text) {
                return symbol;
            }
            let symbol = ids.len() as u32;
            symbols.insert(text.to_owned(), symbol);
            ids.push(vocab.get(text).copied().unwrap_or(EOS));
            symbol
        };
        let mut ranks = HashMap::new();
        for (rank, line) in merges
            .lines()
            .skip(1)
            .filter(|line| !line.trim().is_empty())
            .enumerate()
        {
            let mut pair = line.split_whitespace();
            match (pair.next(), pair.next(), pair.next()) {
                (Some(left), Some(right), None) => {
                    let key = [intern(left), intern(right)];
                    ranks.insert(key, (rank, intern(&format!("{left}{right}"))));
                }
                _ => return Err(ApiError::invalid("CLIPSeg 分词合并表无效")),
            }
        }
        let mut extension = 256;
        let bytes = std::array::from_fn(|byte| {
            let cp = byte as u32;
            let c = if (33..=126).contains(&cp)
                || (161..=172).contains(&cp)
                || (174..=255).contains(&cp)
            {
                char::from_u32(cp).unwrap()
            } else {
                let c = char::from_u32(extension).unwrap();
                extension += 1;
                c
            };
            [intern(&c.to_string()), intern(&format!("{c}</w>"))]
        });
        Ok(Self { ids, ranks, bytes })
    }

    fn encode(&self, text: &str) -> Result<Vec<i64>> {
        static WORDS: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
            r"<\|startoftext\|>|<\|endoftext\|>|'s|'t|'re|'ve|'m|'ll|'d|\p{L}+|\p{N}|[^\s\p{L}\p{N}]+",
        ).unwrap()
        });
        let normalized = text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .nfc()
            .collect::<String>()
            .to_lowercase();
        let mut ids = vec![BOS];
        let mut pieces = Vec::new();
        for word in WORDS.find_iter(&normalized).map(|word| word.as_str()) {
            if word == "<|startoftext|>" || word == "<|endoftext|>" {
                ids.push(if word == "<|startoftext|>" { BOS } else { EOS });
            } else {
                pieces.clear();
                pieces.extend(
                    word.bytes().enumerate().map(|(i, byte)| {
                        self.bytes[byte as usize][usize::from(i + 1 == word.len())]
                    }),
                );
                while let Some((_, pair, merged)) = pieces
                    .windows(2)
                    .filter_map(|p| {
                        let pair = [p[0], p[1]];
                        self.ranks
                            .get(&pair)
                            .map(|&(rank, merged)| (rank, pair, merged))
                    })
                    .min_by_key(|v| v.0)
                {
                    let (mut read, mut write) = (0, 0);
                    while read < pieces.len() {
                        if pieces[read..].starts_with(&pair) {
                            pieces[write] = merged;
                            read += 2;
                        } else {
                            pieces[write] = pieces[read];
                            read += 1;
                        }
                        write += 1;
                    }
                    pieces.truncate(write);
                }
                ids.extend(pieces.iter().map(|&symbol| self.ids[symbol as usize]));
            }
            if ids.len() >= CONTEXT {
                return Err(ApiError::invalid(
                    "每个自动识别词不得超过 CLIPSeg 的 77 token 上限",
                ));
            }
        }
        ids.push(EOS);
        Ok(ids)
    }
}

pub(super) fn generate_mask(
    cache: &Arc<Cache>,
    models_root: &Path,
    image: &DynamicImage,
    prompt: &str,
    threshold: f64,
    grow: u32,
    cancel: &CancellationToken,
) -> Result<GrayImage> {
    let texts = phrases(prompt)?;
    if !(0.05..=0.95).contains(&threshold) || grow > 64 {
        return Err(ApiError::invalid("自动遮罩阈值或扩张像素数超出范围"));
    }
    let files = &onnx_runtime::auxiliary_model(ID).files;
    let leases = files
        .iter()
        .map(|file| file.verify(models_root, cancel))
        .collect::<Result<Vec<_>>>()?;
    if crate::fast_trust::strict() {
        cache.release();
    }
    let graph = files
        .iter()
        .find(|file| file.path == GRAPH)
        .expect("bundled CLIPSeg graph");
    cache.with(
        models_root,
        || load(models_root, graph, files, &leases, cancel),
        |resident| {
            let tokens = texts
                .iter()
                .map(|phrase| resident.tokenizer.encode(phrase))
                .collect::<Result<Vec<_>>>()?;
            let average = resident
                .session
                .infer(models_root, graph, cancel, |session| {
                    infer(session, image, &tokens, cancel)
                })?;
            logits_mask(
                &average,
                image.width(),
                image.height(),
                threshold,
                grow,
                cancel,
            )
        },
    )
}

fn load(
    root: &Path,
    graph: &onnx_runtime::PinnedFile,
    files: &[onnx_runtime::PinnedFile],
    leases: &[onnx_runtime::FileLease],
    cancel: &CancellationToken,
) -> Result<Resident> {
    let mut vocab = None;
    let mut merges = String::new();
    for (file, lease) in files.iter().zip(leases) {
        if file.path.ends_with("/vocab.json") {
            vocab = Some(serde_json::from_reader(std::io::BufReader::with_capacity(
                64 * 1024,
                &lease.file,
            ))?);
        } else if file.path.ends_with("/merges.txt") {
            (&lease.file).read_to_string(&mut merges)?;
        }
    }
    let tokenizer = Tokenizer::new(
        vocab.ok_or_else(|| ApiError::invalid("缺少 CLIPSeg 词表"))?,
        &merges,
    )?;
    let session = Auxiliary::load(root, graph, cancel)?;
    Ok(Resident { session, tokenizer })
}

fn infer(
    session: &mut Auxiliary,
    image: &DynamicImage,
    tokens: &[Vec<i64>],
    cancel: &CancellationToken,
) -> Result<Vec<f32>> {
    let pixels = preprocess(image, cancel)?;
    onnx_runtime::stopped(cancel)?;
    let mut average = vec![0.0; AREA];
    let length = tokens.iter().map(Vec::len).max().unwrap();
    let max_batch = tokens
        .chunks(4)
        .map(|b| {
            if session.device == "directml" {
                b.len().max(2)
            } else {
                b.len()
            }
        })
        .max()
        .unwrap_or(1);
    let mut pixel_batch = Vec::with_capacity(max_batch * 3 * AREA);
    for _ in 0..max_batch {
        pixel_batch.extend_from_slice(&pixels);
    }
    for batch in tokens.chunks(4) {
        // The pinned decoder uses Squeeze without axes. For a singleton
        // DirectML also drops the batch axis, conflicting with rank-3 logits.
        // Duplicate that row and ignore its output in the reduction.
        let count = if session.device == "directml" {
            batch.len().max(2)
        } else {
            batch.len()
        };
        let mut ids = vec![EOS; count * length];
        let mut attention = vec![0i64; count * length];
        for (row, phrase) in batch.iter().cycle().take(count).enumerate() {
            let used = row * length..row * length + phrase.len();
            ids[used.clone()].copy_from_slice(phrase);
            attention[used].fill(1);
        }
        let ids = Tensor::from_array(([count, length], ids)).map_err(onnx_runtime::ort_error)?;
        let attention =
            Tensor::from_array(([count, length], attention)).map_err(onnx_runtime::ort_error)?;
        let pixel_view = &pixel_batch[..count * 3 * AREA];
        let pixels_tensor = Tensor::from_array(([count, 3, SIDE, SIDE], pixel_view.to_vec()))
            .map_err(onnx_runtime::ort_error)?;
        let output = session.run(
            vec![
                ("input_ids", ids.into_dyn()),
                ("attention_mask", attention.into_dyn()),
                ("pixel_values", pixels_tensor.into_dyn()),
            ],
            "logits",
            cancel,
        )?;
        let (shape, logits) = output
            .try_extract_tensor::<f32>()
            .map_err(onnx_runtime::ort_error)?;
        if (&**shape != [count as i64, SIDE as i64, SIDE as i64]
            && !(count == 1 && &**shape == [SIDE as i64, SIDE as i64]))
            || logits.iter().any(|value| !value.is_finite())
        {
            return Err(invalid_logits());
        }
        for row in logits.chunks_exact(AREA).take(batch.len()) {
            for (sum, value) in average.iter_mut().zip(row) {
                *sum += value;
            }
        }
    }
    for logit in &mut average {
        *logit /= tokens.len() as f32;
    }
    Ok(average)
}

fn preprocess(image: &DynamicImage, cancel: &CancellationToken) -> Result<Vec<f32>> {
    let rgb = onnx_runtime::rgb_on_white(image);
    let resized = image_resize::resize::<3, _>(
        &rgb,
        (SIDE as u32, SIDE as u32),
        Filter::Triangle,
        Workers::Parallel,
        cancel,
    )
    .ok_or_else(|| ApiError::new(499, "ABORT_ERR", "辅助推理已取消"))?;
    let mean = [0.485f32, 0.456, 0.406];
    let std = [0.229f32, 0.224, 0.225];
    let mut lut = [[0.0f32; 256]; 3];
    for c in 0..3 {
        for v in 0..256 {
            lut[c][v] = (v as f32 / 255.0 - mean[c]) / std[c];
        }
    }
    let mut pixels = vec![0.0f32; 3 * AREA];
    let (ch0, rest) = pixels.split_at_mut(AREA);
    let (ch1, ch2) = rest.split_at_mut(AREA);
    for (index, px) in resized.as_raw().chunks_exact(3).enumerate() {
        ch0[index] = lut[0][usize::from(px[0])];
        ch1[index] = lut[1][usize::from(px[1])];
        ch2[index] = lut[2][usize::from(px[2])];
    }
    Ok(pixels)
}

fn invalid_logits() -> ApiError {
    ApiError::new(
        502,
        "CLIPSEG_INFERENCE_FAILED",
        "CLIPSeg 返回了无效的遮罩数据",
    )
}

fn sigmoid_f32_cutoff(threshold: f64) -> Option<f32> {
    let pred = |v: f32| f64::from(1.0f32 / (1.0 + (-v).exp())) >= threshold;
    if pred(f32::NEG_INFINITY) {
        return Some(f32::NEG_INFINITY);
    }
    if !pred(f32::INFINITY) {
        return None;
    }
    let to_ord = |f: f32| -> u32 {
        let b = f.to_bits();
        if (b & 0x8000_0000) != 0 {
            !b
        } else {
            b ^ 0x8000_0000
        }
    };
    let from_ord = |o: u32| -> f32 {
        let b = if (o & 0x8000_0000) != 0 {
            o ^ 0x8000_0000
        } else {
            !o
        };
        f32::from_bits(b)
    };
    let mut lo = to_ord(f32::NEG_INFINITY);
    let mut hi = to_ord(f32::INFINITY);
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if pred(from_ord(mid)) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Some(from_ord(lo))
}

#[inline]
fn reflect_index(index: isize, length: usize) -> usize {
    if length <= 1 {
        0
    } else {
        let period = 2 * (length - 1);
        let pos = index.rem_euclid(period as isize) as usize;
        pos.min(period - pos)
    }
}

fn logits_mask(
    logits: &[f32],
    width: u32,
    height: u32,
    threshold: f64,
    grow: u32,
    cancel: &CancellationToken,
) -> Result<GrayImage> {
    if logits.len() != AREA
        || logits.iter().any(|value| !value.is_finite())
        || width == 0
        || height == 0
    {
        return Err(invalid_logits());
    }
    let w = width as usize;
    let h = height as usize;
    let sample = |index: usize, size: usize| {
        let p =
            ((index as f32 + 0.5) * SIDE as f32 / size as f32 - 0.5).clamp(0.0, (SIDE - 1) as f32);
        let lo = p.floor() as usize;
        (lo, (lo + 1).min(SIDE - 1), p.fract())
    };
    let xs: Vec<_> = (0..w).map(|x| sample(x, w)).collect();
    let mut mask = vec![0.0f32; w * h];
    mask.par_chunks_exact_mut(w)
        .enumerate()
        .try_for_each(|(y, row)| {
            onnx_runtime::stopped(cancel)?;
            let (lo, hi, fraction) = sample(y, h);
            let lo_row = &logits[lo * SIDE..(lo + 1) * SIDE];
            let hi_row = &logits[hi * SIDE..(hi + 1) * SIDE];
            let one_minus_f = 1.0 - fraction;
            for (dst, &(left, right, blend)) in row.iter_mut().zip(&xs) {
                let one_minus_b = 1.0 - blend;
                let top = lo_row[left] * one_minus_b + lo_row[right] * blend;
                let bottom = hi_row[left] * one_minus_b + hi_row[right] * blend;
                *dst = top * one_minus_f + bottom * fraction;
            }
            Ok::<(), ApiError>(())
        })?;
    let mut intermediate = vec![0.0; mask.len()];
    blur(&mut mask, &mut intermediate, w, h, 2, cancel)?;
    let cutoff = sigmoid_f32_cutoff(threshold);
    mask.par_chunks_mut(65536).for_each(|chunk| match cutoff {
        Some(c) => {
            for value in chunk {
                *value = if *value >= c { 1.0 } else { 0.0 };
            }
        }
        None => chunk.fill(0.0),
    });
    if !mask.par_chunks(65536).any(|chunk| chunk.contains(&1.0)) {
        return Err(ApiError::invalid(
            "自动遮罩未找到可编辑区域，请调整识别词或阈值",
        ));
    }
    if grow > 0 {
        grow_h(&mask, &mut intermediate, w, grow as usize, cancel)?;
        grow_v(&intermediate, &mut mask, w, h, grow as usize, cancel)?;
    }
    blur(&mut mask, &mut intermediate, w, h, 12, cancel)?;
    let mut bytes = vec![0u8; w * h];
    bytes
        .par_chunks_mut(65536)
        .zip(mask.par_chunks(65536))
        .for_each(|(dst, src)| {
            for (d, &value) in dst.iter_mut().zip(src) {
                *d = (value.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        });
    if !bytes.par_chunks(65536).any(|chunk| chunk.iter().any(|&v| v != 0)) {
        return Err(ApiError::invalid(
            "自动遮罩未找到可编辑区域，请调整识别词或阈值",
        ));
    }
    GrayImage::from_raw(width, height, bytes).ok_or_else(invalid_logits)
}

fn blur(
    mask: &mut [f32],
    intermediate: &mut [f32],
    width: usize,
    height: usize,
    radius: usize,
    cancel: &CancellationToken,
) -> Result<()> {
    for _ in 0..3 {
        blur_h(mask, intermediate, width, radius, cancel)?;
        blur_v(intermediate, mask, width, height, radius, cancel)?;
    }
    Ok(())
}

fn blur_h(
    src: &[f32],
    dst: &mut [f32],
    w: usize,
    radius: usize,
    cancel: &CancellationToken,
) -> Result<()> {
    let window = (2 * radius + 1) as f64;
    let pad = radius;
    let total = w + 2 * pad;
    let idx_map: Vec<usize> = (0..total)
        .map(|i| reflect_index(i as isize - pad as isize, w))
        .collect();
    dst.par_chunks_exact_mut(w)
        .enumerate()
        .try_for_each_init(
            || vec![0.0f64; total + 1],
            |prefix, (y, out_row)| {
                onnx_runtime::stopped(cancel)?;
                let in_row = &src[y * w..(y + 1) * w];
                prefix[0] = 0.0;
                for i in 0..pad {
                    prefix[i + 1] = prefix[i] + f64::from(in_row[idx_map[i]]);
                }
                let mut acc = prefix[pad];
                for (x, &v) in in_row.iter().enumerate() {
                    acc += f64::from(v);
                    prefix[pad + 1 + x] = acc;
                }
                for (i, &src_x) in idx_map.iter().enumerate().skip(pad + w) {
                    acc += f64::from(in_row[src_x]);
                    prefix[i + 1] = acc;
                }
                for (x, out) in out_row.iter_mut().enumerate() {
                    *out = ((prefix[x + 2 * radius + 1] - prefix[x]) / window) as f32;
                }
                Ok(())
            },
        )
}

fn blur_v(
    src: &[f32],
    dst: &mut [f32],
    w: usize,
    h: usize,
    radius: usize,
    cancel: &CancellationToken,
) -> Result<()> {
    // 64-column strips scanned row-by-row keep sequential L1 access while
    // preserving the exact per-column f64 prefix-sum accumulation order.
    const STRIP: usize = 64;
    let window = (2 * radius + 1) as f64;
    let pad = radius;
    let total = h + 2 * pad;
    let y_map: Vec<usize> = (0..total)
        .map(|i| reflect_index(i as isize - pad as isize, h))
        .collect();
    let num_strips = w.div_ceil(STRIP);
    let dst_addr = dst.as_mut_ptr() as usize;
    (0..num_strips).into_par_iter().try_for_each_init(
        || vec![0.0f64; (total + 1) * STRIP],
        |prefix_buf, strip| {
            onnx_runtime::stopped(cancel)?;
            let x0 = strip * STRIP;
            let cols = (w - x0).min(STRIP);
            prefix_buf[..cols].fill(0.0);
            for (i, &sy) in y_map.iter().enumerate() {
                let srow = &src[sy * w + x0..sy * w + x0 + cols];
                let prev_off = i * STRIP;
                let curr_off = (i + 1) * STRIP;
                let (head, tail) = prefix_buf.split_at_mut(curr_off);
                let prev = &head[prev_off..prev_off + cols];
                let curr = &mut tail[..cols];
                for c in 0..cols {
                    curr[c] = prev[c] + f64::from(srow[c]);
                }
            }
            for y in 0..h {
                let lo = &prefix_buf[y * STRIP..y * STRIP + cols];
                let hi = &prefix_buf[(y + 2 * radius + 1) * STRIP..(y + 2 * radius + 1) * STRIP + cols];
                // SAFETY: each strip owns disjoint column indices [x0..x0+cols) across all rows.
                unsafe {
                    let out = (dst_addr as *mut f32).add(y * w + x0);
                    for c in 0..cols {
                        *out.add(c) = ((hi[c] - lo[c]) / window) as f32;
                    }
                }
            }
            Ok(())
        },
    )
}

fn grow_h(
    src: &[f32],
    dst: &mut [f32],
    w: usize,
    radius: usize,
    cancel: &CancellationToken,
) -> Result<()> {
    dst.par_chunks_exact_mut(w)
        .enumerate()
        .try_for_each(|(y, out)| {
            onnx_runtime::stopped(cancel)?;
            let row = &src[y * w..(y + 1) * w];
            let mut count = 0u32;
            let init_end = (radius + 1).min(w);
            for &v in &row[..init_end] {
                count += u32::from(v > 0.0);
            }
            out[0] = if count > 0 { 1.0 } else { 0.0 };
            for x in 1..w {
                if x + radius < w {
                    count += u32::from(row[x + radius] > 0.0);
                }
                if x > radius {
                    count -= u32::from(row[x - radius - 1] > 0.0);
                }
                out[x] = if count > 0 { 1.0 } else { 0.0 };
            }
            Ok(())
        })
}

fn grow_v(
    src: &[f32],
    dst: &mut [f32],
    w: usize,
    h: usize,
    radius: usize,
    cancel: &CancellationToken,
) -> Result<()> {
    const STRIP: usize = 64;
    let num_strips = w.div_ceil(STRIP);
    let dst_addr = dst.as_mut_ptr() as usize;
    (0..num_strips).into_par_iter().try_for_each(|strip| {
        onnx_runtime::stopped(cancel)?;
        let x0 = strip * STRIP;
        let cols = (w - x0).min(STRIP);
        let mut counts = [0u32; STRIP];
        let init_end = (radius + 1).min(h);
        for sy in 0..init_end {
            let srow = &src[sy * w + x0..sy * w + x0 + cols];
            for c in 0..cols {
                counts[c] += u32::from(srow[c] > 0.0);
            }
        }
        // SAFETY: each strip owns disjoint columns [x0..x0+cols).
        unsafe {
            let out = (dst_addr as *mut f32).add(x0);
            for c in 0..cols {
                *out.add(c) = if counts[c] > 0 { 1.0 } else { 0.0 };
            }
        }
        for y in 1..h {
            if y + radius < h {
                let srow = &src[(y + radius) * w + x0..(y + radius) * w + x0 + cols];
                for c in 0..cols {
                    counts[c] += u32::from(srow[c] > 0.0);
                }
            }
            if y > radius {
                let srow = &src[(y - radius - 1) * w + x0..(y - radius - 1) * w + x0 + cols];
                for c in 0..cols {
                    counts[c] -= u32::from(srow[c] > 0.0);
                }
            }
            unsafe {
                let out = (dst_addr as *mut f32).add(y * w + x0);
                for c in 0..cols {
                    *out.add(c) = if counts[c] > 0 { 1.0 } else { 0.0 };
                }
            }
        }
        Ok(())
    })
}
