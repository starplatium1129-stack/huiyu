//! CPU primitives adapted from ComfyUI-MangaScreen, MIT, Copyright (c) 2026 ashukae.
//! Revision d0eb8dcc6c45274e3eee118ff0dabe05b56039b9. See tools/inference/MANGASCREEN_LICENSE.txt.

use super::manga_line_onnx;
use crate::{
    error::{ApiError, Result},
    onnx_runtime,
};
use image::{ImageFormat, Rgb, RgbImage, imageops};
use rayon::prelude::*;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

static MANIFEST: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../../tools/inference/manga-screen.json"
    ))
    .expect("bundled MangaScreen contract")
});

const FRAMES: [(&str, Option<f64>); 5] = [
    ("original", None),
    ("4:3 wide", Some(4.0 / 3.0)),
    ("16:9 wide", Some(16.0 / 9.0)),
    ("3:4 tall", Some(3.0 / 4.0)),
    ("1:1", Some(1.0)),
];

#[derive(Clone, Copy)]
struct Size {
    w: usize,
    h: usize,
}

impl Size {
    fn of(image: &RgbImage) -> Self {
        Self {
            w: image.width() as usize,
            h: image.height() as usize,
        }
    }

    fn len(self) -> usize {
        self.w * self.h
    }

    fn scale(self) -> f64 {
        self.w as f64 / 1024.0
    }

    // Keep row loops contiguous and dispatch expensive filters on Rayon's persistent pool.
    fn rows<T: Send + Clone>(self, initial: T, fill: impl Fn(usize, &mut [T]) + Sync) -> Vec<T> {
        let mut data = vec![initial; self.len()];
        if self.len() < 32_768 || self.h <= 1 {
            for (y, row) in data.chunks_exact_mut(self.w).enumerate() {
                fill(y, row);
            }
        } else {
            let band = self.h.div_ceil(rayon::current_num_threads().clamp(1, 16) * 2).max(1);
            data.par_chunks_mut(band * self.w)
                .enumerate()
                .for_each(|(index, rows)| {
                    let base = index * band;
                    for (y, row) in rows.chunks_exact_mut(self.w).enumerate() {
                        fill(base + y, row);
                    }
                });
        }
        data
    }
}

fn reflect101(index: isize, length: usize) -> usize {
    if length == 1 {
        return 0;
    }
    let edge = (length - 1) as isize;
    let offset = index.rem_euclid(edge * 2);
    offset.min(edge * 2 - offset) as usize
}

fn reflected(length: usize, radius: usize) -> Vec<usize> {
    (0..length + 2 * radius)
        .map(|i| reflect101(i as isize - radius as isize, length))
        .collect()
}

fn gaussian(src: &[f32], size: Size, sigma: f64) -> Vec<f32> {
    // OpenCV's automatic kernel width for f32 inputs is round(8*sigma+1)|1.
    let radius = (8.0 * sigma + 1.0).round_ties_even() as usize / 2;
    if radius == 0 {
        return src.to_vec();
    }
    let kernel: Vec<_> = (0..2 * radius + 1)
        .map(|i| {
            let distance = i as f64 - radius as f64;
            (-0.5 * (distance / sigma).powi(2)).exp()
        })
        .collect();
    let normal = kernel.iter().sum::<f64>();
    let kernel: Vec<_> = kernel.iter().map(|value| (value / normal) as f32).collect();
    let xs = reflected(size.w, radius);
    let ys = reflected(size.h, radius);
    let across = size.rows(0.0, |y, row| {
        let source = &src[y * size.w..(y + 1) * size.w];
        let center_w = kernel[radius];
        if size.w > 2 * radius {
            let inner = size.w - 2 * radius;
            for (pixel, &value) in row[radius..size.w - radius]
                .iter_mut()
                .zip(&source[radius..size.w - radius])
            {
                *pixel = value * center_w;
            }
            for offset in 1..=radius {
                let weight = kernel[radius + offset];
                let left = &source[radius - offset..radius - offset + inner];
                let right = &source[radius + offset..radius + offset + inner];
                for ((pixel, &a), &b) in row[radius..size.w - radius].iter_mut().zip(left).zip(right) {
                    *pixel += (a + b) * weight;
                }
            }
            for x in (0..radius).chain(size.w - radius..size.w) {
                let window = &xs[x..x + kernel.len()];
                let mut acc = source[window[radius]] * center_w;
                for offset in 1..=radius {
                    acc += (source[window[radius - offset]] + source[window[radius + offset]])
                        * kernel[radius + offset];
                }
                row[x] = acc;
            }
        } else {
            for (pixel, window) in row.iter_mut().zip(xs.windows(kernel.len())) {
                *pixel = source[window[radius]] * center_w;
                for offset in 1..=radius {
                    *pixel += (source[window[radius - offset]] + source[window[radius + offset]])
                        * kernel[radius + offset];
                }
            }
        }
    });
    size.rows(0.0, |y, row| {
        for (pixel, value) in row
            .iter_mut()
            .zip(&across[ys[y + radius] * size.w..][..size.w])
        {
            *pixel = value * kernel[radius];
        }
        for offset in 1..=radius {
            let top = &across[ys[y + radius - offset] * size.w..][..size.w];
            let bottom = &across[ys[y + radius + offset] * size.w..][..size.w];
            let weight = kernel[radius + offset];
            for ((pixel, a), b) in row.iter_mut().zip(top).zip(bottom) {
                *pixel += (a + b) * weight;
            }
        }
    })
}

fn box_blur(src: &[f32], size: Size, radius: usize) -> Vec<f32> {
    if radius == 0 {
        return src.to_vec();
    }
    let diameter = 2 * radius + 1;
    let xs = reflected(size.w, radius);
    let ys = reflected(size.h, radius);
    let across = size.rows(0.0_f64, |y, row| {
        let source = &src[y * size.w..(y + 1) * size.w];
        let mut sum: f64 = xs[..diameter].iter().map(|&x| f64::from(source[x])).sum();
        row[0] = sum;
        for x in 1..size.w {
            sum += f64::from(source[xs[x + diameter - 1]]) - f64::from(source[xs[x - 1]]);
            row[x] = sum;
        }
    });
    let mut total = vec![0.0; size.w];
    for &y in &ys[..diameter] {
        for (sum, value) in total.iter_mut().zip(&across[y * size.w..][..size.w]) {
            *sum += value;
        }
    }
    let area = (diameter * diameter) as f64;
    let mut output = Vec::with_capacity(size.len());
    output.extend(total.iter().map(|&value| (value / area) as f32));
    for y in 1..size.h {
        let outgoing = &across[ys[y - 1] * size.w..][..size.w];
        let incoming = &across[ys[y + diameter - 1] * size.w..][..size.w];
        for (x, sum) in total.iter_mut().enumerate() {
            *sum += incoming[x] - outgoing[x];
            output.push((*sum / area) as f32);
        }
    }
    output
}

fn odd_radius(scale: f64, diameter: f64) -> usize {
    (diameter * scale) as usize / 2
}

fn components(
    size: Size,
    diagonal: bool,
    selected: impl Fn(usize) -> bool,
    mut visit: impl FnMut(&[usize], usize, usize),
) {
    let mut seen = vec![false; size.len()];
    let mut region = Vec::new();
    let w = size.w;
    let h = size.h;
    for sy in 0..h {
        let row_base = sy * w;
        for sx in 0..w {
            let start = row_base + sx;
            if seen[start] || !selected(start) {
                continue;
            }
            seen[start] = true;
            region.clear();
            region.push(start);
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (sx, sx, sy, sy);
            let mut next = 0;
            while next < region.len() {
                let i = region[next];
                next += 1;
                let y = i / w;
                let x = i - y * w;
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }
                let y0 = y.saturating_sub(1);
                let y1 = (y + 1).min(h - 1);
                let x0 = x.saturating_sub(1);
                let x1 = (x + 1).min(w - 1);
                if diagonal {
                    for ny in y0..=y1 {
                        let nrow = ny * w;
                        for nx in x0..=x1 {
                            let neighbor = nrow + nx;
                            if !seen[neighbor] && selected(neighbor) {
                                seen[neighbor] = true;
                                region.push(neighbor);
                            }
                        }
                    }
                } else {
                    if x > 0 {
                        let n = i - 1;
                        if !seen[n] && selected(n) { seen[n] = true; region.push(n); }
                    }
                    if x + 1 < w {
                        let n = i + 1;
                        if !seen[n] && selected(n) { seen[n] = true; region.push(n); }
                    }
                    if y > 0 {
                        let n = i - w;
                        if !seen[n] && selected(n) { seen[n] = true; region.push(n); }
                    }
                    if y + 1 < h {
                        let n = i + w;
                        if !seen[n] && selected(n) { seen[n] = true; region.push(n); }
                    }
                }
            }
            visit(&region, max_x - min_x + 1, max_y - min_y + 1);
        }
    }
}

fn ink_layer(luma: &[f32], size: Size, k: f64, solid: &[bool]) -> Vec<bool> {
    let blurred = gaussian(luma, size, 0.7 * k);
    let local = box_blur(&blurred, size, odd_radius(k, 15.0));
    let mut ink = solid.to_vec();
    components(
        size,
        true,
        |i| blurred[i] < local[i] - 0.07 && blurred[i] < 0.65,
        |region, w, h| {
            let area = region.len() as f64;
            if (w.max(h) as f64 >= 10.0 * k
                && area >= 12.0 * k * k
                && area < 0.6 * (w * h) as f64 + 40.0 * k * k)
                || area >= 400.0 * k * k
            {
                for &i in region {
                    ink[i] = true;
                }
            }
        },
    );
    let mut result = vec![false; size.len()];
    components(
        size,
        true,
        |i| ink[i],
        |region, _, _| {
            if region.len() as f64 >= 6.0 * k * k {
                for &i in region {
                    result[i] = true;
                }
            }
        },
    );
    result
}

fn bilateral_exact(src: &[f32], size: Size, radius: usize, sigma_space: f64) -> Vec<f32> {
    const BINS: usize = 4096;
    const SIGMA_COLOR: f64 = 0.10;
    let (lo, hi) = src
        .iter()
        .fold((f32::INFINITY, f32::NEG_INFINITY), |(lo, hi), &pixel| {
            (lo.min(pixel), hi.max(pixel))
        });
    if hi - lo < f32::EPSILON {
        return src.to_vec();
    }
    let scale = BINS as f32 / (hi - lo);
    let weights: Vec<_> = (0..BINS + 2)
        .map(|i| (-0.5 * (i as f64 / f64::from(scale) / SIGMA_COLOR).powi(2)).exp() as f32)
        .collect();
    let xs = reflected(size.w, radius);
    let ys = reflected(size.h, radius);
    let stride = xs.len();
    let padded: Vec<_> = ys
        .iter()
        .flat_map(|&y| xs.iter().map(move |&x| src[y * size.w + x]))
        .collect();
    let mut neighbors = Vec::new();
    for y in 0..2 * radius + 1 {
        for x in 0..2 * radius + 1 {
            let dy = y as isize - radius as isize;
            let dx = x as isize - radius as isize;
            let r2 = dy * dy + dx * dx;
            if r2 != 0 && r2 as usize <= radius * radius {
                neighbors.push((
                    y * stride + x,
                    (-0.5 * r2 as f64 / sigma_space.powi(2)).exp() as f32,
                ));
            }
        }
    }
    size.rows(0.0, |y, row| {
        let band = &padded[y * stride..];
        let centers = &band[radius * stride + radius..][..size.w];
        for (x, (pixel, &center)) in row.iter_mut().zip(centers).enumerate() {
            let mut sum = 0.0;
            let mut total = 0.0;
            for &(offset, spatial) in &neighbors {
                let neighbor = band[offset + x];
                let alpha = (center - neighbor).abs() * scale;
                let bin = (alpha as usize).min(BINS);
                let fraction = alpha - bin as f32;
                let weight =
                    spatial * weights[bin + 1].mul_add(fraction, weights[bin] * (1.0 - fraction));
                sum = neighbor.mul_add(weight, sum);
                total += weight;
            }
            *pixel = (sum + center) / (total + 1.0);
        }
    })
}

fn bilateral(src: &[f32], size: Size, radius: usize, sigma_space: f64) -> Vec<f32> {
    if radius <= 2 || size.w < 32 || size.h < 32 {
        return bilateral_exact(src, size, radius, sigma_space);
    }
    const SIGMA_COLOR: f64 = 0.10;
    let (lo, hi) = src
        .iter()
        .fold((f32::INFINITY, f32::NEG_INFINITY), |(lo, hi), &pixel| {
            (lo.min(pixel), hi.max(pixel))
        });
    let span = hi - lo;
    if span < f32::EPSILON {
        return src.to_vec();
    }
    // 3D Bilateral Grid (Paris & Durand): O(1) in radius for large high-res canvases.
    let ss = (radius / 2).max(1);
    let gw = size.w.div_ceil(ss);
    let gh = size.h.div_ceil(ss);
    let gd = ((f64::from(span) / (SIGMA_COLOR * 0.5)).ceil() as usize + 1).clamp(4, 48);
    let inv_sr = (gd - 1) as f32 / span;
    let sigma_z = (SIGMA_COLOR as f32) * inv_sr;

    // Step 1: Splat each spatial cell independently across grid rows.
    let row_stride = gw * gd;
    let mut grid = vec![[0.0f32; 2]; gh * row_stride];
    grid.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(gy, row_cells)| {
            let y0 = gy * ss;
            let y1 = (y0 + ss).min(size.h);
            for y in y0..y1 {
                let srow = &src[y * size.w..(y + 1) * size.w];
                for (gx, chunk) in srow.chunks(ss).enumerate() {
                    let cell = &mut row_cells[gx * gd..(gx + 1) * gd];
                    for &v in chunk {
                        let zf = ((v - lo) * inv_sr).clamp(0.0, (gd - 1) as f32);
                        let z0 = (zf as usize).min(gd - 2);
                        let fz = zf - z0 as f32;
                        let w0 = 1.0 - fz;
                        cell[z0][0] += w0 * v;
                        cell[z0][1] += w0;
                        cell[z0 + 1][0] += fz * v;
                        cell[z0 + 1][1] += fz;
                    }
                }
            }
        });

    // Step 2a: 1D Gaussian blur along Z (range axis, clamped zero-padded outside [lo, hi]).
    let rz = (3.0 * sigma_z).ceil() as usize;
    let kz: Vec<f32> = (0..=rz)
        .map(|d| (-0.5 * (d as f64 / f64::from(sigma_z)).powi(2)).exp() as f32)
        .collect();
    let mut blurred_z = vec![[0.0f32; 2]; grid.len()];
    blurred_z
        .par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(gy, dst_row)| {
            let src_row = &grid[gy * row_stride..(gy + 1) * row_stride];
            for gx in 0..gw {
                let base = gx * gd;
                let s = &src_row[base..base + gd];
                let d = &mut dst_row[base..base + gd];
                for z in 0..gd {
                    let mut sv = s[z][0] * kz[0];
                    let mut sw = s[z][1] * kz[0];
                    let max_o = rz.min(z.max(gd - 1 - z));
                    for o in 1..=max_o {
                        let w = kz[o];
                        if z >= o {
                            sv += s[z - o][0] * w;
                            sw += s[z - o][1] * w;
                        }
                        if z + o < gd {
                            sv += s[z + o][0] * w;
                            sw += s[z + o][1] * w;
                        }
                    }
                    d[z] = [sv, sw];
                }
            }
        });

    // Step 2b: 1D truncated Gaussian blur along X and Y in grid coordinates.
    let rg = ((radius as f64) / (ss as f64)).round().max(1.0) as usize;
    let ks: Vec<f32> = (0..=rg)
        .map(|d| (-0.5 * ((d * ss) as f64 / sigma_space).powi(2)).exp() as f32)
        .collect();
    let gxs = reflected(gw, rg);
    let gys = reflected(gh, rg);

    // X blur into `grid` buffer (reuse allocation!)
    grid.par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(gy, dst_row)| {
            let src_row = &blurred_z[gy * row_stride..(gy + 1) * row_stride];
            for gx in 0..gw {
                let dst = &mut dst_row[gx * gd..(gx + 1) * gd];
                let center = &src_row[gx * gd..(gx + 1) * gd];
                let w0 = ks[0];
                for z in 0..gd {
                    dst[z][0] = center[z][0] * w0;
                    dst[z][1] = center[z][1] * w0;
                }
                for o in 1..=rg {
                    let w = ks[o];
                    let lx = gxs[gx + rg - o] * gd;
                    let rx = gxs[gx + rg + o] * gd;
                    let left = &src_row[lx..lx + gd];
                    let right = &src_row[rx..rx + gd];
                    for z in 0..gd {
                        dst[z][0] += (left[z][0] + right[z][0]) * w;
                        dst[z][1] += (left[z][1] + right[z][1]) * w;
                    }
                }
            }
        });

    // Y blur into `blurred_z` buffer (reuse allocation!)
    blurred_z
        .par_chunks_mut(row_stride)
        .enumerate()
        .for_each(|(gy, dst_row)| {
            let center_row = &grid[gy * row_stride..(gy + 1) * row_stride];
            let w0 = ks[0];
            for (d, c) in dst_row.iter_mut().zip(center_row) {
                d[0] = c[0] * w0;
                d[1] = c[1] * w0;
            }
            for o in 1..=rg {
                let w = ks[o];
                let ty = gys[gy + rg - o] * row_stride;
                let by = gys[gy + rg + o] * row_stride;
                let top = &grid[ty..ty + row_stride];
                let bot = &grid[by..by + row_stride];
                for ((d, t), b) in dst_row.iter_mut().zip(top).zip(bot) {
                    d[0] += (t[0] + b[0]) * w;
                    d[1] += (t[1] + b[1]) * w;
                }
            }
        });

    // Step 3: Trilinear slice back to full resolution.
    let inv_ss = 1.0 / ss as f32;
    let max_gx = (gw - 1) as f32;
    let max_gy = (gh - 1) as f32;
    let max_gz = (gd - 1) as f32;
    size.rows(0.0, |y, row| {
        let fy = ((y as f32 + 0.5) * inv_ss - 0.5).clamp(0.0, max_gy);
        let gy0 = (fy as usize).min(gh - 1);
        let gy1 = (gy0 + 1).min(gh - 1);
        let ty = fy - gy0 as f32;
        let wy0 = 1.0 - ty;
        let wy1 = ty;
        let r0 = &blurred_z[gy0 * row_stride..(gy0 + 1) * row_stride];
        let r1 = &blurred_z[gy1 * row_stride..(gy1 + 1) * row_stride];
        let srow = &src[y * size.w..(y + 1) * size.w];
        for (x, (pixel, &v)) in row.iter_mut().zip(srow).enumerate() {
            let fx = ((x as f32 + 0.5) * inv_ss - 0.5).clamp(0.0, max_gx);
            let gx0 = (fx as usize).min(gw - 1);
            let gx1 = (gx0 + 1).min(gw - 1);
            let tx = fx - gx0 as f32;
            let wx0 = 1.0 - tx;
            let wx1 = tx;

            let fz = ((v - lo) * inv_sr).clamp(0.0, max_gz);
            let gz0 = (fz as usize).min(gd - 1);
            let gz1 = (gz0 + 1).min(gd - 1);
            let tz = fz - gz0 as f32;
            let wz0 = 1.0 - tz;
            let wz1 = tz;

            let w00 = wy0 * wx0;
            let w01 = wy0 * wx1;
            let w10 = wy1 * wx0;
            let w11 = wy1 * wx1;

            let c00_0 = r0[gx0 * gd + gz0];
            let c00_1 = r0[gx0 * gd + gz1];
            let c01_0 = r0[gx1 * gd + gz0];
            let c01_1 = r0[gx1 * gd + gz1];
            let c10_0 = r1[gx0 * gd + gz0];
            let c10_1 = r1[gx0 * gd + gz1];
            let c11_0 = r1[gx1 * gd + gz0];
            let c11_1 = r1[gx1 * gd + gz1];

            let sv = w00 * (c00_0[0] * wz0 + c00_1[0] * wz1)
                + w01 * (c01_0[0] * wz0 + c01_1[0] * wz1)
                + w10 * (c10_0[0] * wz0 + c10_1[0] * wz1)
                + w11 * (c11_0[0] * wz0 + c11_1[0] * wz1);
            let sw = w00 * (c00_0[1] * wz0 + c00_1[1] * wz1)
                + w01 * (c01_0[1] * wz0 + c01_1[1] * wz1)
                + w10 * (c10_0[1] * wz0 + c10_1[1] * wz1)
                + w11 * (c11_0[1] * wz0 + c11_1[1] * wz1);
            *pixel = if sw > 1e-6 { sv / sw } else { v };
        }
    })
}

fn value_map(
    luma: &[f32],
    ink: &[bool],
    size: Size,
    k: f64,
    cancel: &CancellationToken,
) -> Result<Vec<f32>> {
    let mask: Vec<_> = ink
        .iter()
        .map(|&value| f32::from(u8::from(!value)))
        .collect();
    let light: Vec<_> = luma.iter().zip(&mask).map(|(l, m)| l * m).collect();
    let normal = gaussian(&mask, size, 2.5 * k);
    let mut value = gaussian(&light, size, 2.5 * k);
    for (value, normal) in value.iter_mut().zip(normal) {
        *value /= normal.max(1e-3);
    }
    let radius = odd_radius(k, 9.0).max(1);
    for _ in 0..2 {
        onnx_runtime::stopped(cancel)?;
        value = bilateral(&value, size, radius, 9.0 * k);
    }
    Ok(value)
}

fn median(src: &[u8], size: Size, radius: usize) -> Vec<u8> {
    if radius == 0 {
        return src.to_vec();
    }
    let width = 2 * radius + 1;
    let middle = width * width / 2;
    let category = |value: u8| usize::from(value.min(4));
    let mut out = vec![0u8; size.len()];
    let threads = if size.len() < 32_768 || size.h <= 1 {
        1
    } else {
        rayon::current_num_threads().clamp(1, 16)
    };
    let band = size.h.div_ceil(threads).max(1);
    out.par_chunks_mut(band * size.w)
        .enumerate()
        .for_each(|(band_idx, dst_band)| {
            let y_start = band_idx * band;
            let rows_in_band = dst_band.len() / size.w;
            let mut columns = vec![[0u32; 5]; size.w];
            for dy in 0..width {
                let ry = (y_start + dy).saturating_sub(radius).min(size.h - 1) * size.w;
                for (column, &pixel) in columns.iter_mut().zip(&src[ry..ry + size.w]) {
                    column[category(pixel)] += 1;
                }
            }
            for (local_y, dst_row) in dst_band.chunks_exact_mut(size.w).enumerate() {
                let y = y_start + local_y;
                let mut histogram = [0u32; 5];
                for x in 0..width {
                    let col = columns[x.saturating_sub(radius).min(size.w - 1)];
                    for i in 0..5 {
                        histogram[i] += col[i];
                    }
                }
                for (x, pixel) in dst_row.iter_mut().enumerate() {
                    let mut mass = 0usize;
                    let mut bin = 4usize;
                    for (i, &count) in histogram.iter().enumerate() {
                        mass += count as usize;
                        if mass > middle {
                            bin = i;
                            break;
                        }
                    }
                    *pixel = if bin == 4 { 255 } else { bin as u8 };
                    let remove = columns[x.saturating_sub(radius)];
                    let add = columns[(x + radius + 1).min(size.w - 1)];
                    for i in 0..5 {
                        histogram[i] = histogram[i] + add[i] - remove[i];
                    }
                }
                if local_y + 1 < rows_in_band {
                    let remove = y.saturating_sub(radius) * size.w;
                    let add = (y + radius + 1).min(size.h - 1) * size.w;
                    for (x, column) in columns.iter_mut().enumerate() {
                        column[category(src[remove + x])] -= 1;
                        column[category(src[add + x])] += 1;
                    }
                }
            }
        });
    out
}

fn tone_plan(
    value: &[f32],
    size: Size,
    k: f64,
    white: f64,
    split: f64,
    black: f64,
    min_region: f64,
) -> Vec<u8> {
    let raw: Vec<_> = value
        .iter()
        .map(|&v| {
            [white, split, black]
                .into_iter()
                .filter(|&threshold| f64::from(v) <= threshold)
                .count() as u8
        })
        .collect();
    let mut level = median(&raw, size, odd_radius(k, 11.0));
    for tone in [1, 2, 3, 0] {
        let mut hole = vec![false; size.len()];
        let mut any = false;
        components(
            size,
            false,
            |i| level[i] == tone,
            |region, _, _| {
                if (region.len() as f64) < min_region * k * k {
                    any = true;
                    for &i in region {
                        hole[i] = true;
                    }
                }
            },
        );
        if any {
            let marked: Vec<_> = level
                .iter()
                .zip(&hole)
                .map(|(&value, &hole)| if hole { 255 } else { value })
                .collect();
            let fill = median(&marked, size, odd_radius(k, 21.0));
            for (i, &hole) in hole.iter().enumerate() {
                if hole && fill[i] != 255 {
                    level[i] = fill[i];
                }
            }
        }
    }
    level
}

fn region_spread(level: &[u8], value: &[f32], size: Size) -> Vec<f32> {
    let mut spread = vec![0.0; size.len()];
    let mut seen = vec![false; size.len()];
    let mut region = Vec::new();
    let w = size.w;
    let h = size.h;
    for sy in 0..h {
        let row_base = sy * w;
        for sx in 0..w {
            let start = row_base + sx;
            if seen[start] {
                continue;
            }
            let tone = level[start];
            if tone >= 4 {
                continue;
            }
            seen[start] = true;
            region.clear();
            region.push(start);
            let mut sum = 0.0f64;
            let mut squares = 0.0f64;
            let mut next = 0;
            while next < region.len() {
                let i = region[next];
                next += 1;
                let v = f64::from(value[i]);
                sum += v;
                squares += v * v;
                let y = i / w;
                let x = i - y * w;
                if x > 0 {
                    let n = i - 1;
                    if !seen[n] && level[n] == tone { seen[n] = true; region.push(n); }
                }
                if x + 1 < w {
                    let n = i + 1;
                    if !seen[n] && level[n] == tone { seen[n] = true; region.push(n); }
                }
                if y > 0 {
                    let n = i - w;
                    if !seen[n] && level[n] == tone { seen[n] = true; region.push(n); }
                }
                if y + 1 < h {
                    let n = i + w;
                    if !seen[n] && level[n] == tone { seen[n] = true; region.push(n); }
                }
            }
            let n = region.len() as f64;
            let std = (squares / n - (sum / n).powi(2)).max(0.0).sqrt() as f32;
            for &i in &region {
                spread[i] = std;
            }
        }
    }
    spread
}

fn linear_axis(length: usize) -> Vec<(usize, usize, f32)> {
    (0..length * 3)
        .map(|i| {
            let pos = ((i as f64 + 0.5) / 3.0 - 0.5).clamp(0.0, (length - 1) as f64) as f32;
            let left = pos.floor() as usize;
            (left, (left + 1).min(length - 1), pos - left as f32)
        })
        .collect()
}

fn print_screen(cover: &[f32], size: Size, pitch: f64) -> Vec<bool> {
    let alpha = std::f64::consts::TAU / (pitch * 3.0) * std::f64::consts::FRAC_1_SQRT_2;
    let cos_x: Vec<_> = (0..size.w * 3)
        .map(|x| (x as f64 * alpha).cos() as f32)
        .collect();
    let neg_half_cos_y: Vec<_> = (0..size.h * 3)
        .map(|y| (-0.5 * (y as f64 * alpha).cos()) as f32)
        .collect();
    let xs = linear_axis(size.w);
    let ys = linear_axis(size.h);
    let sample = |x: usize, y: usize| {
        let mut hits = 0;
        for sub_y in y * 3..(y + 1) * 3 {
            let (top, bottom, fy) = ys[sub_y];
            let top = &cover[top * size.w..][..size.w];
            let bottom = &cover[bottom * size.w..][..size.w];
            for sub_x in x * 3..(x + 1) * 3 {
                let (left, right, fx) = xs[sub_x];
                let a = top[left] * (1.0 - fx) + top[right] * fx;
                let b = bottom[left] * (1.0 - fx) + bottom[right] * fx;
                let spot = 0.5 + neg_half_cos_y[sub_y] * cos_x[sub_x];
                hits += u8::from(spot < a * (1.0 - fy) + b * fy);
            }
        }
        hits >= 5
    };
    #[cfg(windows)]
    if super::postprocess::eligible(size.w, size.h) {
        let mut params = vec![size.w as u32, size.h as u32];
        for (&(index, _, weight), cosine) in xs
            .iter()
            .chain(&ys)
            .zip(cos_x.iter().chain(&neg_half_cos_y))
        {
            params.extend([index as u32, weight.to_bits(), cosine.to_bits()]);
        }
        if let Some(result) = super::postprocess::screen(cover, &params) {
            return result
                .into_iter()
                .enumerate()
                .map(|(i, hit)| match hit {
                    0 => false,
                    1 => true,
                    _ => sample(i % size.w, i / size.w),
                })
                .collect();
        }
    }
    size.rows(false, |y, row| {
        for (x, pixel) in row.iter_mut().enumerate() {
            *pixel = sample(x, y);
        }
    })
}

fn erode(src: &[bool], size: Size, width: usize) -> Vec<bool> {
    let left = width / 2;
    let right = (width - 1) / 2;
    let across = size.rows(false, |y, row| {
        let src = &src[y * size.w..][..size.w];
        for (x, value) in row.iter_mut().enumerate() {
            *value = src[x.saturating_sub(left)..=(x + right).min(size.w - 1)]
                .iter()
                .all(|&v| v);
        }
    });
    size.rows(false, |y, row| {
        for (x, value) in row.iter_mut().enumerate() {
            *value = (y.saturating_sub(left)..=(y + right).min(size.h - 1))
                .all(|y| across[y * size.w + x]);
        }
    })
}

fn white_cut(candidates: &[bool], size: Size, k: f64) -> Vec<bool> {
    let mut kept = vec![false; size.len()];
    components(
        size,
        true,
        |i| candidates[i],
        |region, w, h| {
            if w.max(h) as f64 >= 40.0 * k {
                for &i in region {
                    kept[i] = true;
                }
            }
        },
    );
    erode(&kept, size, if k < 1.6 { 2 } else { 3 })
}

fn number(options: &Value, key: &str) -> f64 {
    options[key]
        .as_f64()
        .expect("normalized MangaScreen options")
}

fn levels(rgb: &RgbImage, options: &Value) -> Vec<f32> {
    let black = number(options, "black");
    let range = (number(options, "white") - black).max(1e-3) as f32;
    let inverse_gamma = (1.0 / number(options, "gamma")) as f32;
    rgb.pixels()
        .map(|pixel| {
            let [r, g, b] = pixel.0.map(|v| f32::from(v) / 255.0);
            ((0.299 * r + 0.587 * g + 0.114 * b - black as f32) / range)
                .clamp(0.0, 1.0)
                .powf(inverse_gamma)
        })
        .collect()
}

fn finish(
    rgb: &RgbImage,
    options: &Value,
    pen: Option<&[f32]>,
    cancel: &CancellationToken,
) -> Result<Vec<bool>> {
    let size = Size::of(rgb);
    let k = size.scale();
    let white = number(options, "white_point");
    let black = number(options, "black_point");
    let gradation = number(options, "gradation") as f32;
    let white_lines = number(options, "white_lines");
    let pen_threshold = number(options, "pen_threshold") as f32;
    let luma: Vec<_> = rgb
        .pixels()
        .map(|pixel| {
            let [r, g, b] = pixel.0.map(u32::from);
            // cvtColor's 8-bit BT.601 conversion rounds before normalization.
            ((9798 * r + 19235 * g + 3735 * b + (1 << 14)) >> 15) as f32 / 255.0
        })
        .collect();
    onnx_runtime::stopped(cancel)?;
    let solid: Vec<_> = gaussian(&luma, size, 1.5 * k)
        .into_iter()
        .map(|v| v < 0.22)
        .collect();
    let ink = ink_layer(&luma, size, k, &solid);
    let strokes: Vec<_> = (0..size.len())
        .map(|i| ink[i] && !solid[i] || pen.is_some_and(|pen| pen[i] > pen_threshold))
        .collect();
    onnx_runtime::stopped(cancel)?;
    let value = value_map(&luma, &ink, size, k, cancel)?;
    onnx_runtime::stopped(cancel)?;
    let level = tone_plan(&value, size, k, white, (white + black) / 2.0, black, 600.0);
    let areas = [
        0.0,
        number(options, "light_tone") as f32,
        number(options, "dark_tone") as f32,
        1.0,
    ];
    let mut cover: Vec<_> = level.iter().map(|&v| areas[v as usize]).collect();
    if gradation > 0.0 {
        let smooth = gaussian(&value, size, 3.0 * k);
        let blend: Vec<_> = region_spread(&level, &smooth, size)
            .into_iter()
            .map(|v| ((v - 0.03) / 0.05).clamp(0.0, 1.0) * gradation)
            .collect();
        let blend = gaussian(&blend, size, 4.0 * k);
        let range = (white - black) as f32;
        for (i, cover) in cover.iter_mut().enumerate() {
            *cover = *cover * (1.0 - blend[i])
                + ((white as f32 - smooth[i]) / range).clamp(0.0, 1.0) * blend[i];
        }
    }
    onnx_runtime::stopped(cancel)?;
    let mut page = print_screen(
        &cover,
        size,
        size.w as f64 / number(options, "screen_lines"),
    );
    for (i, black) in page.iter_mut().enumerate() {
        *black |= ink[i] || strokes[i];
    }
    onnx_runtime::stopped(cancel)?;
    if white_lines > 0.0 {
        let beta: Vec<_> = level.iter().map(|&v| v == 3).collect();
        let beta = erode(&beta, size, 2 * odd_radius(k, 3.0) + 1);
        let candidates = pen.map_or(strokes, |pen| {
            pen.iter()
                .map(|&v| v > (1.0 - white_lines) as f32)
                .collect()
        });
        let cut = white_cut(&candidates, size, k);
        for (i, black) in page.iter_mut().enumerate() {
            *black = (*black || beta[i]) && !(beta[i] && cut[i]);
        }
    }
    for pixel in &mut page {
        *pixel = !*pixel;
    }
    Ok(page)
}

fn panel_size(size: Size, ratio: Option<f64>) -> Size {
    let Some(ratio) = ratio else {
        return size;
    };
    if size.w as f64 / size.h as f64 <= ratio {
        Size {
            w: size.w,
            h: ((size.w as f64 / ratio).round_ties_even() as usize).min(size.h),
        }
    } else {
        Size {
            w: ((size.h as f64 * ratio).round_ties_even() as usize).min(size.w),
            h: size.h,
        }
    }
}

fn cut_panel(
    ink: &[bool],
    size: Size,
    crop: Size,
    crop_x: f64,
    crop_y: f64,
    border: usize,
    margin: usize,
) -> (Vec<bool>, Size) {
    let left = ((size.w - crop.w) as f64 * crop_x).round_ties_even() as usize;
    let top = ((size.h - crop.h) as f64 * crop_y).round_ties_even() as usize;
    let output = Size {
        w: crop.w + 2 * margin,
        h: crop.h + 2 * margin,
    };
    let mut framed = vec![false; output.len()];
    for y in 0..crop.h {
        let row = &mut framed[(y + margin) * output.w + margin..][..crop.w];
        if y < border || y >= crop.h.saturating_sub(border) {
            row.fill(true);
        } else {
            row.copy_from_slice(&ink[(y + top) * size.w + left..][..crop.w]);
            row[..border.min(crop.w)].fill(true);
            row[crop.w.saturating_sub(border)..].fill(true);
        }
    }
    (framed, output)
}

// PCG64 initial states for NumPy default_rng(1) and default_rng(2). These are
// the two fixed texture seeds in MangaScreen. The normal sampler uses the
// equal-area, 256-band Ziggurat geometry with the same bit allocation.
struct TextureRng {
    state: u128,
    increment: u128,
}

const NORMAL_TAIL: f64 = 3.654_152_885_361_009;
const NORMAL_AREA: f64 = 0.004_928_673_233_974_655;
const MAGNITUDES: f64 = (1_u64 << 52) as f64;
static NORMAL_BANDS: LazyLock<[(f64, u64, f64); 256]> = LazyLock::new(|| {
    let density = |x: f64| (-0.5 * x * x).exp();
    let mut bands = [(0.0, 0, 0.0); 256];
    let mut edge = NORMAL_TAIL;
    bands[0] = (
        NORMAL_AREA / density(edge) / MAGNITUDES,
        (edge * density(edge) / NORMAL_AREA * MAGNITUDES) as u64,
        1.0,
    );
    for i in (1..256).rev() {
        let inner = if i == 1 {
            0.0
        } else {
            (-2.0 * (density(edge) + NORMAL_AREA / edge).ln()).sqrt()
        };
        bands[i] = (
            edge / MAGNITUDES,
            (inner / edge * MAGNITUDES) as u64,
            density(edge),
        );
        edge = inner;
    }
    bands
});

impl TextureRng {
    fn next(&mut self) -> u64 {
        self.state = self
            .state
            .wrapping_mul(47026247687942121848144207491837523525)
            .wrapping_add(self.increment);
        ((self.state >> 64) as u64 ^ self.state as u64).rotate_right((self.state >> 122) as u32)
    }

    fn uniform(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1_u64 << 53) as f64
    }

    fn normal(&mut self) -> f32 {
        loop {
            let bits = self.next();
            let index = (bits & 255) as usize;
            let magnitude = (bits >> 9) & ((1 << 52) - 1);
            let (width, cutoff, density) = NORMAL_BANDS[index];
            let x = magnitude as f64 * width;
            let sign = if bits & 256 == 0 { 1.0 } else { -1.0 };
            if magnitude < cutoff {
                return (sign * x) as f32;
            }
            if index == 0 {
                loop {
                    let x = -(-self.uniform()).ln_1p() / NORMAL_TAIL;
                    let y = -(-self.uniform()).ln_1p();
                    if 2.0 * y > x * x {
                        let sign = if magnitude & 256 == 0 { 1.0 } else { -1.0 };
                        return (sign * (x + NORMAL_TAIL)) as f32;
                    }
                }
            }
            if density + (NORMAL_BANDS[index - 1].2 - density) * self.uniform()
                < (-0.5 * x * x).exp()
            {
                return (sign * x) as f32;
            }
        }
    }
}

fn cubic_axis(source: usize, target: usize) -> Vec<[(usize, f32); 4]> {
    const A: f32 = -0.75;
    (0..target)
        .map(|i| {
            let position = ((i as f64 + 0.5) * source as f64 / target as f64 - 0.5) as f32;
            let base = position.floor();
            let t = position - base;
            let first = ((A * (t + 1.0) - 5.0 * A) * (t + 1.0) + 8.0 * A) * (t + 1.0) - 4.0 * A;
            let second = ((A + 2.0) * t - (A + 3.0)) * t * t + 1.0;
            let third = ((A + 2.0) * (1.0 - t) - (A + 3.0)) * (1.0 - t).powi(2) + 1.0;
            let weights = [first, second, third, 1.0 - first - second - third];
            std::array::from_fn(|j| {
                (
                    ((base as isize + j as isize - 1).clamp(0, source as isize - 1)) as usize,
                    weights[j],
                )
            })
        })
        .collect()
}

fn noise(size: Size, scales: &[(usize, f32)], mut rng: TextureRng) -> Vec<f32> {
    let mut result = vec![0.0; size.len()];
    for &(scale, amplitude) in scales {
        let source = Size {
            w: (size.w / scale).max(2),
            h: (size.h / scale).max(2),
        };
        let values: Vec<_> = (0..source.len()).map(|_| rng.normal()).collect();
        if source.w == size.w && source.h == size.h {
            for (pixel, value) in result.iter_mut().zip(values) {
                *pixel += amplitude * value;
            }
            continue;
        }
        let xs = cubic_axis(source.w, size.w);
        let ys = cubic_axis(source.h, size.h);
        let across = Size {
            w: size.w,
            h: source.h,
        }
        .rows(0.0, |y, row| {
            let source_row = &values[y * source.w..][..source.w];
            for (pixel, taps) in row.iter_mut().zip(&xs) {
                *pixel = taps.iter().map(|&(x, weight)| source_row[x] * weight).sum();
            }
        });
        for (row, taps) in result.chunks_exact_mut(size.w).zip(&ys) {
            for (x, pixel) in row.iter_mut().enumerate() {
                *pixel += amplitude
                    * taps
                        .iter()
                        .map(|&(y, weight)| across[y * size.w + x] * weight)
                        .sum::<f32>();
            }
        }
    }
    result
}

fn print_look(
    ink: &[bool],
    size: Size,
    paper: &str,
    strength: f32,
    k: f64,
    truncate: bool,
) -> RgbImage {
    let (base, fibre) = match paper {
        "off-white" => ([251.0, 250.0, 247.0], 1.5),
        "cream" => ([246.0, 243.0, 236.0], 3.0),
        _ => ([255.0; 3], 0.0),
    };
    let mut alpha: Vec<_> = ink.iter().map(|&v| f32::from(u8::from(v))).collect();
    if strength != 0.0 {
        alpha = gaussian(&alpha, size, 0.6 * k * f64::from(strength));
        let density = noise(
            size,
            &[((64.0 * k) as usize, 1.0), ((16.0 * k) as usize, 0.5)],
            TextureRng {
                state: 207833532711051698738587646355624148094,
                increment: 194290289479364712180083596243593368443,
            },
        );
        for (alpha, density) in alpha.iter_mut().zip(density) {
            *alpha = ((*alpha - 0.35) / 0.4).clamp(0.0, 1.0)
                * (1.0 - 0.05 * strength * (0.5 + 0.5 * density.tanh()));
        }
    }
    let texture = (fibre != 0.0).then(|| {
        noise(
            size,
            &[(3, 1.0), (1, 0.6)],
            TextureRng {
                state: 139756322654377766727085075210351969228,
                increment: 121863417007658695389390353187995180015,
            },
        )
    });
    RgbImage::from_fn(size.w as u32, size.h as u32, |x, y| {
        let i = y as usize * size.w + x as usize;
        let paper_noise = texture.as_ref().map_or(0.0, |texture| fibre * texture[i]);
        let alpha = alpha[i];
        let ink = [26.0, 25.0, 28.0];
        Rgb(std::array::from_fn(|c| {
            let value = ((base[c] + paper_noise) * (1.0 - alpha) + ink[c] * strength * alpha)
                .clamp(0.0, 255.0);
            let scaled = value / 255.0 * 255.0;
            if truncate {
                scaled as u8
            } else {
                scaled.round_ties_even() as u8
            }
        }))
    })
}

const INPUT_BYTES: u64 = 16 * 1024 * 1024;

fn has_multiple_frames(bytes: &[u8], format: ImageFormat) -> bool {
    let (mut tail, little_endian) = match format {
        ImageFormat::Png => (&bytes[8..], false),
        ImageFormat::WebP => (&bytes[12..], true),
        _ => return false,
    };
    let mut webp_frames = 0;
    while let Some(header) = tail.get(..8) {
        let length = if little_endian {
            u32::from_le_bytes(header[4..8].try_into().unwrap())
        } else {
            u32::from_be_bytes(header[..4].try_into().unwrap())
        } as usize;
        let tag = if little_endian {
            &header[..4]
        } else {
            &header[4..]
        };
        if tag == b"acTL"
            && length == 8
            && let Some(count) = tail.get(8..12)
        {
            if u32::from_be_bytes(count.try_into().unwrap()) > 1 {
                return true;
            }
        }
        if tag == b"ANMF" {
            webp_frames += 1;
            if webp_frames > 1 {
                return true;
            }
        }
        let padding = if little_endian { length % 2 } else { 4 };
        let Some(rest) = length
            .checked_add(8 + padding)
            .and_then(|end| tail.get(end..))
        else {
            break;
        };
        tail = rest;
    }
    false
}

fn read_image(file: File, background: u8, rewrite_size: Option<(u32, u32)>) -> Result<RgbImage> {
    let invalid = || {
        ApiError::new(
            400,
            "MANGA_INPUT_SIZE",
            "Expected a single-frame PNG/JPEG/WebP within the MangaScreen input limits",
        )
    };
    let mut bytes = Vec::new();
    file.take(INPUT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > INPUT_BYTES {
        return Err(invalid());
    }
    let format = image::guess_format(&bytes).map_err(|_| invalid())?;
    if format == ImageFormat::WebP && bytes.len() < 12 || has_multiple_frames(&bytes, format) {
        return Err(invalid());
    }
    let (side, pixels) = if rewrite_size.is_some() {
        (
            &MANIFEST["rewrite"]["maxSourceSide"],
            &MANIFEST["rewrite"]["maxSourcePixels"],
        )
    } else {
        (&MANIFEST["maxInputSide"], &MANIFEST["maxInputPixels"])
    };
    let (image, _) = onnx_runtime::decode_image(
        &bytes,
        side.as_u64().unwrap() as u32,
        pixels.as_u64().unwrap(),
        false,
    )
    .map_err(|_| invalid())?;
    if u64::from(image.width().min(image.height())) < MANIFEST["minInputSide"].as_u64().unwrap() {
        return Err(invalid());
    }
    if let Some((width, height)) = rewrite_size {
        let rgb = image.into_rgb8();
        return Ok(if rgb.dimensions() == (width, height) {
            rgb
        } else {
            imageops::resize(&rgb, width, height, imageops::FilterType::Lanczos3)
        });
    }
    if background == 255 {
        return Ok(onnx_runtime::rgb_on_white(&image));
    }
    let rgba = image.into_rgba8();
    Ok(RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, a] = rgba.get_pixel(x, y).0.map(u16::from);
        Rgb([r, g, b].map(|channel| ((channel * a + 127) / 255) as u8))
    }))
}

pub(super) fn rewrite_input(file: File, rewrite: &Value) -> Result<RgbImage> {
    read_image(
        file,
        255,
        Some((
            rewrite["width"].as_u64().unwrap() as u32,
            rewrite["height"].as_u64().unwrap() as u32,
        )),
    )
}

fn area_axis(source: usize, target: usize, true_area: bool) -> Vec<Vec<(usize, f32)>> {
    let scale = source as f64 / target as f64;
    (0..target)
        .map(|i| {
            let left = i as f64 * scale;
            let start = left.floor() as usize;
            if !true_area {
                let blend = ((i + 1) as f64 - (start + 1) as f64 / scale)
                    .max(0.0)
                    .fract() as f32;
                return vec![(start, 1.0 - blend), ((start + 1).min(source - 1), blend)];
            }
            let right = ((i + 1) as f64 * scale).min(source as f64);
            (start..right.ceil() as usize)
                .map(|sample| {
                    let overlap = right.min((sample + 1) as f64) - left.max(sample as f64);
                    (sample, (overlap / (right - left)) as f32)
                })
                .collect()
        })
        .collect()
}

fn external_pen(file: File, target: Size, black_lines: bool, exact: bool) -> Result<Vec<f32>> {
    let rgb = read_image(file, if black_lines { 255 } else { 0 }, None)?;
    let size = Size::of(&rgb);
    let same_size = size.w == target.w && size.h == target.h;
    if exact && !same_size {
        return Err(ApiError::new(
            400,
            "MANGA_LINE_SIZE",
            "The line image and input must have the same dimensions with exact fit",
        ));
    }
    let pen: Vec<_> = rgb
        .pixels()
        .map(|pixel| {
            let value = pixel.0.map(f32::from).iter().sum::<f32>() / 3.0 / 255.0;
            if black_lines { 1.0 - value } else { value }
        })
        .collect();
    if same_size {
        return Ok(pen);
    }
    let true_area = size.w >= target.w && size.h >= target.h;
    let xs = area_axis(size.w, target.w, true_area);
    let ys = area_axis(size.h, target.h, true_area);
    let across = Size {
        w: target.w,
        h: size.h,
    }
    .rows(0.0, |y, row| {
        let source = &pen[y * size.w..][..size.w];
        for (pixel, taps) in row.iter_mut().zip(&xs) {
            *pixel = taps.iter().map(|&(x, weight)| source[x] * weight).sum();
        }
    });
    Ok(target.rows(0.0, |y, row| {
        for &(y, weight) in &ys[y] {
            for (pixel, value) in row.iter_mut().zip(&across[y * target.w..][..target.w]) {
                *pixel += value * weight;
            }
        }
    }))
}

fn save_png(path: &Path, size: Size, bytes: &[u8], color: image::ExtendedColorType) -> Result<()> {
    use image::{
        ImageEncoder,
        codecs::png::{CompressionType, FilterType, PngEncoder},
    };
    use std::io::Write;
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let mut writer = std::io::BufWriter::new(file);
    PngEncoder::new_with_quality(&mut writer, CompressionType::Fast, FilterType::Adaptive)
        .write_image(bytes, size.w as u32, size.h as u32, color)
        .map_err(|error| ApiError::new(500, "MANGA_OUTPUT_INVALID", error.to_string()))?;
    writer.flush()?;
    Ok(())
}

pub(super) fn request_path(request: &Value, key: &str) -> Result<PathBuf> {
    request[key]
        .as_str()
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(super::protocol_error)
}

pub(super) enum RewriteImage {
    File(PathBuf),
    #[cfg(windows)]
    Pixels(RgbImage),
}

pub(super) fn run_manga_job(
    request: &Value,
    open_input: impl Fn(&Path) -> Result<File>,
    rewritten: Option<(RewriteImage, Value)>,
    cache: &Arc<manga_line_onnx::Cache>,
    models_root: &Path,
    cancel: &CancellationToken,
) -> Result<Value> {
    let started = Instant::now();
    onnx_runtime::stopped(cancel)?;
    let data = &request["input"];
    let upstream = rewritten.is_some();
    let mut observation = json!({
        "processor":"manga-screen", "sourceRevision": MANIFEST["revision"], "device":"cpu",
        "runner":"rust", "validation":"处理完成", "generationVerified":true, "performanceVerified":false,
    });
    let mut rgb = if let Some((image, metadata)) = rewritten {
        observation["rewrite"] = metadata;
        observation["device"] = observation["rewrite"]["device"].clone();
        let rgb = match image {
            RewriteImage::File(path) => super::sd_cpp::open_still_image(&path)?.into_rgb8(),
            #[cfg(windows)]
            RewriteImage::Pixels(rgb) => rgb,
        };
        let rewrite = &data["rewrite"];
        if u64::from(rgb.width()) != rewrite["width"].as_u64().unwrap()
            || u64::from(rgb.height()) != rewrite["height"].as_u64().unwrap()
        {
            return Err(super::protocol_error());
        }
        rgb
    } else {
        read_image(open_input(&request_path(request, "inputImagePath")?)?, 255, None)?
    };
    let finish_started = Instant::now();
    let size = Size::of(&rgb);
    let k = size.scale();
    let panel = &data["panel"];
    let framing = if panel.is_object() {
        let frame = panel["frame"].as_str().unwrap();
        let ratio = FRAMES.iter().find(|(name, _)| *name == frame).unwrap().1;
        let crop = panel_size(size, ratio);
        let margin = (number(panel, "margin") * k).round_ties_even() as usize;
        let out = Size {
            w: crop.w + 2 * margin,
            h: crop.h + 2 * margin,
        };
        if out.w.max(out.h) as u64 > MANIFEST["maxOutputSide"].as_u64().unwrap()
            || out.len() as u64 > MANIFEST["maxOutputPixels"].as_u64().unwrap()
        {
            return Err(ApiError::new(
                400,
                "MANGA_OUTPUT_SIZE",
                "Panel and margin exceed the MangaScreen output budget",
            ));
        }
        Some((crop, margin))
    } else {
        None
    };
    let mut pen = if request["penLinesPath"].is_string() {
        Some(external_pen(
            open_input(&request_path(request, "penLinesPath")?)?,
            size,
            data["penLinesPolarity"] == "black-on-white",
            data["penLinesFit"] == "exact",
        )?)
    } else {
        None
    };
    let mut grey = None;
    if data["levels"].is_object() {
        let adjusted = levels(&rgb, &data["levels"]);
        if data["finish"].is_object() {
            rgb = RgbImage::from_fn(rgb.width(), rgb.height(), |x, y| {
                Rgb([(adjusted[y as usize * size.w + x as usize] * 255.0) as u8; 3])
            });
        } else {
            grey = Some(adjusted);
        }
    }
    if data["autoLines"] == true {
        let (map, lineart) = manga_line_onnx::extract_pen_map(cache, models_root, &rgb, cancel)?;
        observation["lineart"] = lineart;
        if !upstream {
            observation["device"] = observation["lineart"]["device"].clone();
        }
        pen = Some(map);
    }
    onnx_runtime::stopped(cancel)?;
    if let Some(pen) = &pen {
        if pen.iter().any(|value| !value.is_finite()) {
            return Err(ApiError::new(
                502,
                "MANGA_LINE_OUTPUT_INVALID",
                "Line map contains non-finite pixels",
            ));
        }
        let preview: Vec<_> = pen
            .iter()
            .map(|v| ((1.0 - v.clamp(0.0, 1.0)) * 255.0).round_ties_even() as u8)
            .collect();
        save_png(
            &request_path(request, "lineartOutputPath")?,
            size,
            &preview,
            image::ExtendedColorType::L8,
        )?;
    }
    if data["operation"] != "lineart" {
        let output = request_path(request, "outputPath")?;
        let page = data["finish"]
            .is_object()
            .then(|| finish(&rgb, &data["finish"], pen.as_deref(), cancel))
            .transpose()?;
        let image = if let Some((crop, margin)) = framing {
            let ink: Vec<_> = match page {
                Some(page) => page.into_iter().map(|white| !white).collect(),
                None => rgb
                    .pixels()
                    .map(|p| p.0.map(u16::from).iter().sum::<u16>() <= 382)
                    .collect(),
            };
            let border = (number(panel, "border") * k).round_ties_even() as usize;
            let (framed, output_size) = cut_panel(
                &ink,
                size,
                crop,
                number(panel, "crop_x"),
                number(panel, "crop_y"),
                border,
                margin,
            );
            onnx_runtime::stopped(cancel)?;
            print_look(
                &framed,
                output_size,
                panel["paper"].as_str().unwrap(),
                number(panel, "ink") as f32,
                k,
                upstream,
            )
        } else {
            RgbImage::from_fn(rgb.width(), rgb.height(), |x, y| {
                let i = y as usize * size.w + x as usize;
                let value = if let Some(page) = &page {
                    if page[i] { 255 } else { 0 }
                } else {
                    (grey.as_ref().unwrap()[i] * 255.0).round_ties_even() as u8
                };
                Rgb([value; 3])
            })
        };
        onnx_runtime::stopped(cancel)?;
        save_png(
            &output,
            Size::of(&image),
            image.as_raw(),
            image::ExtendedColorType::Rgb8,
        )?;
    }
    onnx_runtime::stopped(cancel)?;
    let rewrite_seconds = observation["rewrite"]["elapsedSeconds"].as_f64();
    observation["timings"] = json!({"postprocessWallSeconds":finish_started.elapsed().as_secs_f64(),
        "workerWallSeconds":started.elapsed().as_secs_f64() + rewrite_seconds.unwrap_or(0.0)});
    if let Some(seconds) = rewrite_seconds {
        observation["timings"]["rewriteWallSeconds"] = json!(seconds);
    }
    Ok(observation)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(group: &str) -> Value {
        Value::Object(
            MANIFEST["parameters"][group]
                .as_object()
                .unwrap()
                .iter()
                .map(|(name, rule)| (name.clone(), rule["default"].clone()))
                .collect(),
        )
    }

    #[test]
    fn levels_clips_and_applies_bt601_and_gamma() {
        let pixels =
            RgbImage::from_raw(4, 1, vec![0, 0, 0, 255, 255, 255, 0, 255, 0, 255, 0, 0]).unwrap();
        assert_eq!(
            levels(&pixels, &json!({"black":0.0,"white":1.0,"gamma":1.0})),
            [0.0, 1.0, 0.587, 0.299]
        );
        let result = levels(&pixels, &options("levels"));
        assert_eq!(result[..2], [0.0, 1.0]);
        assert!(result[2] > result[3] && result.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn screening_uses_strict_spot_comparison_and_five_of_nine_samples() {
        let size = Size { w: 1, h: 1 };
        assert_eq!(print_screen(&[0.0], size, 2.0), [false]);
        assert_eq!(print_screen(&[0.30], size, 2.0), [false]);
        assert_eq!(print_screen(&[0.46], size, 2.0), [true]);
        assert_eq!(print_screen(&[1.0], size, 2.0), [true]);
    }

    #[test]
    fn ink_keeps_long_strokes_and_drops_isolated_specks() {
        let size = Size { w: 120, h: 80 };
        let mut luma = vec![0.85; size.len()];
        for y in 14..65 {
            luma[y * size.w + y + 23..][..3].fill(0.15);
        }
        let mut solid = vec![false; size.len()];
        solid[5 * size.w + 14] = true;
        let ink = ink_layer(&luma, size, 1.0, &solid);
        assert!(ink[36 * size.w + 60]);
        assert!(!ink[36 * size.w + 40]);
        assert!(!ink[5 * size.w + 14]);
    }

    #[test]
    fn tone_plan_applies_inclusive_edges_and_fills_small_regions() {
        let size = Size { w: 4, h: 1 };
        assert_eq!(
            tone_plan(&[1.0, 0.75, 0.5, 0.25], size, 0.1, 0.75, 0.5, 0.25, 0.0),
            [0, 1, 2, 3]
        );
        let size = Size { w: 32, h: 32 };
        let mut value = vec![0.7; size.len()];
        for y in 13..18 {
            value[y * size.w + 13..][..5].fill(0.4);
        }
        assert_eq!(
            tone_plan(&value, size, 0.4, 0.8, 0.55, 0.3, 0.0)[15 * size.w + 15],
            2
        );
        assert!(
            tone_plan(&value, size, 0.4, 0.8, 0.55, 0.3, 600.0)
                .iter()
                .all(|&v| v == 1)
        );
    }

    #[test]
    fn finish_overlays_pen_and_checks_cancellation() {
        let image = RgbImage::from_pixel(128, 128, Rgb([255; 3]));
        let mut pen = vec![0.0; 128 * 128];
        pen[64] = 1.0;
        let cancel = CancellationToken::new();
        let page = finish(&image, &options("finish"), Some(&pen), &cancel).unwrap();
        assert_eq!(page.iter().filter(|&&white| !white).count(), 1);
        assert!(!page[64]);
        cancel.cancel();
        assert_eq!(
            finish(&image, &options("finish"), None, &cancel)
                .unwrap_err()
                .status
                .as_u16(),
            499
        );
    }

    #[test]
    fn panel_crops_at_requested_anchor_and_keeps_margins_clear() {
        let size = Size { w: 6, h: 4 };
        let mut ink = vec![false; size.len()];
        ink[1 * size.w + 3] = true;
        let crop = panel_size(size, Some(1.0));
        let (shifted, out) = cut_panel(&ink, size, crop, 1.0, 0.0, 0, 1);
        assert_eq!((out.w, out.h), (6, 6));
        assert!(shifted[2 * out.w + 2]);
        assert_eq!(shifted.iter().filter(|&&v| v).count(), 1);
        let (bordered, _) = cut_panel(&vec![false; size.len()], size, crop, 0.0, 0.0, 1, 1);
        assert_eq!(bordered.iter().filter(|&&v| v).count(), 12);
        assert!(bordered[..out.w].iter().all(|&v| !v));
    }

    #[test]
    fn print_look_preserves_paper_and_matches_seeded_texture() {
        let size = Size { w: 128, h: 128 };
        let mut ink = vec![false; size.len()];
        ink[64] = true;
        let plain = print_look(&ink, size, "white", 0.0, size.scale(), false);
        assert_eq!(plain.get_pixel(0, 0).0, [255; 3]);
        assert_eq!(plain.get_pixel(64, 0).0, [0; 3]);
        let cream = print_look(&ink, size, "cream", 0.5, size.scale(), false);
        assert_eq!(
            cream,
            print_look(&ink, size, "cream", 0.5, size.scale(), false)
        );
        assert!(cream.get_pixel(0, 0)[0] > cream.get_pixel(0, 0)[2]);
        assert!(cream.get_pixel(64, 0)[0] < 40);
        let mut rng = TextureRng {
            state: 207833532711051698738587646355624148094,
            increment: 194290289479364712180083596243593368443,
        };
        assert_eq!(
            std::array::from_fn::<_, 5, _>(|_| rng.normal()),
            [0.34558418, 0.82161814, 0.33043706, -1.3031572, 0.9053559]
        );
    }

    #[test]
    fn external_pen_respects_alpha_polarity_and_fit() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("pen.png");
        image::RgbaImage::from_fn(128, 128, |x, y| {
            if y == 0 {
                image::Rgba([0, 0, 0, 0])
            } else if x < 64 {
                image::Rgba([0, 0, 0, 255])
            } else {
                image::Rgba([255; 4])
            }
        })
        .save(&path)
        .unwrap();
        let size = Size { w: 128, h: 128 };
        let black = external_pen(File::open(&path).unwrap(), size, true, true).unwrap();
        let white = external_pen(File::open(&path).unwrap(), size, false, true).unwrap();
        assert_eq!((black[0], white[0]), (0.0, 0.0));
        assert_eq!((black[128], white[128]), (1.0, 0.0));
        assert_eq!((black[255], white[255]), (0.0, 1.0));
        let wide = Size { w: 256, h: 128 };
        assert_eq!(
            external_pen(File::open(&path).unwrap(), wide, true, true).unwrap_err().code,
            "MANGA_LINE_SIZE"
        );
        let stretched = external_pen(File::open(&path).unwrap(), wide, true, false).unwrap();
        assert_eq!(stretched.len(), wide.len());
        assert_eq!((stretched[256 + 127], stretched[256 + 128]), (1.0, 0.0));

        let source = temp.path().join("source.png");
        RgbImage::from_pixel(256, 128, Rgb([255; 3]))
            .save(&source)
            .unwrap();
        let output = temp.path().join("result.png");
        let lines = temp.path().join("result-lineart.png");
        let request = json!({"input":{"operation":"finish", "finish":options("finish"),
            "penLinesPolarity":"black-on-white","penLinesFit":"stretch"},
            "inputImagePath":source,"penLinesPath":path,"outputPath":output,"lineartOutputPath":lines});
        let cancel = CancellationToken::new();
        run_manga_job(&request, open_fixture, None, &Arc::default(), temp.path(), &cancel).unwrap();
        let lineart = image::open(lines).unwrap().into_luma8();
        let page = image::open(output).unwrap().into_luma8();
        assert_eq!(lineart, page);
        assert_eq!(lineart.dimensions(), (256, 128));
    }

    fn open_fixture(path: &Path) -> Result<File> {
        Ok(File::open(path)?)
    }

    #[tokio::test]
    async fn rust_jobs_publish_five_cpu_operations_from_a_held_snapshot() {
        use super::super::{InputFile, RunFiles};
        let temp = Arc::new(tempfile::tempdir().unwrap());
        let mut source = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(RgbImage::from_fn(192, 160, |x, y| {
            if (22..77).contains(&x) && (26..75).contains(&y) {
                Rgb([8; 3])
            } else if (10..26).contains(&x) && (89..110).contains(&y) {
                Rgb([255; 3])
            } else {
                Rgb([(5 * x + y) as u8, (7 * y + x) as u8, (3 * x + 9 * y) as u8])
            }
        }))
        .write_to(&mut source, ImageFormat::Png)
        .unwrap();
        let cache = Arc::default();
        let cancel = CancellationToken::new();
        let snapshot = InputFile::capture(temp.path().to_owned(), Arc::new(source.into_inner()), &cancel).await.unwrap();
        let source = snapshot.path().to_owned();
        let files = RunFiles { _output: temp.clone(), _inputs: vec![snapshot] };
        for (operation, dims) in [
            ("lite", (214, 182)),
            ("levels", (192, 160)),
            ("finish", (192, 160)),
            ("panel", (214, 182)),
            ("comic", (214, 182)),
        ] {
            let mut data = json!({"operation":operation,"autoLines":false});
            for group in MANIFEST["operations"][operation].as_array().unwrap() {
                let group = group.as_str().unwrap();
                data[group] = options(group);
            }
            let output = temp.path().join(format!("{operation}.png"));
            let request = json!({"input":data,"inputImagePath":source,"outputPath":output});
            let observed = run_manga_job(&request, |path| files.open_input(path), None, &cache, temp.path(), &cancel).unwrap();
            assert_eq!(observed["runner"], "rust");
            assert_eq!(observed["device"], "cpu");
            let decoded = image::open(&output).unwrap().into_rgb8();
            assert_eq!(decoded.dimensions(), dims);
            assert!(decoded.pixels().any(|&p| p != Rgb([255; 3])));
            if operation == "finish" {
                assert!(
                    decoded
                        .pixels()
                        .all(|&p| p == Rgb([255; 3]) || p == Rgb([0; 3]))
                );
            }
        }
    }

    #[tokio::test]
    #[ignore = "requires the pinned ONNX Runtime and MangaLine graph under AICS_M5_MANGA_MODELS"]
    async fn real_onnx_pen_map_publishes_lineart_and_feeds_finish() {
        tokio::task::spawn_blocking(check_real_onnx).await.unwrap();
    }

    fn check_real_onnx() {
        let models = PathBuf::from(std::env::var_os("AICS_M5_MANGA_MODELS").unwrap());
        assert!(manga_line_onnx::available(&models));
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source.png");
        RgbImage::from_fn(128, 128, |x, y| {
            Rgb([if x.abs_diff(y) < 4 { 0 } else { 255 }; 3])
        })
        .save(&source)
        .unwrap();
        let cache = Arc::default();
        let cancel = CancellationToken::new();
        let line_only = temp.path().join("lineart.png");
        let request = json!({"input":{"operation":"lineart","autoLines":true},
            "inputImagePath":source,"outputPath":line_only,"lineartOutputPath":line_only});
        let metadata = run_manga_job(&request, open_fixture, None, &cache, &models, &cancel).unwrap();
        assert_eq!(metadata["lineart"]["model"], "manga-line-extraction");
        let reference = image::open(line_only).unwrap().into_luma8();
        assert_eq!(reference.dimensions(), (128, 128));
        let (min, max) = reference.iter().fold((255, 0), |(min, max), &pixel| {
            (min.min(pixel), max.max(pixel))
        });
        assert!(min < max);

        let page = temp.path().join("result.png");
        let lines = temp.path().join("result-lineart.png");
        let request = json!({"input":{"operation":"finish","autoLines":true,"finish":options("finish")},
            "inputImagePath":source,"outputPath":page,"lineartOutputPath":lines});
        run_manga_job(&request, open_fixture, None, &cache, &models, &cancel).unwrap();
        assert_eq!(image::open(lines).unwrap().into_luma8(), reference);
        assert_eq!(
            image::open(page).unwrap().into_luma8().dimensions(),
            (128, 128)
        );
    }

    fn synth_manga_image(w: u32, h: u32) -> RgbImage {
        RgbImage::from_fn(w, h, |x, y| {
            let fx = x as f32 / w as f32;
            let fy = y as f32 / h as f32;
            let dx = fx - 0.5;
            let dy = fy - 0.5;
            let dist = (dx * dx + dy * dy).sqrt();
            // Dark solid circle + sharp diagonal ink strokes + smooth gradient background
            let v = if dist < 0.18 && dy < 0.02 {
                20u8
            } else if ((x as i32 * 3 - y as i32 * 2).abs() % 97) < 3
                || ((x as i32 + y as i32 * 4).abs() % 131) < 2
            {
                25u8
            } else {
                let grad = 0.25 + 0.65 * (0.5 * fx + 0.5 * fy) + 0.08 * (fx * 18.0).sin() * (fy * 12.0).cos();
                (grad.clamp(0.0, 1.0) * 255.0) as u8
            };
            Rgb([v, v, v])
        })
    }

    #[test]
    fn bilateral_grid_matches_exact_reference_above_40db_psnr() {
        let img = synth_manga_image(128, 128);
        let size = Size::of(&img);
        let luma: Vec<_> = img
            .pixels()
            .map(|pixel| f32::from(pixel.0[0]) / 255.0)
            .collect();
        let exact = bilateral_exact(&luma, size, 4, 9.0);
        let approx = bilateral(&luma, size, 4, 9.0);
        let mse = exact
            .iter()
            .zip(&approx)
            .map(|(&a, &b)| f64::from(a - b).powi(2))
            .sum::<f64>()
            / exact.len() as f64;
        let psnr = if mse > 0.0 { -10.0 * mse.log10() } else { f64::INFINITY };
        assert!(psnr > 40.0, "expected bilateral grid PSNR > 40dB, got {psnr:.2}dB");
    }
}
