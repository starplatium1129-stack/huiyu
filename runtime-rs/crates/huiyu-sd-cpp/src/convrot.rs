//! Deterministic sd.cpp Q8/H256 conversion. CPU feature guards precede intrinsics.
use half::f16;

// GGML Q8_0 rounds halfway cases away from zero, stores a half scale per
// 32 weights, then CUDA's requantize.cu rounds the rotated rows to nearest
// even. Skipping either rounding step changes images for the same seed.
pub fn pack_row(raw: &[u8], bf16: bool, values: &mut [f32], output: &mut [u8]) -> f32 {
    #[cfg(target_arch = "x86_64")]
    if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("f16c") {
        // SAFETY: both required instruction sets are checked at runtime.
        return unsafe { pack_row_avx2(raw, bf16, values, output) };
    }
    pack_row_scalar(raw, bf16, values, output)
}

fn pack_row_scalar(raw: &[u8], bf16: bool, values: &mut [f32], output: &mut [u8]) -> f32 {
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
    rotate(values);
    let max = values.iter().map(|v| v.abs()).fold(0.0, f32::max);
    let inverse = if max > 0.0 { 127.0 / max } else { 0.0 };
    for (byte, value) in output.iter_mut().zip(values) {
        *byte = (*value * inverse).round_ties_even() as i8 as u8;
    }
    max / 127.0
}

// Each stride is a compile-time constant so LLVM can vectorize independent
// butterflies without reassociating the four additions within a result.
#[inline(always)]
fn rotate(values: &mut [f32]) {
    #[inline(always)]
    fn pass<const N: usize>(values: &mut [f32]) {
        let stride = N / 4;
        for group in values.as_chunks_mut::<N>().0 {
            for i in 0..stride {
                let (a, b, c, d) = (
                    group[i],
                    group[i + stride],
                    group[i + 2 * stride],
                    group[i + 3 * stride],
                );
                group[i] = a + b + c - d;
                group[i + stride] = a + b - c + d;
                group[i + 2 * stride] = a - b + c + d;
                group[i + 3 * stride] = -a + b + c + d;
            }
        }
    }
    pass::<4>(values);
    pass::<16>(values);
    pass::<64>(values);
    pass::<256>(values);
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,f16c")]
fn pack_row_avx2(raw: &[u8], bf16: bool, values: &mut [f32], output: &mut [u8]) -> f32 {
    use std::arch::x86_64::*;

    let sign = _mm256_set1_ps(-0.0);
    let zero = _mm256_setzero_ps();
    let max_lane = |v: __m256| {
        // SAFETY: both types are exactly eight f32 lanes, with no invalid bit patterns.
        unsafe { std::mem::transmute::<__m256, [f32; 8]>(v) }
            .into_iter()
            .fold(0.0, f32::max)
    };
    for (block, bytes) in values
        .as_chunks_mut::<32>()
        .0
        .iter_mut()
        .zip(raw.as_chunks::<64>().0)
    {
        let mut peak = zero;
        let mut inputs = [zero; 4];
        for (input, lane) in inputs.iter_mut().zip(bytes.as_chunks::<16>().0) {
            // SAFETY: the slice was split into complete 16-byte arrays. No alignment required.
            let bits = unsafe { _mm_loadu_si128(lane.as_ptr().cast()) };
            *input = if bf16 {
                _mm256_castsi256_ps(_mm256_slli_epi32::<16>(_mm256_cvtepu16_epi32(bits)))
            } else {
                _mm256_cvtph_ps(bits)
            };
            peak = _mm256_max_ps(_mm256_andnot_ps(sign, *input), peak);
        }
        let scale = max_lane(peak) / 127.0;
        let inv = _mm256_set1_ps(if scale > 0.0 { scale.recip() } else { 0.0 });
        let factor = _mm256_set1_ps(f16::from_f32(scale).to_f32() / 16.0);
        for (dst, input) in block.as_chunks_mut::<8>().0.iter_mut().zip(inputs) {
            // Compare the fraction explicitly. Adding 0.5 first can round a
            // value just below the halfway point up to the next integer.
            let x = _mm256_mul_ps(input, inv);
            let abs = _mm256_andnot_ps(sign, x);
            let whole = _mm256_floor_ps(abs);
            let up = _mm256_cmp_ps::<_CMP_GE_OQ>(_mm256_sub_ps(abs, whole), _mm256_set1_ps(0.5));
            let rounded = _mm256_add_ps(whole, _mm256_and_ps(up, _mm256_set1_ps(1.0)));
            let signed = _mm256_or_ps(rounded, _mm256_and_ps(x, sign));
            // SAFETY: dst holds exactly 8 f32 values.
            unsafe { _mm256_storeu_ps(dst.as_mut_ptr(), _mm256_mul_ps(signed, factor)) };
        }
    }
    rotate(values);
    let mut peak = zero;
    for lane in values.as_chunks::<8>().0 {
        // SAFETY: each lane is an unaligned-loadable [f32; 8].
        let x = unsafe { _mm256_loadu_ps(lane.as_ptr()) };
        peak = _mm256_max_ps(_mm256_andnot_ps(sign, x), peak);
    }
    let max = max_lane(peak);
    let inv = _mm256_set1_ps(if max > 0.0 { 127.0 / max } else { 0.0 });
    for (dst, lane) in output
        .as_chunks_mut::<8>()
        .0
        .iter_mut()
        .zip(values.as_chunks::<8>().0)
    {
        // SAFETY: read eight f32 values, then store only the low eight packed bytes.
        unsafe {
            let x = _mm256_mul_ps(_mm256_loadu_ps(lane.as_ptr()), inv);
            let finite = _mm256_and_ps(x, _mm256_cmp_ps::<_CMP_ORD_Q>(x, x));
            let q = _mm256_cvttps_epi32(_mm256_round_ps::<_MM_FROUND_TO_NEAREST_INT>(finite));
            let shorts =
                _mm_packs_epi32(_mm256_castsi256_si128(q), _mm256_extracti128_si256::<1>(q));
            _mm_storel_epi64(dst.as_mut_ptr().cast(), _mm_packs_epi16(shorts, shorts));
        }
    }
    max / 127.0
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
