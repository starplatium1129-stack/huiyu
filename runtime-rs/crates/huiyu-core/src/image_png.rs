//! Shared lossless multi-threaded PNG encoder using parallel Up row filtering,
//! AVX2-accelerated Adler-32, and independent raw deflate strips joined into a
//! single standard RFC 1950 zlib stream.

use rayon::prelude::*;
use std::sync::LazyLock;

const ADLER_BASE: u32 = 65521;
const PARALLEL_PNG_MIN_BYTES: usize = 128 * 1024;
const PARALLEL_PNG_MIN_ROWS: u32 = 16;

fn adler32_scalar(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for block in data.chunks(5552) {
        for &b in block {
            s1 += u32::from(b);
            s2 += s1;
        }
        s1 %= ADLER_BASE;
        s2 %= ADLER_BASE;
    }
    (s2 << 16) | s1
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn adler32_avx2(data: &[u8]) -> u32 {
    use std::arch::x86_64::*;
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    let zero = _mm256_setzero_si256();
    let ones = _mm256_set1_epi16(1);
    let weights = _mm256_setr_epi8(
        32, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10,
        9, 8, 7, 6, 5, 4, 3, 2, 1,
    );
    for block in data.chunks(5536) {
        let mut chunks = block.chunks_exact(32);
        let n = chunks.len();
        if n > 0 {
            let mut vs1 = _mm256_setzero_si256();
            let mut vs2 = _mm256_setzero_si256();
            let mut vs1_prev = _mm256_setzero_si256();
            for chunk in &mut chunks {
                let bytes = unsafe { _mm256_loadu_si256(chunk.as_ptr() as *const __m256i) };
                vs1_prev = _mm256_add_epi32(vs1_prev, vs1);
                let sad = _mm256_sad_epu8(bytes, zero);
                vs1 = _mm256_add_epi32(vs1, sad);
                let mad16 = _mm256_maddubs_epi16(bytes, weights);
                let mad32 = _mm256_madd_epi16(mad16, ones);
                vs2 = _mm256_add_epi32(vs2, mad32);
            }
            s2 = s2.wrapping_add(s1.wrapping_mul((n * 32) as u32));
            let total_s2_vec = _mm256_add_epi32(vs2, _mm256_slli_epi32(vs1_prev, 5));
            let mut tmp1 = [0u32; 8];
            let mut tmp2 = [0u32; 8];
            unsafe {
                _mm256_storeu_si256(tmp1.as_mut_ptr() as *mut __m256i, vs1);
                _mm256_storeu_si256(tmp2.as_mut_ptr() as *mut __m256i, total_s2_vec);
            }
            s1 += tmp1[0] + tmp1[2] + tmp1[4] + tmp1[6];
            s2 += tmp2.iter().sum::<u32>();
        }
        for &b in chunks.remainder() {
            s1 += u32::from(b);
            s2 += s1;
        }
        s1 %= ADLER_BASE;
        s2 %= ADLER_BASE;
    }
    (s2 << 16) | s1
}

#[inline]
fn adler32_chunk(data: &[u8]) -> u32 {
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { adler32_avx2(data) };
        }
    }
    adler32_scalar(data)
}

fn adler32_combine(adler1: u32, adler2: u32, len2: usize) -> u32 {
    let rem = (len2 % ADLER_BASE as usize) as u32;
    let mut sum1 = adler1 & 0xffff;
    let mut sum2 = ((u64::from(rem) * u64::from(sum1)) % u64::from(ADLER_BASE)) as u32;
    sum1 += (adler2 & 0xffff) + ADLER_BASE - 1;
    sum2 += ((adler1 >> 16) & 0xffff) + ((adler2 >> 16) & 0xffff) + ADLER_BASE - rem;
    if sum1 >= ADLER_BASE {
        sum1 -= ADLER_BASE;
    }
    if sum1 >= ADLER_BASE {
        sum1 -= ADLER_BASE;
    }
    if sum2 >= (ADLER_BASE << 1) {
        sum2 -= ADLER_BASE << 1;
    }
    if sum2 >= ADLER_BASE {
        sum2 -= ADLER_BASE;
    }
    sum1 | (sum2 << 16)
}

fn write_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(payload);
    let mut crc = flate2::Crc::new();
    crc.update(tag);
    crc.update(payload);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

fn encode_png_single_thread(
    raw: &[u8],
    w: u32,
    h: u32,
    color: png::ColorType,
    itxt_dgl: Option<&str>,
) -> std::result::Result<Vec<u8>, String> {
    let estimated = (raw.len() / 2).max(64 * 1024);
    let mut out = Vec::with_capacity(estimated);
    let mut encoder = png::Encoder::new(&mut out, w, h);
    encoder.set_color(color);
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_filter(png::Filter::Up);
    if let Some(recipe) = itxt_dgl.filter(|r| !r.is_empty()) {
        encoder
            .add_itxt_chunk("dgl".into(), recipe.to_owned())
            .map_err(|e| e.to_string())?;
    }
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(raw).map_err(|e| e.to_string())?;
    writer.finish().map_err(|e| e.to_string())?;
    Ok(out)
}

struct BitWriter {
    out: Vec<u8>,
    buf: u64,
    nbits: u32,
}

impl BitWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            out: Vec::with_capacity(cap),
            buf: 0,
            nbits: 0,
        }
    }

    #[inline(always)]
    fn write_bits(&mut self, bits: u64, n: u32) {
        debug_assert!(n <= 64);
        self.buf |= bits << self.nbits;
        self.nbits += n;
        if self.nbits >= 64 {
            self.out.extend_from_slice(&self.buf.to_le_bytes());
            self.nbits -= 64;
            self.buf = bits.checked_shr(n - self.nbits).unwrap_or(0);
        }
    }

    fn flush_to_byte(&mut self) {
        if self.nbits > 0 {
            let bytes = self.nbits.div_ceil(8) as usize;
            self.out.extend_from_slice(&self.buf.to_le_bytes()[..bytes]);
            self.buf = 0;
            self.nbits = 0;
        }
    }
}

struct DeltaDeflateTable {
    codes: [u16; 286],
    lens: [u8; 286],
    header_mid: (Vec<u8>, u64, u32),
    header_last: (Vec<u8>, u64, u32),
}

static DELTA_DEFLATE_TABLE: LazyLock<DeltaDeflateTable> = LazyLock::new(|| {
    let mut lens = [0u8; 286];
    lens[0] = 2;
    for d in 1u8..=127 {
        let len = match d {
            1 => 4,
            2..=3 => 5,
            4..=7 => 6,
            8..=15 => 7,
            16..=31 => 9,
            32..=63 => 10,
            _ => 11,
        };
        lens[usize::from(d)] = len;
        lens[usize::from(d.wrapping_neg())] = len;
    }
    lens[128] = 10;
    lens[256] = 10;
    for sym in 257..=264 {
        lens[sym] = 8;
    }
    for sym in 265..=272 {
        lens[sym] = 10;
    }
    for sym in 273..=284 {
        lens[sym] = 11;
    }
    lens[285] = 6;

    let mut bl_count = [0u32; 16];
    let mut kraft = 0u32;
    for &l in &lens {
        bl_count[usize::from(l)] += 1;
        kraft += 1u32 << (15 - l);
    }
    assert_eq!(
        kraft, 32768,
        "canonical Huffman table must satisfy Kraft equality"
    );

    let mut next_code = [0u16; 16];
    let mut code = 0u16;
    for bits in 1..=15 {
        code = (code + bl_count[bits - 1] as u16) << 1;
        next_code[bits] = code;
    }
    let mut codes = [0u16; 286];
    for (sym, &l) in lens.iter().enumerate() {
        let c = next_code[usize::from(l)];
        next_code[usize::from(l)] += 1;
        codes[sym] = c.reverse_bits() >> (16 - l);
    }

    let build_header = |bfinal: u64| {
        const CL_ORDER: [usize; 19] = [
            16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
        ];
        let mut bw = BitWriter::with_capacity(180);
        bw.write_bits(bfinal, 1);
        bw.write_bits(2, 2);
        bw.write_bits((286 - 257) as u64, 5);
        bw.write_bits(0, 5);
        bw.write_bits((19 - 4) as u64, 4);
        for &cl_sym in &CL_ORDER {
            bw.write_bits(if cl_sym < 16 { 4 } else { 0 }, 3);
        }
        let rev4 = |v: u8| -> u64 { u64::from(v.reverse_bits() >> 4) };
        for &l in &lens {
            bw.write_bits(rev4(l), 4);
        }
        bw.write_bits(rev4(1), 4);
        (bw.out, bw.buf, bw.nbits)
    };

    DeltaDeflateTable {
        codes,
        lens,
        header_mid: build_header(0),
        header_last: build_header(1),
    }
});

#[inline(always)]
fn deflate_len_code(len: u32) -> (usize, u32, u64) {
    match len {
        3..=10 => (254 + len as usize, 0, 0),
        11..=18 => {
            let off = len - 11;
            (265 + (off >> 1) as usize, 1, u64::from(off & 1))
        }
        19..=34 => {
            let off = len - 19;
            (269 + (off >> 2) as usize, 2, u64::from(off & 3))
        }
        35..=66 => {
            let off = len - 35;
            (273 + (off >> 3) as usize, 3, u64::from(off & 7))
        }
        67..=130 => {
            let off = len - 67;
            (277 + (off >> 4) as usize, 4, u64::from(off & 15))
        }
        131..=257 => {
            let off = len - 131;
            (281 + (off >> 5) as usize, 5, u64::from(off & 31))
        }
        _ => (285, 0, 0),
    }
}

fn compress_raw_deflate_strip(filtered: &[u8], is_last: bool) -> Vec<u8> {
    let table = &*DELTA_DEFLATE_TABLE;
    let codes = &table.codes;
    let lens = &table.lens;
    let (hdr_bytes, hdr_buf, hdr_nbits) = if is_last {
        &table.header_last
    } else {
        &table.header_mid
    };
    let mut bw = BitWriter::with_capacity(filtered.len() / 2 + hdr_bytes.len() + 64);
    bw.out.extend_from_slice(hdr_bytes);
    bw.buf = *hdr_buf;
    bw.nbits = *hdr_nbits;

    let emit_zero_run = |bw: &mut BitWriter, mut run: u32| {
        bw.write_bits(u64::from(codes[0]), u32::from(lens[0]));
        run -= 1;
        while run >= 258 {
            bw.write_bits(u64::from(codes[285]), u32::from(lens[285]) + 1);
            run -= 258;
        }
        if run >= 4 {
            let (sym, extra_n, extra_v) = deflate_len_code(run);
            bw.write_bits(u64::from(codes[sym]), u32::from(lens[sym]));
            bw.write_bits(extra_v, extra_n + 1);
        } else {
            let c0 = u64::from(codes[0]);
            let l0 = u32::from(lens[0]);
            for _ in 0..run {
                bw.write_bits(c0, l0);
            }
        }
    };

    let mut run = 0u32;
    let mut chunks = filtered.chunks_exact(8);
    for chunk in &mut chunks {
        let word = u64::from_le_bytes(chunk.try_into().unwrap());
        if word == 0 {
            run += 8;
            continue;
        }
        if run > 0 {
            let lead_zeros = word.trailing_zeros() / 8;
            emit_zero_run(&mut bw, run + lead_zeros);
            run = 0;
            if lead_zeros > 0 {
                let trail_zeros = word.leading_zeros() / 8;
                for &b in &chunk[lead_zeros as usize..8 - trail_zeros as usize] {
                    bw.write_bits(
                        u64::from(codes[usize::from(b)]),
                        u32::from(lens[usize::from(b)]),
                    );
                }
                run = trail_zeros;
                continue;
            }
        }
        let trail_zeros = word.leading_zeros() / 8;
        if trail_zeros > 0 {
            for &b in &chunk[..8 - trail_zeros as usize] {
                bw.write_bits(
                    u64::from(codes[usize::from(b)]),
                    u32::from(lens[usize::from(b)]),
                );
            }
            run = trail_zeros;
            continue;
        }
        let b0 = usize::from(chunk[0]);
        let b1 = usize::from(chunk[1]);
        let b2 = usize::from(chunk[2]);
        let b3 = usize::from(chunk[3]);
        let l0 = u32::from(lens[b0]);
        let l1 = u32::from(lens[b1]);
        let l2 = u32::from(lens[b2]);
        let l3 = u32::from(lens[b3]);
        let packed1 = u64::from(codes[b0])
            | (u64::from(codes[b1]) << l0)
            | (u64::from(codes[b2]) << (l0 + l1))
            | (u64::from(codes[b3]) << (l0 + l1 + l2));
        bw.write_bits(packed1, l0 + l1 + l2 + l3);

        let b4 = usize::from(chunk[4]);
        let b5 = usize::from(chunk[5]);
        let b6 = usize::from(chunk[6]);
        let b7 = usize::from(chunk[7]);
        let l4 = u32::from(lens[b4]);
        let l5 = u32::from(lens[b5]);
        let l6 = u32::from(lens[b6]);
        let l7 = u32::from(lens[b7]);
        let packed2 = u64::from(codes[b4])
            | (u64::from(codes[b5]) << l4)
            | (u64::from(codes[b6]) << (l4 + l5))
            | (u64::from(codes[b7]) << (l4 + l5 + l6));
        bw.write_bits(packed2, l4 + l5 + l6 + l7);
    }
    if run > 0 {
        emit_zero_run(&mut bw, run);
    }
    for &b in chunks.remainder() {
        bw.write_bits(
            u64::from(codes[usize::from(b)]),
            u32::from(lens[usize::from(b)]),
        );
    }

    bw.write_bits(u64::from(codes[256]), u32::from(lens[256]));
    if !is_last {
        bw.write_bits(0, 3);
        bw.flush_to_byte();
        bw.out.extend_from_slice(&[0x00, 0x00, 0xff, 0xff]);
    } else {
        bw.flush_to_byte();
    }
    bw.out
}

/// Lossless multi-threaded PNG encoder using parallel Up row filtering and
/// independent raw deflate strips joined into a single standard RFC 1950 zlib stream.
pub fn encode_parallel_png(
    raw: &[u8],
    w: u32,
    h: u32,
    color: png::ColorType,
    itxt_dgl: Option<&str>,
) -> std::result::Result<Vec<u8>, String> {
    let (bpp, color_type_byte) = match color {
        png::ColorType::Grayscale => (1usize, 0u8),
        png::ColorType::Rgb => (3usize, 2u8),
        png::ColorType::Rgba => (4usize, 6u8),
        _ => return encode_png_single_thread(raw, w, h, color, itxt_dgl),
    };
    let stride = (w as usize)
        .checked_mul(bpp)
        .ok_or_else(|| "PNG stride overflow".to_owned())?;
    let expected = stride
        .checked_mul(h as usize)
        .ok_or_else(|| "PNG buffer size overflow".to_owned())?;
    if raw.len() != expected || w == 0 || h == 0 {
        return Err("PNG input dimensions do not match pixel buffer".to_owned());
    }
    let threads = rayon::current_num_threads();
    if raw.len() < PARALLEL_PNG_MIN_BYTES || h < PARALLEL_PNG_MIN_ROWS || threads < 2 {
        return encode_png_single_thread(raw, w, h, color, itxt_dgl);
    }

    let strips = threads.clamp(2, 8).min((h as usize / 8).max(1));
    let base_rows = h as usize / strips;
    let extra_rows = h as usize % strips;
    let mut bands = Vec::with_capacity(strips);
    let mut y = 0usize;
    for index in 0..strips {
        let count = base_rows + usize::from(index < extra_rows);
        bands.push((y, y + count, index + 1 == strips));
        y += count;
    }

    let filtered_row_len = stride + 1;
    let compressed_strips: Vec<(Vec<u8>, u32, usize)> = bands
        .into_par_iter()
        .map(|(y_start, y_end, is_last)| {
            let row_count = y_end - y_start;
            let mut filtered = vec![0u8; row_count * filtered_row_len];
            for local_y in 0..row_count {
                let row_y = y_start + local_y;
                let dst =
                    &mut filtered[local_y * filtered_row_len..(local_y + 1) * filtered_row_len];
                let curr = &raw[row_y * stride..(row_y + 1) * stride];
                if row_y == 0 {
                    dst[0] = 0;
                    dst[1..].copy_from_slice(curr);
                } else {
                    let prev = &raw[(row_y - 1) * stride..row_y * stride];
                    dst[0] = 2;
                    for ((o, &c), &p) in dst[1..].iter_mut().zip(curr).zip(prev) {
                        *o = c.wrapping_sub(p);
                    }
                }
            }
            let adler = adler32_chunk(&filtered);
            let deflate = compress_raw_deflate_strip(&filtered, is_last);
            (deflate, adler, filtered.len())
        })
        .collect();

    let mut total_deflate = 0usize;
    let mut combined_adler = 1u32;
    for (idx, (deflate, adler, raw_len)) in compressed_strips.iter().enumerate() {
        total_deflate = total_deflate
            .checked_add(deflate.len())
            .ok_or_else(|| "PNG deflate stream overflow".to_owned())?;
        combined_adler = if idx == 0 {
            *adler
        } else {
            adler32_combine(combined_adler, *adler, *raw_len)
        };
    }

    let zlib_len = 2usize
        .checked_add(total_deflate)
        .and_then(|n| n.checked_add(4))
        .ok_or_else(|| "PNG zlib length overflow".to_owned())?;
    let itxt_bytes = itxt_dgl.filter(|r| !r.is_empty()).map(|recipe| {
        let mut payload = Vec::with_capacity(8 + recipe.len());
        payload.extend_from_slice(b"dgl\0\0\0\0\0");
        payload.extend_from_slice(recipe.as_bytes());
        payload
    });
    let total_png = 8
        + (12 + 13)
        + itxt_bytes.as_ref().map_or(0, |b| 12 + b.len())
        + (12 + zlib_len)
        + 12;
    let mut out = Vec::with_capacity(total_png);
    out.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&w.to_be_bytes());
    ihdr[4..8].copy_from_slice(&h.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = color_type_byte;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    write_png_chunk(&mut out, b"IHDR", &ihdr);

    if let Some(payload) = &itxt_bytes {
        write_png_chunk(&mut out, b"iTXt", payload);
    }

    let zlib_header = [0x78u8, 0x01u8];
    let adler_bytes = combined_adler.to_be_bytes();
    out.extend_from_slice(&(zlib_len as u32).to_be_bytes());
    out.extend_from_slice(b"IDAT");
    out.extend_from_slice(&zlib_header);
    let mut crc = flate2::Crc::new();
    crc.update(b"IDAT");
    crc.update(&zlib_header);
    for (deflate, _, _) in &compressed_strips {
        out.extend_from_slice(deflate);
        crc.update(deflate);
    }
    out.extend_from_slice(&adler_bytes);
    crc.update(&adler_bytes);
    out.extend_from_slice(&crc.sum().to_be_bytes());

    out.extend_from_slice(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82]);
    Ok(out)
}
