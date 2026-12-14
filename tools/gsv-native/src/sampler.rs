//! T2S autoregressive sampling (repetition penalty, top-k, top-p, temperature)
//! and deterministic PRNG + Box-Muller Gaussian noise for SoVITS.

pub struct Rng64 {
    state: u64,
}

impl Rng64 {
    pub fn new(seed: i64) -> Self {
        let s = if seed < 0 {
            let t = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0x9E37_79B9_7F4A_7C15);
            t ^ 0xA076_1D64_78BD_642F
        } else {
            (seed as u64) ^ 0x9E37_79B9_7F4A_7C15
        };
        Self {
            state: if s == 0 { 0xCAFE_BABE_1234_5678 } else { s },
        }
    }

    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    pub fn next_f64(&mut self) -> f64 {
        // Uniform in (0, 1)
        let u = (self.next_u64() >> 11) as f64 / ((1u64 << 53) as f64);
        u.clamp(1e-12, 1.0 - 1e-12)
    }

    /// Standard normal N(0, 1) via Box-Muller transform.
    pub fn next_normal(&mut self) -> f32 {
        let u1 = self.next_f64();
        let u2 = self.next_f64();
        let r = (-2.0 * u1.ln()).sqrt();
        let theta = 2.0 * std::f64::consts::PI * u2;
        (r * theta.cos()) as f32
    }
}

pub struct SampleParams {
    pub top_k: usize,
    pub top_p: f32,
    pub temperature: f32,
    pub repetition_penalty: f32,
    pub eos_token: i64,
}

/// Sample one semantic token matching GPT-SoVITS `sample()` in `AR/models/utils.py`.
/// Returns `(sampled_token, raw_argmax_is_eos)`.
pub fn sample_token(
    raw_logits: &[f32],
    previous_tokens: &[i64],
    step_idx: usize,
    params: &SampleParams,
    rng: &mut Rng64,
) -> (i64, bool) {
    let vocab = raw_logits.len();
    let effective_len = if step_idx < 11 {
        // Mirror TTS.py/t2s_model.py: forbid EOS for first 11 steps (~0.4s)
        vocab.saturating_sub(1)
    } else {
        vocab
    };
    let slice = &raw_logits[..effective_len];

    // Check argmax on the active slice (same as `torch.argmax(logits, dim=-1)[0] == EOS`)
    let mut argmax_idx = 0usize;
    let mut argmax_val = f32::NEG_INFINITY;
    for (i, &v) in slice.iter().enumerate() {
        if v > argmax_val {
            argmax_val = v;
            argmax_idx = i;
        }
    }
    let argmax_is_eos = (argmax_idx as i64) == params.eos_token;

    let mut logits = slice.to_vec();

    // 1. Repetition penalty over all seen tokens in `y` (prompt + generated)
    let rep = params.repetition_penalty;
    if (rep - 1.0).abs() > 1e-6 {
        let mut seen = vec![false; effective_len];
        for &tok in previous_tokens {
            if tok >= 0 && (tok as usize) < effective_len {
                seen[tok as usize] = true;
            }
        }
        for (i, &is_seen) in seen.iter().enumerate() {
            if is_seen {
                if logits[i] < 0.0 {
                    logits[i] *= rep;
                } else {
                    logits[i] /= rep;
                }
            }
        }
    }

    // 2. Temperature
    let temp = params.temperature.max(1e-5);
    for v in &mut logits {
        *v /= temp;
    }

    // 3. Sort indices descending by logit for Top-K and Top-P
    let mut indices: Vec<usize> = (0..effective_len).collect();
    indices.sort_unstable_by(|&a, &b| {
        logits[b]
            .partial_cmp(&logits[a])
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let k = if params.top_k > 0 && params.top_k < indices.len() {
        params.top_k
    } else {
        indices.len()
    };
    indices.truncate(k);

    // Softmax over top-k candidates
    let max_logit = logits[indices[0]];
    let mut probs: Vec<f64> = indices
        .iter()
        .map(|&idx| ((logits[idx] - max_logit) as f64).exp())
        .collect();
    let mut sum: f64 = probs.iter().sum();
    if sum <= 0.0 || !sum.is_finite() {
        return (indices[0] as i64, argmax_is_eos);
    }
    for p in &mut probs {
        *p /= sum;
    }

    // 4. Top-P (nucleus) filtering
    if params.top_p > 0.0 && params.top_p < 1.0 {
        let mut cum = 0.0f64;
        let mut keep = probs.len();
        for (i, &p) in probs.iter().enumerate() {
            cum += p;
            if cum >= params.top_p as f64 {
                keep = i + 1;
                break;
            }
        }
        keep = keep.max(1);
        indices.truncate(keep);
        probs.truncate(keep);
        sum = probs.iter().sum();
        if sum > 0.0 {
            for p in &mut probs {
                *p /= sum;
            }
        }
    }

    // 5. Multinomial draw
    let u = rng.next_f64();
    let mut acc = 0.0f64;
    let mut chosen = indices[0];
    for (&idx, &p) in indices.iter().zip(probs.iter()) {
        acc += p;
        if u <= acc {
            chosen = idx;
            break;
        }
    }
    (chosen as i64, argmax_is_eos)
}
