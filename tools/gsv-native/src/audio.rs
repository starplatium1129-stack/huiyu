//! WAV I/O, Kaiser-windowed sinc resampling, 2048-point STFT magnitude spectrogram,
//! and Kaldi-compatible 80-mel log filterbank features.

use std::{
    f64::consts::PI,
    fs::File,
    io::{BufReader, Read},
    path::Path,
};

#[derive(Debug, Clone)]
pub struct AudioData {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

/// Read a mono or stereo WAV file (PCM 16/24/32-bit int or IEEE 32-bit float) into mono f32 [-1, 1].
pub fn read_wav_mono(path: &Path) -> Result<AudioData, String> {
    let mut reader = BufReader::new(File::open(path).map_err(|e| format!("无法打开音频 {}: {e}", path.display()))?);
    let mut header = [0u8; 12];
    reader.read_exact(&mut header).map_err(|e| format!("读取 WAV 头失败: {e}"))?;
    if &header[0..4] != b"RIFF" || &header[8..12] != b"WAVE" {
        return Err(format!("不支持的音频格式（仅支持 WAV）: {}", path.display()));
    }

    let mut audio_format: u16 = 0;
    let mut num_channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut raw_data: Option<Vec<u8>> = None;

    loop {
        let mut chunk_hdr = [0u8; 8];
        match reader.read_exact(&mut chunk_hdr) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(format!("读取 WAV 块头失败: {e}")),
        }
        let chunk_id = &chunk_hdr[0..4];
        let chunk_size = u32::from_le_bytes(chunk_hdr[4..8].try_into().unwrap()) as usize;
        if chunk_size > 256 * 1024 * 1024 {
            return Err("WAV 文件过大".into());
        }
        let mut buf = vec![0u8; chunk_size];
        reader.read_exact(&mut buf).map_err(|e| format!("读取 WAV 数据块失败: {e}"))?;
        if chunk_size % 2 == 1 {
            let mut pad = [0u8; 1];
            let _ = reader.read_exact(&mut pad);
        }
        if chunk_id == b"fmt " {
            if buf.len() < 16 {
                return Err("WAV fmt 块不完整".into());
            }
            audio_format = u16::from_le_bytes(buf[0..2].try_into().unwrap());
            num_channels = u16::from_le_bytes(buf[2..4].try_into().unwrap());
            sample_rate = u32::from_le_bytes(buf[4..8].try_into().unwrap());
            bits_per_sample = u16::from_le_bytes(buf[14..16].try_into().unwrap());
            if audio_format == 0xFFFE && buf.len() >= 26 {
                audio_format = u16::from_le_bytes(buf[24..26].try_into().unwrap());
            }
        } else if chunk_id == b"data" {
            raw_data = Some(buf);
            if sample_rate > 0 {
                break;
            }
        }
    }

    let data = raw_data.ok_or_else(|| "WAV 缺少 data 块".to_string())?;
    if num_channels == 0 || sample_rate == 0 {
        return Err("WAV 缺少有效 fmt 参数".into());
    }
    let ch = num_channels as usize;
    let mut mono = Vec::new();
    match (audio_format, bits_per_sample) {
        (1, 16) => {
            let frames = data.len() / (2 * ch);
            mono.reserve(frames);
            for f in 0..frames {
                let mut acc = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 2;
                    let s = i16::from_le_bytes([data[off], data[off + 1]]) as f32 / 32768.0;
                    acc += s;
                }
                mono.push(acc / ch as f32);
            }
        }
        (1, 24) => {
            let frames = data.len() / (3 * ch);
            mono.reserve(frames);
            for f in 0..frames {
                let mut acc = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 3;
                    let b0 = data[off] as i32;
                    let b1 = (data[off + 1] as i32) << 8;
                    let b2 = ((data[off + 2] as i8) as i32) << 16;
                    let v = b0 | b1 | b2;
                    acc += v as f32 / 8388608.0;
                }
                mono.push(acc / ch as f32);
            }
        }
        (1, 32) => {
            let frames = data.len() / (4 * ch);
            mono.reserve(frames);
            for f in 0..frames {
                let mut acc = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 4;
                    let v = i32::from_le_bytes(data[off..off + 4].try_into().unwrap());
                    acc += (v as f64 / 2147483648.0) as f32;
                }
                mono.push(acc / ch as f32);
            }
        }
        (3, 32) => {
            let frames = data.len() / (4 * ch);
            mono.reserve(frames);
            for f in 0..frames {
                let mut acc = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 4;
                    let v = f32::from_le_bytes(data[off..off + 4].try_into().unwrap());
                    acc += v;
                }
                mono.push(acc / ch as f32);
            }
        }
        _ => {
            return Err(format!(
                "不支持的 WAV 编码 format={audio_format} bits={bits_per_sample}"
            ));
        }
    }
    Ok(AudioData {
        sample_rate,
        samples: mono,
    })
}

/// Encode mono f32 samples into 16-bit signed little-endian PCM bytes.
pub fn encode_pcm16(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
        let v = (clamped * 32767.0).round() as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Encode mono f32 samples into a standard 16-bit PCM WAV byte buffer.
pub fn encode_wav_pcm16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let pcm = encode_pcm16(samples);
    let data_len = pcm.len() as u32;
    let riff_len = 36 + data_len;
    let byte_rate = sample_rate * 2;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_len.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes()); // block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&pcm);
    wav
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let half_x = x * 0.5;
    for k in 1..25 {
        term *= (half_x / k as f64) * (half_x / k as f64);
        sum += term;
        if term < 1e-12 * sum {
            break;
        }
    }
    sum
}

fn gcd_u32(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a.max(1)
}

/// High-quality Kaiser-windowed sinc resampler (matches torchaudio/librosa closely).
/// Uses a precomputed polyphase filter table for exact rational sample-rate ratios.
pub fn resample(samples: &[f32], src_sr: u32, dst_sr: u32) -> Vec<f32> {
    if src_sr == dst_sr || samples.is_empty() {
        return samples.to_vec();
    }
    let ratio = dst_sr as f64 / src_sr as f64;
    let out_len = ((samples.len() as f64) * ratio).ceil() as usize;
    let cutoff = ratio.min(1.0) * 0.96;
    let half_width: i64 = if ratio < 1.0 {
        (16.0 / ratio).ceil() as i64
    } else {
        16
    };
    let beta = 6.0;
    let inv_i0 = 1.0 / bessel_i0(beta);
    let mut out = Vec::with_capacity(out_len);
    let n = samples.len() as i64;

    let g = gcd_u32(src_sr, dst_sr);
    let up = (dst_sr / g) as usize;
    let down = (src_sr / g) as u64;
    let taps = (2 * half_width + 1) as usize;

    if up <= 1024 {
        let hw_f = half_width as f64;
        let up_f = up as f64;
        let mut coeffs = vec![0.0f64; up * taps];
        let mut inv_norms = vec![0.0f64; up];
        for phase in 0..up {
            let frac = (phase as f64) / up_f;
            let row = &mut coeffs[phase * taps..(phase + 1) * taps];
            let mut norm = 0.0f64;
            for (t, slot) in row.iter_mut().enumerate().take(taps) {
                let d = (t as i64) - half_width;
                let x = frac - (d as f64);
                let u = x / hw_f;
                if u.abs() >= 1.0 {
                    continue;
                }
                let win = bessel_i0(beta * (1.0 - u * u).sqrt()) * inv_i0;
                let sx = x * cutoff;
                let sinc = if sx.abs() < 1e-9 {
                    1.0
                } else {
                    (PI * sx).sin() / (PI * sx)
                };
                let w = sinc * cutoff * win;
                *slot = w;
                norm += w;
            }
            inv_norms[phase] = if norm.abs() > 1e-12 { 1.0 / norm } else { 0.0 };
        }

        let up_u64 = up as u64;
        for i in 0..out_len {
            let num = (i as u64) * down;
            let center = (num / up_u64) as i64;
            let phase = (num % up_u64) as usize;
            let row = &coeffs[phase * taps..(phase + 1) * taps];
            let k_start = center - half_width;
            let k_end = center + half_width;
            if k_start >= 0 && k_end < n {
                let src_slice = &samples[k_start as usize..(k_start as usize + taps)];
                let mut acc = 0.0f64;
                for t in 0..taps {
                    acc += (src_slice[t] as f64) * row[t];
                }
                out.push((acc * inv_norms[phase]) as f32);
            } else {
                let mut acc = 0.0f64;
                let mut norm = 0.0f64;
                let t_lo = if k_start < 0 { (-k_start) as usize } else { 0 };
                let t_hi = if k_end >= n {
                    (taps as i64 - (k_end - n + 1)).max(0) as usize
                } else {
                    taps
                };
                for t in t_lo..t_hi {
                    let w = row[t];
                    if w != 0.0 {
                        acc += (samples[(k_start + t as i64) as usize] as f64) * w;
                        norm += w;
                    }
                }
                out.push(if norm.abs() > 1e-12 { (acc / norm) as f32 } else { 0.0 });
            }
        }
        return out;
    }

    for i in 0..out_len {
        let src_pos = (i as f64) / ratio;
        let center = src_pos.floor() as i64;
        let mut acc = 0.0f64;
        let mut norm = 0.0f64;
        for k in (center - half_width)..=(center + half_width) {
            if k < 0 || k >= n {
                continue;
            }
            let x = src_pos - k as f64;
            let u = x / (half_width as f64);
            if u.abs() >= 1.0 {
                continue;
            }
            let win = bessel_i0(beta * (1.0 - u * u).sqrt()) * inv_i0;
            let sx = x * cutoff;
            let sinc = if sx.abs() < 1e-9 {
                1.0
            } else {
                (PI * sx).sin() / (PI * sx)
            };
            let w = sinc * cutoff * win;
            acc += (samples[k as usize] as f64) * w;
            norm += w;
        }
        out.push(if norm.abs() > 1e-12 { (acc / norm) as f32 } else { 0.0 });
    }
    out
}

/// In-place radix-2 Cooley-Tukey FFT (`n` must be a power of two).
fn fft_radix2(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    debug_assert!(n.is_power_of_two() && im.len() == n);
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2usize;
    while len <= n {
        let half = len >> 1;
        let ang = -2.0 * PI / (len as f64);
        let wlen_re = ang.cos();
        let wlen_im = ang.sin();
        for start in (0..n).step_by(len) {
            let mut w_re = 1.0;
            let mut w_im = 0.0;
            for k in 0..half {
                let u_re = re[start + k];
                let u_im = im[start + k];
                let vr = re[start + k + half];
                let vi = im[start + k + half];
                let t_re = vr * w_re - vi * w_im;
                let t_im = vr * w_im + vi * w_re;
                re[start + k] = u_re + t_re;
                im[start + k] = u_im + t_im;
                re[start + k + half] = u_re - t_re;
                im[start + k + half] = u_im - t_im;
                let next_re = w_re * wlen_re - w_im * wlen_im;
                let next_im = w_re * wlen_im + w_im * wlen_re;
                w_re = next_re;
                w_im = next_im;
            }
        }
        len <<= 1;
    }
}

fn reflect_pad(samples: &[f32], pad: usize) -> Vec<f32> {
    let n = samples.len();
    let mut out = Vec::with_capacity(n + 2 * pad);
    if n <= 1 {
        let v = samples.first().copied().unwrap_or(0.0);
        out.resize(n + 2 * pad, v);
        return out;
    }
    let reflect_idx = |idx: isize| -> usize {
        let period = (n - 1) as isize;
        let mut m = idx.rem_euclid(2 * period);
        if m > period {
            m = 2 * period - m;
        }
        m as usize
    };
    for i in 0..pad {
        let src = reflect_idx(-((pad - i) as isize));
        out.push(samples[src]);
    }
    out.extend_from_slice(samples);
    for i in 0..pad {
        let src = reflect_idx((n as isize) + (i as isize));
        out.push(samples[src]);
    }
    out
}

/// Exact match to GPT-SoVITS `spectrogram_torch(y, n_fft=2048, hop_size=640, win_size=2048, center=False)`.
/// Returns `(n_bins=1025, n_frames, data)` in row-major `[1, 1025, n_frames]` layout.
pub fn spectrogram_v2pro(audio_32k: &[f32]) -> (usize, usize, Vec<f32>) {
    const N_FFT: usize = 2048;
    const HOP: usize = 640;
    const N_BINS: usize = N_FFT / 2 + 1;
    let pad = (N_FFT - HOP) / 2; // 704
    let padded = reflect_pad(audio_32k, pad);
    let n_frames = if padded.len() >= N_FFT {
        (padded.len() - N_FFT) / HOP + 1
    } else {
        1
    };

    // Periodic Hann window matching torch.hann_window(2048, periodic=True)
    let window: Vec<f64> = (0..N_FFT)
        .map(|i| 0.5 * (1.0 - (2.0 * PI * (i as f64) / (N_FFT as f64)).cos()))
        .collect();

    let mut out = vec![0.0f32; N_BINS * n_frames];
    let mut re = vec![0.0f64; N_FFT];
    let mut im = vec![0.0f64; N_FFT];

    for frame in 0..n_frames {
        let start = frame * HOP;
        for i in 0..N_FFT {
            let s = padded.get(start + i).copied().unwrap_or(0.0) as f64;
            re[i] = s * window[i];
            im[i] = 0.0;
        }
        fft_radix2(&mut re, &mut im);
        for bin in 0..N_BINS {
            let mag = (re[bin] * re[bin] + im[bin] * im[bin] + 1e-6).sqrt() as f32;
            out[bin * n_frames + frame] = mag;
        }
    }
    (N_BINS, n_frames, out)
}

fn hz_to_mel_kaldi(hz: f64) -> f64 {
    1127.0 * (1.0 + hz / 700.0).ln()
}

/// Exact match to `GPT_SoVITS/eres2net/kaldi.py::fbank(wav, num_mel_bins=80, sample_frequency=16000, dither=0)`.
/// Returns `(n_frames, 80, data)` in row-major `[1, n_frames, 80]` layout.
pub fn kaldi_fbank_80(audio_16k: &[f32]) -> (usize, usize, Vec<f32>) {
    const SR: f64 = 16000.0;
    const WIN_LEN: usize = 400; // 25ms
    const SHIFT: usize = 160;   // 10ms
    const N_FFT: usize = 512;
    const N_BINS: usize = N_FFT / 2 + 1;
    const NUM_MELS: usize = 80;
    const LOW_FREQ: f64 = 20.0;
    const HIGH_FREQ: f64 = SR * 0.5;
    const PREEMPH: f64 = 0.97;
    const EPS: f64 = f32::EPSILON as f64;

    if audio_16k.len() < WIN_LEN {
        return (1, NUM_MELS, vec![EPS.ln() as f32; NUM_MELS]);
    }
    let n_frames = 1 + (audio_16k.len() - WIN_LEN) / SHIFT;

    // Povey window: (0.5 - 0.5 * cos(2*pi*n/(N-1)))^0.85
    let window: Vec<f64> = (0..WIN_LEN)
        .map(|i| {
            let hann = 0.5 - 0.5 * (2.0 * PI * (i as f64) / ((WIN_LEN - 1) as f64)).cos();
            hann.max(0.0).powf(0.85)
        })
        .collect();

    // Kaldi mel filterbank
    let mel_low = hz_to_mel_kaldi(LOW_FREQ);
    let mel_high = hz_to_mel_kaldi(HIGH_FREQ);
    let mel_delta = (mel_high - mel_low) / ((NUM_MELS + 1) as f64);
    let fft_bin_width = SR / (N_FFT as f64);

    let mut mel_weights = vec![0.0f64; NUM_MELS * N_BINS];
    for m in 0..NUM_MELS {
        let left_mel = mel_low + (m as f64) * mel_delta;
        let center_mel = mel_low + ((m + 1) as f64) * mel_delta;
        let right_mel = mel_low + ((m + 2) as f64) * mel_delta;
        for b in 0..(N_FFT / 2) {
            let mel = hz_to_mel_kaldi(fft_bin_width * (b as f64));
            let up = (mel - left_mel) / (center_mel - left_mel);
            let down = (right_mel - mel) / (right_mel - center_mel);
            let w = up.min(down).max(0.0);
            mel_weights[m * N_BINS + b] = w;
        }
    }

    let mut out = vec![0.0f32; n_frames * NUM_MELS];
    let mut frame_buf = [0.0f64; WIN_LEN];
    let mut re = [0.0f64; N_FFT];
    let mut im = [0.0f64; N_FFT];

    for f in 0..n_frames {
        let start = f * SHIFT;
        // 1. Remove DC offset per frame
        let mut mean = 0.0f64;
        for i in 0..WIN_LEN {
            let v = audio_16k[start + i] as f64;
            frame_buf[i] = v;
            mean += v;
        }
        mean /= WIN_LEN as f64;
        for v in &mut frame_buf {
            *v -= mean;
        }
        // 2. Pre-emphasis (in-place from back; sample 0 multiplied by 1 - preemph)
        let first = frame_buf[0];
        for i in (1..WIN_LEN).rev() {
            frame_buf[i] -= PREEMPH * frame_buf[i - 1];
        }
        frame_buf[0] = first * (1.0 - PREEMPH);
        // 3. Apply Povey window + zero-pad to 512
        re.fill(0.0);
        im.fill(0.0);
        for i in 0..WIN_LEN {
            re[i] = frame_buf[i] * window[i];
        }
        fft_radix2(&mut re, &mut im);
        // 4. Power spectrum -> Mel energies -> log
        for m in 0..NUM_MELS {
            let row = &mel_weights[m * N_BINS..(m + 1) * N_BINS];
            let mut energy = 0.0f64;
            for b in 0..N_BINS {
                let w = row[b];
                if w > 0.0 {
                    energy += w * (re[b] * re[b] + im[b] * im[b]);
                }
            }
            out[f * NUM_MELS + m] = energy.max(EPS).ln() as f32;
        }
    }
    (n_frames, NUM_MELS, out)
}
