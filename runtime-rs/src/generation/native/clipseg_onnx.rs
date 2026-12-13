//! CLIPSeg using the pinned ONNX export and local CLIP tokenizer files.
//! The mask filters follow MASK_PROCESSING_LICENSE.txt, as in clipseg_mask.py.
use super::aux_onnx::Auxiliary;
use crate::{
    error::{ApiError, Result},
    onnx_runtime,
};
use image::{DynamicImage, GrayImage, imageops::FilterType};
use ort::value::Tensor;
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

pub(crate) fn available(models_root: &Path) -> bool {
    onnx_runtime::is_installed(models_root)
        && onnx_runtime::auxiliary_model(ID)
            .files
            .iter()
            .all(|file| file.present(models_root))
}

pub(super) fn model_dir(models_root: &Path) -> std::path::PathBuf {
    models_root.join(&onnx_runtime::auxiliary_model(ID).path)
}

pub(crate) fn phrases(prompt: &str) -> Result<Vec<&str>> {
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
            vocab = Some(serde_json::from_reader(&lease.file)?);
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
    let pixels = preprocess(image);
    onnx_runtime::stopped(cancel)?;
    let mut average = vec![0.0; AREA];
    let length = tokens.iter().map(Vec::len).max().unwrap();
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
        let pixels = Tensor::from_array(([count, 3, SIDE, SIDE], pixels.repeat(count)))
            .map_err(onnx_runtime::ort_error)?;
        let output = session.run(
            vec![
                ("input_ids", ids.into_dyn()),
                ("attention_mask", attention.into_dyn()),
                ("pixel_values", pixels.into_dyn()),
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

fn preprocess(image: &DynamicImage) -> Vec<f32> {
    let resized = image::imageops::resize(
        &onnx_runtime::rgb_on_white(image),
        SIDE as u32,
        SIDE as u32,
        FilterType::Triangle,
    );
    let mean = [0.485, 0.456, 0.406];
    let std = [0.229, 0.224, 0.225];
    let mut pixels = vec![0.0; 3 * AREA];
    for (index, pixel) in resized.pixels().enumerate() {
        for (channel, value) in pixel.0.into_iter().enumerate() {
            pixels[channel * AREA + index] =
                (f32::from(value) / 255.0 - mean[channel]) / std[channel];
        }
    }
    pixels
}

fn invalid_logits() -> ApiError {
    ApiError::new(
        502,
        "CLIPSEG_INFERENCE_FAILED",
        "CLIPSeg 返回了无效的遮罩数据",
    )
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
    let mut mask = Vec::with_capacity(w * h);
    for y in 0..h {
        onnx_runtime::stopped(cancel)?;
        let (lo, hi, fraction) = sample(y, h);
        for &(left, right, blend) in &xs {
            let top = logits[lo * SIDE + left] * (1.0 - blend) + logits[lo * SIDE + right] * blend;
            let bottom =
                logits[hi * SIDE + left] * (1.0 - blend) + logits[hi * SIDE + right] * blend;
            mask.push(top * (1.0 - fraction) + bottom * fraction);
        }
    }
    let mut intermediate = vec![0.0; mask.len()];
    blur(&mut mask, &mut intermediate, w, h, 2, cancel)?;
    for value in &mut mask {
        let probability = 1.0f32 / (1.0 + (-*value).exp());
        *value = if f64::from(probability) >= threshold {
            1.0
        } else {
            0.0
        };
    }
    if !mask.contains(&1.0) {
        return Err(ApiError::invalid(
            "自动遮罩未找到可编辑区域，请调整识别词或阈值",
        ));
    }
    if grow > 0 {
        filter_axis(
            &mask,
            &mut intermediate,
            h,
            w,
            w,
            1,
            grow as usize,
            false,
            cancel,
        )?;
        filter_axis(
            &intermediate,
            &mut mask,
            w,
            h,
            1,
            w,
            grow as usize,
            false,
            cancel,
        )?;
    }
    blur(&mut mask, &mut intermediate, w, h, 12, cancel)?;
    let bytes: Vec<_> = mask
        .into_iter()
        .map(|value| (value.clamp(0.0, 1.0) * 255.0).round() as u8)
        .collect();
    if !bytes.iter().any(|value| *value != 0) {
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
        filter_axis(
            mask,
            intermediate,
            height,
            width,
            width,
            1,
            radius,
            true,
            cancel,
        )?;
        filter_axis(
            intermediate,
            mask,
            width,
            height,
            1,
            width,
            radius,
            true,
            cancel,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn filter_axis(
    source: &[f32],
    target: &mut [f32],
    lines: usize,
    length: usize,
    line_stride: usize,
    pixel_stride: usize,
    radius: usize,
    reflect: bool,
    cancel: &CancellationToken,
) -> Result<()> {
    let pad = if reflect { radius } else { 0 };
    let mut prefix = vec![0.0f64; length + 2 * pad + 1];
    let window = (2 * radius + 1) as f64;
    for line in 0..lines {
        onnx_runtime::stopped(cancel)?;
        let offset = line * line_stride;
        for i in 0..prefix.len() - 1 {
            let index = i as isize - pad as isize;
            let reflected = if length == 1 {
                0
            } else if reflect {
                let period = 2 * (length - 1);
                let pos = index.rem_euclid(period as isize) as usize;
                pos.min(period - pos)
            } else {
                i
            };
            prefix[i + 1] = prefix[i] + f64::from(source[offset + reflected * pixel_stride]);
        }
        for i in 0..length {
            let value = if reflect {
                ((prefix[i + 2 * radius + 1] - prefix[i]) / window) as f32
            } else {
                let end = (i + radius + 1).min(length);
                if prefix[end] > prefix[i.saturating_sub(radius)] {
                    1.0
                } else {
                    0.0
                }
            };
            target[offset + i * pixel_stride] = value;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn evicts_resident_on_root_change_or_idle() {
        onnx_runtime::resident::assert_reuse_and_release("session and tokenizer");
    }

    #[test]
    fn clip_bpe_matches_pinned_english_token_ids() {
        // The relevant rows and their relative order from the pinned CLIP vocabulary and merges.
        let vocab = [
            ("hello</w>", 3306),
            ("world</w>", 1002),
            ("a</w>", 320),
            ("red</w>", 736),
            ("dress</w>", 2595),
            ("blue</w>", 1746),
            ("eyes</w>", 3095),
            ("cat</w>", 2368),
            ("don</w>", 847),
            ("'t</w>", 713),
            ("2</w>", 273),
        ]
        .into_iter()
        .map(|(word, id)| (word.to_owned(), id))
        .collect();
        let merges = "#version: 0.2\nr e\no r\no n</w>\na t</w>\ne s</w>\ne l\ns s</w>\nw or\nl u\n' t</w>\nl d</w>\nre d</w>\nel l\nd on</w>\nd re\nwor ld</w>\nb lu\ne y\nblu e</w>\nc at</w>\nell o</w>\ndre ss</w>\ney es</w>\nh ello</w>";
        let tokenizer = Tokenizer::new(vocab, merges).unwrap();
        assert_eq!(
            tokenizer.encode(" Hello \t WORLD ").unwrap(),
            [49406, 3306, 1002, 49407]
        );
        assert_eq!(
            tokenizer.encode("a red dress").unwrap(),
            [49406, 320, 736, 2595, 49407]
        );
        assert_eq!(
            tokenizer.encode("don't 2").unwrap(),
            [49406, 847, 713, 273, 49407]
        );
        assert_eq!(tokenizer.encode(&"cat ".repeat(75)).unwrap().len(), 77);
        assert!(tokenizer.encode(&"cat ".repeat(76)).is_err());
    }

    #[test]
    fn logits_mask_thresholds_grows_and_feathers() {
        let cancel = CancellationToken::new();
        assert!(logits_mask(&vec![-10.0; AREA], 47, 37, 0.45, 8, &cancel).is_err());
        let full = logits_mask(&vec![0.0; AREA], 9, 11, 0.5, 0, &cancel).unwrap();
        assert!(full.iter().all(|value| *value == 255));
        let mut logits = vec![-12.0; AREA];
        for y in 112..240 {
            logits[y * SIDE + 112..y * SIDE + 240].fill(12.0);
        }
        let kernel = logits_mask(&logits, 151, 151, 0.5, 0, &cancel).unwrap();
        let grown = logits_mask(&logits, 151, 151, 0.5, 8, &cancel).unwrap();
        assert!(grown.get_pixel(38, 75)[0] > kernel.get_pixel(38, 75)[0]);
        assert!(grown.get_pixel(75, 75)[0] > grown.get_pixel(48, 75)[0]);
        assert_eq!(grown.get_pixel(0, 0)[0], 0);
    }
}
