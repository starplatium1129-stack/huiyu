//! CPU primitives adapted from ComfyUI-MangaScreen, MIT, Copyright (c) 2026 ashukae.
//! Revision d0eb8dcc6c45274e3eee118ff0dabe05b56039b9. See tools/inference/MANGASCREEN_LICENSE.txt.

use super::manga_line_onnx;
use crate::{
    error::{ApiError, Result},
    onnx_runtime,
};
use image::{ImageFormat, Rgb, RgbImage};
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

#[derive(Clone, Copy)]
struct RleRun {
    y: u32,
    x0: u32,
    x1: u32,
}

fn dsu_find(parent: &mut [u32], mut x: u32) -> u32 {
    while parent[x as usize] != x {
        let p = parent[x as usize];
        parent[x as usize] = parent[p as usize];
        x = p;
    }
    x
}

/// 2-pass scanline run-length Union-Find CCL. Processes contiguous runs sequentially
/// and only materializes/visits components accepted by `keep(area, bbox_w, bbox_h)`.
fn components_runs(
    size: Size,
    diagonal: bool,
    selected: impl Fn(usize) -> bool,
    keep: impl Fn(usize, usize, usize) -> bool,
    mut on_run: impl FnMut(usize, usize, usize),
) {
    let w = size.w;
    let h = size.h;
    if w == 0 || h == 0 {
        return;
    }
    let mut runs: Vec<RleRun> = Vec::with_capacity(h * 4);
    let mut parent: Vec<u32> = Vec::with_capacity(h * 4);
    let mut prev_start = 0usize;
    let mut prev_end = 0usize;

    for y in 0..h {
        let row_base = y * w;
        let cur_start = runs.len();
        let mut x = 0usize;
        while x < w {
            if !selected(row_base + x) {
                x += 1;
                continue;
            }
            let x0 = x;
            x += 1;
            while x < w && selected(row_base + x) {
                x += 1;
            }
            let id = runs.len() as u32;
            runs.push(RleRun {
                y: y as u32,
                x0: x0 as u32,
                x1: x as u32,
            });
            parent.push(id);
        }
        let cur_end = runs.len();
        if prev_start < prev_end && cur_start < cur_end {
            let mut pi = prev_start;
            let mut ci = cur_start;
            while pi < prev_end && ci < cur_end {
                let pr = runs[pi];
                let cr = runs[ci];
                let overlap = if diagonal {
                    pr.x0 <= cr.x1 && cr.x0 <= pr.x1
                } else {
                    pr.x0 < cr.x1 && cr.x0 < pr.x1
                };
                if overlap {
                    let ra = dsu_find(&mut parent, pi as u32);
                    let rb = dsu_find(&mut parent, ci as u32);
                    if ra != rb {
                        if ra < rb {
                            parent[rb as usize] = ra;
                        } else {
                            parent[ra as usize] = rb;
                        }
                    }
                }
                if pr.x1 <= cr.x1 {
                    pi += 1;
                } else {
                    ci += 1;
                }
            }
        }
        prev_start = cur_start;
        prev_end = cur_end;
    }

    if runs.is_empty() {
        return;
    }
    let n = runs.len();
    let mut area = vec![0usize; n];
    let mut min_x = vec![u32::MAX; n];
    let mut max_x = vec![0u32; n];
    let mut min_y = vec![u32::MAX; n];
    let mut max_y = vec![0u32; n];

    for i in 0..n {
        let root = dsu_find(&mut parent, i as u32) as usize;
        parent[i] = root as u32;
        let r = runs[i];
        area[root] += (r.x1 - r.x0) as usize;
        if r.x0 < min_x[root] {
            min_x[root] = r.x0;
        }
        let rx_last = r.x1 - 1;
        if rx_last > max_x[root] {
            max_x[root] = rx_last;
        }
        if r.y < min_y[root] {
            min_y[root] = r.y;
        }
        if r.y > max_y[root] {
            max_y[root] = r.y;
        }
    }

    let mut accepted = vec![false; n];
    for i in 0..n {
        if area[i] > 0
            && keep(
                area[i],
                (max_x[i] - min_x[i] + 1) as usize,
                (max_y[i] - min_y[i] + 1) as usize,
            )
        {
            accepted[i] = true;
        }
    }

    for (i, r) in runs.iter().enumerate() {
        if accepted[parent[i] as usize] {
            on_run(r.y as usize, r.x0 as usize, r.x1 as usize);
        }
    }
}

fn ink_layer(luma: &[f32], size: Size, k: f64, solid: &[bool]) -> Vec<bool> {
    let blurred = gaussian(luma, size, 0.7 * k);
    let local = box_blur(&blurred, size, odd_radius(k, 15.0));
    let mut ink = solid.to_vec();
    components_runs(
        size,
        true,
        |i| blurred[i] < local[i] - 0.07 && blurred[i] < 0.65,
        |area, w, h| {
            let area = area as f64;
            (w.max(h) as f64 >= 10.0 * k
                && area >= 12.0 * k * k
                && area < 0.6 * (w * h) as f64 + 40.0 * k * k)
                || area >= 400.0 * k * k
        },
        |y, x0, x1| {
            let row = y * size.w;
            ink[row + x0..row + x1].fill(true);
        },
    );
    let mut result = vec![false; size.len()];
    components_runs(
        size,
        true,
        |i| ink[i],
        |area, _, _| area as f64 >= 6.0 * k * k,
        |y, x0, x1| {
            let row = y * size.w;
            result[row + x0..row + x1].fill(true);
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

struct BilateralScratch {
    grid: Vec<[f32; 2]>,
}

impl BilateralScratch {
    fn new() -> Self {
        Self { grid: Vec::new() }
    }
}

fn bilateral_y_blur_row(
    grid: &[[f32; 2]],
    gy: usize,
    row_stride: usize,
    rg: usize,
    ks: &[f32],
    gys: &[usize],
    dst_row: &mut [[f32; 2]],
) {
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
}

fn bilateral(src: &[f32], size: Size, radius: usize, sigma_space: f64) -> Vec<f32> {
    let mut scratch = BilateralScratch::new();
    bilateral_with_scratch(src, size, radius, sigma_space, &mut scratch)
}

/// Fused L2-resident 3D Bilateral Grid (bit-exact with Paris & Durand 5-pass grid):
/// - Pass 1 (per `gy` band): Splat each cell into an L1 buffer -> Z-blur into an L2 row buffer
///   -> X-blur directly into `scratch.grid[gy]` (eliminates 58.7 MiB `blurred_z` + 2 DRAM passes).
/// - Pass 2 (per `y` band): Parity-indexed 2-row L2 sliding Y-blur + precomputed X-LUT trilinear slice.
fn bilateral_with_scratch(
    src: &[f32],
    size: Size,
    radius: usize,
    sigma_space: f64,
    scratch: &mut BilateralScratch,
) -> Vec<f32> {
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
    let ss = (radius / 2).max(1);
    let gw = size.w.div_ceil(ss);
    let gh = size.h.div_ceil(ss);
    let gd = ((f64::from(span) / (SIGMA_COLOR * 0.5)).ceil() as usize + 1).clamp(4, 48);
    let inv_sr = (gd - 1) as f32 / span;
    let sigma_z = (SIGMA_COLOR as f32) * inv_sr;

    let row_stride = gw * gd;
    let total_cells = gh * row_stride;
    if scratch.grid.len() < total_cells {
        scratch.grid.resize(total_cells, [0.0f32; 2]);
    } else if scratch.grid.len() > total_cells {
        scratch.grid.truncate(total_cells);
    }

    let rz = (3.0 * sigma_z).ceil() as usize;
    let kz: Vec<f32> = (0..=rz)
        .map(|d| (-0.5 * (d as f64 / f64::from(sigma_z)).powi(2)).exp() as f32)
        .collect();
    let rg = ((radius as f64) / (ss as f64)).round().max(1.0) as usize;
    let ks: Vec<f32> = (0..=rg)
        .map(|d| (-0.5 * ((d * ss) as f64 / sigma_space).powi(2)).exp() as f32)
        .collect();
    let gxs = reflected(gw, rg);
    let gys = reflected(gh, rg);

    // Pass 1: Fused Splat (L1 cell) -> Z-blur (L2 row) -> X-blur (write grid[gy] once).
    let gband = gh
        .div_ceil(rayon::current_num_threads().clamp(1, 16) * 2)
        .max(1);
    scratch.grid[..total_cells]
        .par_chunks_mut(gband * row_stride)
        .enumerate()
        .for_each(|(band_idx, band_rows)| {
            let base_gy = band_idx * gband;
            let num_gy = band_rows.len() / row_stride;
            let mut cell_splat = vec![[0.0f32; 2]; gd];
            let mut row_z = vec![[0.0f32; 2]; row_stride];
            let kz0 = kz[0];
            let ks0 = ks[0];
            let max_zf = (gd - 1) as f32;
            let max_z0 = gd - 2;
            for lgy in 0..num_gy {
                let gy = base_gy + lgy;
                let y0 = gy * ss;
                let y1 = (y0 + ss).min(size.h);
                for gx in 0..gw {
                    cell_splat.fill([0.0f32; 2]);
                    let x0 = gx * ss;
                    let x1 = (x0 + ss).min(size.w);
                    for y in y0..y1 {
                        let srow = &src[y * size.w + x0..y * size.w + x1];
                        for &v in srow {
                            let zf = ((v - lo) * inv_sr).clamp(0.0, max_zf);
                            let z0 = (zf as usize).min(max_z0);
                            let fz = zf - z0 as f32;
                            let w0 = 1.0 - fz;
                            cell_splat[z0][0] += w0 * v;
                            cell_splat[z0][1] += w0;
                            cell_splat[z0 + 1][0] += fz * v;
                            cell_splat[z0 + 1][1] += fz;
                        }
                    }
                    let d = &mut row_z[gx * gd..(gx + 1) * gd];
                    for z in 0..gd {
                        let mut sv = cell_splat[z][0] * kz0;
                        let mut sw = cell_splat[z][1] * kz0;
                        let max_o = rz.min(z.max(gd - 1 - z));
                        for o in 1..=max_o {
                            let w = kz[o];
                            if z >= o {
                                sv += cell_splat[z - o][0] * w;
                                sw += cell_splat[z - o][1] * w;
                            }
                            if z + o < gd {
                                sv += cell_splat[z + o][0] * w;
                                sw += cell_splat[z + o][1] * w;
                            }
                        }
                        d[z] = [sv, sw];
                    }
                }
                let dst_row = &mut band_rows[lgy * row_stride..(lgy + 1) * row_stride];
                for gx in 0..gw {
                    let dst = &mut dst_row[gx * gd..(gx + 1) * gd];
                    let center = &row_z[gx * gd..(gx + 1) * gd];
                    for z in 0..gd {
                        dst[z][0] = center[z][0] * ks0;
                        dst[z][1] = center[z][1] * ks0;
                    }
                    for o in 1..=rg {
                        let w = ks[o];
                        let lx = gxs[gx + rg - o] * gd;
                        let rx = gxs[gx + rg + o] * gd;
                        let left = &row_z[lx..lx + gd];
                        let right = &row_z[rx..rx + gd];
                        for z in 0..gd {
                            dst[z][0] += (left[z][0] + right[z][0]) * w;
                            dst[z][1] += (left[z][1] + right[z][1]) * w;
                        }
                    }
                }
            }
        });

    // Pass 2: Parity-indexed 2-row L2 sliding Y-blur + Trilinear slice with precomputed X-LUT.
    let inv_ss = 1.0 / ss as f32;
    let max_gx = (gw - 1) as f32;
    let max_gy = (gh - 1) as f32;
    let max_gz = (gd - 1) as f32;
    let x_lut: Vec<(usize, usize, f32, f32)> = (0..size.w)
        .map(|x| {
            let fx = ((x as f32 + 0.5) * inv_ss - 0.5).clamp(0.0, max_gx);
            let gx0 = (fx as usize).min(gw - 1);
            let gx1 = (gx0 + 1).min(gw - 1);
            let tx = fx - gx0 as f32;
            (gx0 * gd, gx1 * gd, 1.0 - tx, tx)
        })
        .collect();

    let grid_ro = &scratch.grid[..total_cells];
    let mut out = vec![0.0f32; size.len()];
    let band = size
        .h
        .div_ceil(rayon::current_num_threads().clamp(1, 16) * 2)
        .max(1);
    out.par_chunks_mut(band * size.w)
        .enumerate()
        .for_each(|(chunk_idx, dst_band)| {
            let base_y = chunk_idx * band;
            let mut row_even = vec![[0.0f32; 2]; row_stride];
            let mut row_odd = vec![[0.0f32; 2]; row_stride];
            let mut even_gy = gh;
            let mut odd_gy = gh;
            for (ly, row) in dst_band.chunks_exact_mut(size.w).enumerate() {
                let y = base_y + ly;
                let fy = ((y as f32 + 0.5) * inv_ss - 0.5).clamp(0.0, max_gy);
                let gy0 = (fy as usize).min(gh - 1);
                let gy1 = (gy0 + 1).min(gh - 1);
                let ty = fy - gy0 as f32;
                let wy0 = 1.0 - ty;
                let wy1 = ty;

                if (gy0 & 1) == 0 {
                    if even_gy != gy0 {
                        bilateral_y_blur_row(grid_ro, gy0, row_stride, rg, &ks, &gys, &mut row_even);
                        even_gy = gy0;
                    }
                } else if odd_gy != gy0 {
                    bilateral_y_blur_row(grid_ro, gy0, row_stride, rg, &ks, &gys, &mut row_odd);
                    odd_gy = gy0;
                }
                if (gy1 & 1) == 0 {
                    if even_gy != gy1 {
                        bilateral_y_blur_row(grid_ro, gy1, row_stride, rg, &ks, &gys, &mut row_even);
                        even_gy = gy1;
                    }
                } else if odd_gy != gy1 {
                    bilateral_y_blur_row(grid_ro, gy1, row_stride, rg, &ks, &gys, &mut row_odd);
                    odd_gy = gy1;
                }

                let r0: &[[f32; 2]] = if (gy0 & 1) == 0 { &row_even } else { &row_odd };
                let r1: &[[f32; 2]] = if (gy1 & 1) == 0 { &row_even } else { &row_odd };
                let srow = &src[y * size.w..(y + 1) * size.w];
                for ((pixel, &v), &(gx0_off, gx1_off, wx0, wx1)) in
                    row.iter_mut().zip(srow).zip(&x_lut)
                {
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

                    let c00_0 = r0[gx0_off + gz0];
                    let c00_1 = r0[gx0_off + gz1];
                    let c01_0 = r0[gx1_off + gz0];
                    let c01_1 = r0[gx1_off + gz1];
                    let c10_0 = r1[gx0_off + gz0];
                    let c10_1 = r1[gx0_off + gz1];
                    let c11_0 = r1[gx1_off + gz0];
                    let c11_1 = r1[gx1_off + gz1];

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
            }
        });
    out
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
    let (normal, mut value) = rayon::join(
        || gaussian(&mask, size, 2.5 * k),
        || gaussian(&light, size, 2.5 * k),
    );
    for (value, normal) in value.iter_mut().zip(normal) {
        *value /= normal.max(1e-3);
    }
    let radius = odd_radius(k, 9.0).max(1);
    let mut scratch = BilateralScratch::new();
    for _ in 0..2 {
        onnx_runtime::stopped(cancel)?;
        value = bilateral_with_scratch(&value, size, radius, 9.0 * k, &mut scratch);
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

/// Bit-exact sliding-window median computed only over 64x64 tiles that contain holes.
fn median_fill_holes(
    marked: &[u8],
    hole: &[bool],
    dirty_tiles: &[(usize, usize)],
    tile_size: usize,
    size: Size,
    radius: usize,
    level: &mut [u8],
) {
    if radius == 0 || dirty_tiles.is_empty() {
        return;
    }
    let width = 2 * radius + 1;
    let middle = width * width / 2;
    let category = |value: u8| usize::from(value.min(4));
    let patches: Vec<Vec<(usize, u8)>> = dirty_tiles
        .par_iter()
        .map(|&(tx, ty)| {
            let x0 = tx * tile_size;
            let x1 = (x0 + tile_size).min(size.w);
            let y0 = ty * tile_size;
            let y1 = (y0 + tile_size).min(size.h);
            let col_left = x0.saturating_sub(radius);
            let col_right = (x1 - 1 + radius).min(size.w - 1);
            let col_len = col_right - col_left + 1;
            let mut columns = vec![[0u32; 5]; col_len];
            for dy in 0..width {
                let ry = (y0 + dy).saturating_sub(radius).min(size.h - 1) * size.w;
                for (column, &pixel) in columns.iter_mut().zip(&marked[ry + col_left..=ry + col_right]) {
                    column[category(pixel)] += 1;
                }
            }
            let mut updates = Vec::new();
            for y in y0..y1 {
                let row_base = y * size.w;
                let mut histogram = [0u32; 5];
                for dx in 0..width {
                    let cx = (x0 + dx).saturating_sub(radius).min(size.w - 1);
                    let col = columns[cx - col_left];
                    for i in 0..5 {
                        histogram[i] += col[i];
                    }
                }
                for x in x0..x1 {
                    let idx = row_base + x;
                    if hole[idx] {
                        let mut mass = 0usize;
                        let mut bin = 4usize;
                        for (i, &count) in histogram.iter().enumerate() {
                            mass += count as usize;
                            if mass > middle {
                                bin = i;
                                break;
                            }
                        }
                        if bin != 4 {
                            updates.push((idx, bin as u8));
                        }
                    }
                    if x + 1 < x1 {
                        let rem_x = x.saturating_sub(radius) - col_left;
                        let add_x = (x + radius + 1).min(size.w - 1) - col_left;
                        let remove = columns[rem_x];
                        let add = columns[add_x];
                        for i in 0..5 {
                            histogram[i] = histogram[i] + add[i] - remove[i];
                        }
                    }
                }
                if y + 1 < y1 {
                    let remove = y.saturating_sub(radius) * size.w;
                    let add = (y + radius + 1).min(size.h - 1) * size.w;
                    for (offset, column) in columns.iter_mut().enumerate() {
                        let cx = col_left + offset;
                        column[category(marked[remove + cx])] -= 1;
                        column[category(marked[add + cx])] += 1;
                    }
                }
            }
            updates
        })
        .collect();
    for patch in patches {
        for (idx, val) in patch {
            level[idx] = val;
        }
    }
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
    const TILE: usize = 64;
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
    let tiles_x = size.w.div_ceil(TILE);
    let tiles_y = size.h.div_ceil(TILE);
    let total_tiles = tiles_x * tiles_y;
    let min_area = min_region * k * k;
    let fill_radius = odd_radius(k, 21.0);
    let mut hole = vec![false; size.len()];
    let mut dirty_mask = vec![false; total_tiles];
    let mut marked = vec![0u8; size.len()];
    for tone in [1, 2, 3, 0] {
        hole.fill(false);
        dirty_mask.fill(false);
        let mut any = false;
        components_runs(
            size,
            false,
            |i| level[i] == tone,
            |area, _, _| (area as f64) < min_area,
            |y, x0, x1| {
                any = true;
                let row = y * size.w;
                hole[row + x0..row + x1].fill(true);
                let ty = y / TILE;
                let tx0 = x0 / TILE;
                let tx1 = (x1 - 1) / TILE;
                dirty_mask[ty * tiles_x + tx0..=ty * tiles_x + tx1].fill(true);
            },
        );
        if any {
            for ((dst, &val), &is_hole) in marked.iter_mut().zip(&level).zip(&hole) {
                *dst = if is_hole { 255 } else { val };
            }
            let dirty_tiles: Vec<(usize, usize)> = dirty_mask
                .iter()
                .enumerate()
                .filter_map(|(idx, &is_dirty)| is_dirty.then_some((idx % tiles_x, idx / tiles_x)))
                .collect();
            if dirty_tiles.len() * 2 >= total_tiles {
                let fill = median(&marked, size, fill_radius);
                for (i, &is_hole) in hole.iter().enumerate() {
                    if is_hole && fill[i] != 255 {
                        level[i] = fill[i];
                    }
                }
            } else {
                median_fill_holes(
                    &marked,
                    &hole,
                    &dirty_tiles,
                    TILE,
                    size,
                    fill_radius,
                    &mut level,
                );
            }
        }
    }
    level
}

#[derive(Clone, Copy)]
struct ToneRun {
    y: u32,
    x0: u32,
    x1: u32,
    tone: u8,
    sum: f64,
    sq: f64,
}

/// Scanline RLE Union-Find `region_spread` (replaces 3.15M-pixel BFS; bit-exact f32 output).
fn region_spread(level: &[u8], value: &[f32], size: Size) -> Vec<f32> {
    let w = size.w;
    let h = size.h;
    let mut spread = vec![0.0f32; size.len()];
    if w == 0 || h == 0 {
        return spread;
    }
    let mut runs: Vec<ToneRun> = Vec::with_capacity(h * 8);
    let mut parent: Vec<u32> = Vec::with_capacity(h * 8);
    let mut prev_start = 0usize;
    let mut prev_end = 0usize;

    for y in 0..h {
        let row_base = y * w;
        let lrow = &level[row_base..row_base + w];
        let vrow = &value[row_base..row_base + w];
        let cur_start = runs.len();
        let mut x = 0usize;
        while x < w {
            let tone = lrow[x];
            if tone >= 4 {
                x += 1;
                continue;
            }
            let x0 = x;
            let mut sum = 0.0f64;
            let mut sq = 0.0f64;
            while x < w && lrow[x] == tone {
                let v = f64::from(vrow[x]);
                sum += v;
                sq += v * v;
                x += 1;
            }
            let id = runs.len() as u32;
            runs.push(ToneRun {
                y: y as u32,
                x0: x0 as u32,
                x1: x as u32,
                tone,
                sum,
                sq,
            });
            parent.push(id);
        }
        let cur_end = runs.len();
        if prev_start < prev_end && cur_start < cur_end {
            let mut pi = prev_start;
            let mut ci = cur_start;
            while pi < prev_end && ci < cur_end {
                let pr = runs[pi];
                let cr = runs[ci];
                if pr.x0 < cr.x1 && cr.x0 < pr.x1 && pr.tone == cr.tone {
                    let ra = dsu_find(&mut parent, pi as u32);
                    let rb = dsu_find(&mut parent, ci as u32);
                    if ra != rb {
                        if ra < rb {
                            parent[rb as usize] = ra;
                        } else {
                            parent[ra as usize] = rb;
                        }
                    }
                }
                if pr.x1 <= cr.x1 {
                    pi += 1;
                } else {
                    ci += 1;
                }
            }
        }
        prev_start = cur_start;
        prev_end = cur_end;
    }

    let num_runs = runs.len();
    if num_runs == 0 {
        return spread;
    }
    let mut cnt = vec![0usize; num_runs];
    let mut sum_acc = vec![0.0f64; num_runs];
    let mut sq_acc = vec![0.0f64; num_runs];
    for i in 0..num_runs {
        let root = dsu_find(&mut parent, i as u32) as usize;
        parent[i] = root as u32;
        let r = runs[i];
        cnt[root] += (r.x1 - r.x0) as usize;
        sum_acc[root] += r.sum;
        sq_acc[root] += r.sq;
    }
    let mut root_std = vec![0.0f32; num_runs];
    for i in 0..num_runs {
        let c = cnt[i];
        if c > 0 {
            let n = c as f64;
            root_std[i] = (sq_acc[i] / n - (sum_acc[i] / n).powi(2))
                .max(0.0)
                .sqrt() as f32;
        }
    }
    for (i, r) in runs.iter().enumerate() {
        let sv = root_std[parent[i] as usize];
        let row = r.y as usize * w;
        spread[row + r.x0 as usize..row + r.x1 as usize].fill(sv);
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
    let w = size.w;
    let mut out = vec![false; size.len()];
    let band = size
        .h
        .div_ceil(rayon::current_num_threads().clamp(1, 16) * 2)
        .max(1);
    out.par_chunks_mut(band * w)
        .enumerate()
        .for_each(|(chunk_idx, dst_band)| {
            let base_y = chunk_idx * band;
            let mut v0 = vec![0.0f32; w];
            let mut v2 = vec![0.0f32; w];
            for (ly, row) in dst_band.chunks_exact_mut(w).enumerate() {
                let y = base_y + ly;
                let sy0 = y * 3;
                let (t0, b0, fy0) = ys[sy0];
                let (t2, b2, fy2) = ys[sy0 + 2];
                let rt0 = &cover[t0 * w..][..w];
                let rb0 = &cover[b0 * w..][..w];
                let rmid = &cover[y * w..][..w];
                let rt2 = &cover[t2 * w..][..w];
                let rb2 = &cover[b2 * w..][..w];
                let om_fy0 = 1.0 - fy0;
                let om_fy2 = 1.0 - fy2;
                for i in 0..w {
                    v0[i] = rt0[i] * om_fy0 + rb0[i] * fy0;
                    v2[i] = rt2[i] * om_fy2 + rb2[i] * fy2;
                }
                let cy0 = neg_half_cos_y[sy0];
                let cy1 = neg_half_cos_y[sy0 + 1];
                let cy2 = neg_half_cos_y[sy0 + 2];
                for (x, pixel) in row.iter_mut().enumerate() {
                    let sx0 = x * 3;
                    let mut hits = 0u8;

                    let (l0, r0, fx0) = xs[sx0];
                    let om_fx0 = 1.0 - fx0;
                    let cx0 = cos_x[sx0];
                    hits += u8::from(0.5 + cy0 * cx0 < v0[l0] * om_fx0 + v0[r0] * fx0);
                    hits += u8::from(0.5 + cy1 * cx0 < rmid[l0] * om_fx0 + rmid[r0] * fx0);
                    hits += u8::from(0.5 + cy2 * cx0 < v2[l0] * om_fx0 + v2[r0] * fx0);

                    // k = 1 exact center tap: l == r == x, fx == 0
                    let cx1 = cos_x[sx0 + 1];
                    hits += u8::from(0.5 + cy0 * cx1 < v0[x]);
                    hits += u8::from(0.5 + cy1 * cx1 < rmid[x]);
                    hits += u8::from(0.5 + cy2 * cx1 < v2[x]);

                    let (l2, r2, fx2) = xs[sx0 + 2];
                    let om_fx2 = 1.0 - fx2;
                    let cx2 = cos_x[sx0 + 2];
                    hits += u8::from(0.5 + cy0 * cx2 < v0[l2] * om_fx2 + v0[r2] * fx2);
                    hits += u8::from(0.5 + cy1 * cx2 < rmid[l2] * om_fx2 + rmid[r2] * fx2);
                    hits += u8::from(0.5 + cy2 * cx2 < v2[l2] * om_fx2 + v2[r2] * fx2);

                    *pixel = hits >= 5;
                }
            }
        });
    out
}

fn erode(src: &[bool], size: Size, width: usize) -> Vec<bool> {
    let left = width / 2;
    let right = (width - 1) / 2;
    let across = size.rows(false, |y, row| {
        let s = &src[y * size.w..][..size.w];
        if left == 1 && right == 0 && size.w >= 2 {
            row[0] = s[0];
            for x in 1..size.w {
                row[x] = s[x - 1] & s[x];
            }
        } else if left == 1 && right == 1 && size.w >= 3 {
            row[0] = s[0] & s[1];
            for x in 1..size.w - 1 {
                row[x] = s[x - 1] & s[x] & s[x + 1];
            }
            row[size.w - 1] = s[size.w - 2] & s[size.w - 1];
        } else {
            for (x, value) in row.iter_mut().enumerate() {
                *value = s[x.saturating_sub(left)..=(x + right).min(size.w - 1)]
                    .iter()
                    .all(|&v| v);
            }
        }
    });
    size.rows(false, |y, row| {
        if left == 1 && right == 0 && size.h >= 2 {
            let cur = &across[y * size.w..][..size.w];
            if y == 0 {
                row.copy_from_slice(cur);
            } else {
                let prev = &across[(y - 1) * size.w..][..size.w];
                for ((dst, &p), &c) in row.iter_mut().zip(prev).zip(cur) {
                    *dst = p & c;
                }
            }
        } else if left == 1 && right == 1 && size.h >= 3 {
            let prev = &across[y.saturating_sub(1) * size.w..][..size.w];
            let cur = &across[y * size.w..][..size.w];
            let next = &across[(y + 1).min(size.h - 1) * size.w..][..size.w];
            for (((dst, &p), &c), &n) in row.iter_mut().zip(prev).zip(cur).zip(next) {
                *dst = p & c & n;
            }
        } else {
            for (x, value) in row.iter_mut().enumerate() {
                *value = (y.saturating_sub(left)..=(y + right).min(size.h - 1))
                    .all(|y| across[y * size.w + x]);
            }
        }
    })
}

fn white_cut(candidates: &[bool], size: Size, k: f64) -> Vec<bool> {
    let mut kept = vec![false; size.len()];
    components_runs(
        size,
        true,
        |i| candidates[i],
        |_, w, h| w.max(h) as f64 >= 40.0 * k,
        |y, x0, x1| {
            let row = y * size.w;
            kept[row + x0..row + x1].fill(true);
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
    let black = number(options, "black") as f32;
    let range = (number(options, "white") - f64::from(black)).max(1e-3) as f32;
    let inverse_gamma = (1.0 / number(options, "gamma")) as f32;
    rgb.as_raw()
        .par_chunks_exact(3)
        .map(|px| {
            let r = f32::from(px[0]) / 255.0;
            let g = f32::from(px[1]) / 255.0;
            let b = f32::from(px[2]) / 255.0;
            ((0.299 * r + 0.587 * g + 0.114 * b - black) / range)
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
        .as_raw()
        .par_chunks_exact(3)
        .map(|px| {
            let r = u32::from(px[0]);
            let g = u32::from(px[1]);
            let b = u32::from(px[2]);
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
        result
            .par_chunks_exact_mut(size.w)
            .zip(ys.par_iter())
            .for_each(|(row, taps)| {
                let r0 = &across[taps[0].0 * size.w..][..size.w];
                let r1 = &across[taps[1].0 * size.w..][..size.w];
                let r2 = &across[taps[2].0 * size.w..][..size.w];
                let r3 = &across[taps[3].0 * size.w..][..size.w];
                let (w0, w1, w2, w3) = (taps[0].1, taps[1].1, taps[2].1, taps[3].1);
                for x in 0..size.w {
                    row[x] += amplitude * (r0[x] * w0 + r1[x] * w1 + r2[x] * w2 + r3[x] * w3);
                }
            });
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
        alpha
            .par_iter_mut()
            .zip(density.par_iter())
            .for_each(|(alpha, &density)| {
                *alpha = ((*alpha - 0.35) / 0.4).clamp(0.0, 1.0)
                    * (1.0 - 0.05 * strength * (0.5 + 0.5 * density.tanh()));
            });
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
    let ink_rgb = [26.0f32, 25.0, 28.0];
    let mut out = vec![0u8; size.len() * 3];
    out.par_chunks_exact_mut(size.w * 3)
        .enumerate()
        .for_each(|(y, row)| {
            let row_off = y * size.w;
            let tex_row = texture.as_deref().map(|t| &t[row_off..row_off + size.w]);
            let alpha_row = &alpha[row_off..row_off + size.w];
            for (x, px) in row.chunks_exact_mut(3).enumerate() {
                let paper_noise = tex_row.map_or(0.0, |t| fibre * t[x]);
                let a = alpha_row[x];
                for c in 0..3 {
                    let value = ((base[c] + paper_noise) * (1.0 - a) + ink_rgb[c] * strength * a)
                        .clamp(0.0, 255.0);
                    let scaled = value / 255.0 * 255.0;
                    px[c] = if truncate {
                        scaled as u8
                    } else {
                        scaled.round_ties_even() as u8
                    };
                }
            }
        });
    RgbImage::from_raw(size.w as u32, size.h as u32, out).expect("valid RGB dimensions")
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
            huiyu_core::image_resize::resize::<3, _>(
                &rgb,
                (width, height),
                huiyu_core::image_resize::Filter::Lanczos3,
                huiyu_core::image_resize::Workers::Parallel,
                &CancellationToken::new(),
            )
            .ok_or_else(invalid)?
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
    let fast_color = match color {
        image::ExtendedColorType::L8 => Some(png::ColorType::Grayscale),
        image::ExtendedColorType::Rgb8 => Some(png::ColorType::Rgb),
        image::ExtendedColorType::Rgba8 => Some(png::ColorType::Rgba),
        _ => None,
    };
    if let Some(png_color) = fast_color {
        let encoded = huiyu_core::image_png::encode_parallel_png(
            bytes,
            size.w as u32,
            size.h as u32,
            png_color,
            None,
        )
        .map_err(|error| ApiError::new(500, "MANGA_OUTPUT_INVALID", error))?;
        writer.write_all(&encoded)?;
    } else {
        PngEncoder::new_with_quality(&mut writer, CompressionType::Fast, FilterType::Up)
            .write_image(bytes, size.w as u32, size.h as u32, color)
            .map_err(|error| ApiError::new(500, "MANGA_OUTPUT_INVALID", error.to_string()))?;
    }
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
        "runner":"rust", "validation":"处理完成", "generationVerified":true,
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

    #[test]
    fn median_fill_holes_handles_non_right_edge_dirty_tiles_without_panicking() {
        let size = Size { w: 256, h: 128 };
        let mut marked = vec![1u8; size.len()];
        let mut level = vec![1u8; size.len()];
        let mut hole = vec![false; size.len()];
        // Place a small hole cluster inside tile (0, 0) where x1 = 64 < size.w = 256 so x == x1 - 1
        // exercises the non-right-edge horizontal sliding-window boundary.
        for y in 10..13 {
            for x in 10..13 {
                let idx = y * size.w + x;
                hole[idx] = true;
                marked[idx] = 4;
                level[idx] = 0;
            }
        }
        median_fill_holes(&marked, &hole, &[(0, 0)], 64, size, 4, &mut level);
        assert_eq!(level[11 * size.w + 11], 1);
    }

    fn synthetic_manga_rgb_for_bench(w: usize, h: usize) -> RgbImage {
        let mut raw = vec![0u8; w * h * 3];
        for y in 0..h {
            let row_off = y * w * 3;
            let fy = y * 255 / h.max(1);
            for x in 0..w {
                let fx = x * 255 / w.max(1);
                let hash = ((x.wrapping_mul(73856093)) ^ (y.wrapping_mul(19349663))) & 31;
                let base = (fx * 3 + fy * 5) / 8 + (hash / 2);
                let val = base.min(245);

                let on_line = ((x + y * 2) % 97 < 3) || ((x * 3 + y) % 131 < 2);
                let dx = x.abs_diff(w / 3);
                let dy = y.abs_diff(h / 4);
                let in_shadow = (dx * dx * 4 + dy * dy * 3) < (w * w / 20);
                let in_highlight = (x > w * 2 / 3) && (y > h / 3) && (y < h * 2 / 3);

                let lum = if on_line {
                    18usize
                } else if in_shadow {
                    30usize + (hash % 12)
                } else if in_highlight {
                    235usize + (hash % 20)
                } else {
                    val
                };
                let p = row_off + x * 3;
                raw[p] = (lum + (hash % 7)).min(255) as u8;
                raw[p + 1] = lum.min(255) as u8;
                raw[p + 2] = lum.saturating_sub(hash % 5).min(255) as u8;
            }
        }
        RgbImage::from_raw(w as u32, h as u32, raw).expect("valid synthetic RGB image")
    }

    fn fnv1a64_u8(data: &[u8]) -> u64 {
        let mut h = 14695981039346656037u64;
        for &b in data {
            h = (h ^ u64::from(b)).wrapping_mul(1099511628211);
        }
        h
    }

    fn fnv1a64_bool(data: &[bool]) -> u64 {
        let mut h = 14695981039346656037u64;
        for &b in data {
            h = (h ^ u64::from(u8::from(b))).wrapping_mul(1099511628211);
        }
        h
    }

    fn fnv1a64_f32(data: &[f32]) -> u64 {
        let mut h = 14695981039346656037u64;
        for &v in data {
            for b in v.to_bits().to_le_bytes() {
                h = (h ^ u64::from(b)).wrapping_mul(1099511628211);
            }
        }
        h
    }

    fn bench_median_ms<T>(rounds: usize, mut f: impl FnMut() -> T) -> (f64, T) {
        let _ = f();
        let mut times = Vec::with_capacity(rounds);
        let mut last = None;
        for _ in 0..rounds {
            let t0 = Instant::now();
            let v = f();
            times.push(t0.elapsed().as_secs_f64() * 1000.0);
            last = Some(v);
        }
        times.sort_by(|a, b| a.total_cmp(b));
        (times[times.len() / 2], last.unwrap())
    }

    #[test]
    #[ignore = "Manual head-to-head Rust vs Blood Release parity and performance benchmark"]
    fn blood_parity_and_bench() {
        let size = Size { w: 1536, h: 2048 };
        let k = size.scale();
        let rounds = 5usize;
        let rgb = synthetic_manga_rgb_for_bench(size.w, size.h);
        let opts = json!({
            "white_point": 0.8,
            "black_point": 0.3,
            "light_tone": 0.18,
            "dark_tone": 0.42,
            "gradation": 1.0,
            "white_lines": 0.4,
            "pen_threshold": 0.3,
            "screen_lines": 250.0,
        });
        let cancel = CancellationToken::new();

        println!(
            "=== Rust Release MangaScreen Benchmark (1536x2048, rounds={rounds}, rayon_threads={}) ===",
            rayon::current_num_threads()
        );
        let (t_luma, luma) = bench_median_ms(rounds, || {
            rgb.as_raw()
                .par_chunks_exact(3)
                .map(|px| {
                    let r = u32::from(px[0]);
                    let g = u32::from(px[1]);
                    let b = u32::from(px[2]);
                    ((9798 * r + 19235 * g + 3735 * b + (1 << 14)) >> 15) as f32 / 255.0
                })
                .collect::<Vec<f32>>()
        });
        println!("rust luma_bt601        : {t_luma:.3} ms (fnv={})", fnv1a64_f32(&luma));

        let (t_gauss, _) = bench_median_ms(rounds, || gaussian(&luma, size, 2.5 * k));
        println!("rust gaussian(2.5k)    : {t_gauss:.3} ms");

        let box_r = odd_radius(k, 15.0);
        let (t_box, box_out) = bench_median_ms(rounds, || box_blur(&luma, size, box_r));
        println!("rust box_blur(15k)     : {t_box:.3} ms (fnv={})", fnv1a64_f32(&box_out));

        let solid: Vec<bool> = gaussian(&luma, size, 1.5 * k)
            .into_iter()
            .map(|v| v < 0.22)
            .collect();
        let solid_u8: Vec<u8> = solid.iter().map(|&b| u8::from(b)).collect();
        let (t_ink, ink) = bench_median_ms(rounds, || ink_layer(&luma, size, k, &solid));
        let ink_u8: Vec<u8> = ink.iter().map(|&b| u8::from(b)).collect();
        println!("rust ink_layer         : {t_ink:.3} ms (fnv={})", fnv1a64_bool(&ink));

        let bil_r = odd_radius(k, 9.0).max(1);
        let (t_bil, bil_out) = bench_median_ms(rounds, || bilateral(&luma, size, bil_r, 9.0 * k));
        println!("rust bilateral         : {t_bil:.3} ms (fnv={})", fnv1a64_f32(&bil_out));

        let (t_val, val) = bench_median_ms(rounds, || value_map(&luma, &ink, size, k, &cancel).unwrap());
        println!("rust value_map         : {t_val:.3} ms (fnv={})", fnv1a64_f32(&val));

        let (t_tp, lvl) = bench_median_ms(rounds, || {
            tone_plan(&val, size, k, 0.8, 0.55, 0.3, 600.0)
        });
        println!("rust tone_plan         : {t_tp:.3} ms (fnv={})", fnv1a64_u8(&lvl));

        let (t_med, med_out) = bench_median_ms(rounds, || median(&lvl, size, odd_radius(k, 11.0)));
        println!("rust median(11k)       : {t_med:.3} ms (fnv={})", fnv1a64_u8(&med_out));

        let smooth = gaussian(&val, size, 3.0 * k);
        let (t_sp, sp_out) = bench_median_ms(rounds, || region_spread(&lvl, &smooth, size));
        println!("rust region_spread     : {t_sp:.3} ms (fnv={})", fnv1a64_f32(&sp_out));

        let areas = [0.0f32, 0.18, 0.42, 1.0];
        let cover: Vec<f32> = lvl.iter().map(|&v| areas[v as usize]).collect();
        let pitch = size.w as f64 / 250.0;
        let (t_ps, ps_out) = bench_median_ms(rounds, || print_screen(&cover, size, pitch));
        println!("rust print_screen      : {t_ps:.3} ms (fnv={})", fnv1a64_bool(&ps_out));

        let (t_fin, page) = bench_median_ms(rounds, || finish(&rgb, &opts, None, &cancel).unwrap());
        println!("rust finish(e2e)       : {t_fin:.3} ms (fnv={})", fnv1a64_bool(&page));

        #[cfg(windows)]
        {
            #[repr(C)]
            #[derive(Clone, Copy)]
            struct MangaFinishParams {
                white_point: f64,
                black_point: f64,
                light_tone: f32,
                dark_tone: f32,
                gradation: f32,
                pen_threshold: f32,
                white_lines: f64,
                screen_lines: f64,
            }

            let dll_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../../blood-runtime/target/cdylib/huiyu_manga_screen.dll");
            if !dll_path.exists() {
                println!("SKIP Blood DLL parity: {:?} not built", dll_path);
                return;
            }
            println!("\n=== In-Process Blood cdylib Parity & Latency Check ({:?}) ===", dll_path);
            unsafe {
                let lib = libloading::Library::new(&dll_path).expect("load Blood cdylib");
                type ThreadHookFn = unsafe extern "C" fn() -> i32;
                type ThreadLeaveFn = unsafe extern "C" fn();
                let f_enter: libloading::Symbol<ThreadHookFn> = lib.get(b"blood_thread_enter").unwrap();
                let f_leave: libloading::Symbol<ThreadLeaveFn> = lib.get(b"blood_thread_leave").unwrap();
                assert_eq!(f_enter(), 0, "blood_thread_enter failed");
                type ValueMapFn = unsafe extern "C" fn(*const f32, usize, *const u8, usize, u32, u32, f64, u8, *mut f32, usize) -> i32;
                type InkLayerFn = unsafe extern "C" fn(*const f32, usize, *const u8, usize, u32, u32, f64, u8, *mut u8, usize) -> i32;
                type BilateralFn = unsafe extern "C" fn(*const f32, usize, u32, u32, u32, f64, u8, *mut f32, usize) -> i32;
                type SpreadFn = unsafe extern "C" fn(*const u8, usize, *const f32, usize, u32, u32, u8, *mut f32, usize) -> i32;
                type PrintScreenFn = unsafe extern "C" fn(*const f32, usize, u32, u32, f64, u8, *mut u8, usize) -> i32;
                type FinishFn = unsafe extern "C" fn(*const u8, usize, u32, u32, *const MangaFinishParams, *const f32, usize, u8, *mut u8, usize) -> i32;

                let f_bil: libloading::Symbol<BilateralFn> = lib.get(b"huiyu_manga_bilateral_f32").unwrap();
                let f_ink: libloading::Symbol<InkLayerFn> = lib.get(b"huiyu_manga_ink_layer_u8").unwrap();
                let f_val: libloading::Symbol<ValueMapFn> = lib.get(b"huiyu_manga_value_map_f32").unwrap();
                let f_sp: libloading::Symbol<SpreadFn> = lib.get(b"huiyu_manga_region_spread_f32").unwrap();
                let f_ps: libloading::Symbol<PrintScreenFn> = lib.get(b"huiyu_manga_print_screen_u8").unwrap();
                let f_fin: libloading::Symbol<FinishFn> = lib.get(b"huiyu_manga_finish_u8").unwrap();

                let n = size.len();
                let w = size.w as u32;
                let h = size.h as u32;

                let mut buf_f32 = vec![0.0f32; n];
                let mut buf_u8 = vec![0u8; n];

                let (tb_bil0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_bil(luma.as_ptr(), n, w, h, bil_r as u32, 9.0 * k, 0, buf_f32.as_mut_ptr(), n), 0);
                });
                let bil0_max_diff = buf_f32.iter().zip(&bil_out).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll bilateral(1:1): {tb_bil0:.3} ms | max_diff={bil0_max_diff:.3e} | fnv={}", fnv1a64_f32(&buf_f32));

                let (tb_bil1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_bil(luma.as_ptr(), n, w, h, bil_r as u32, 9.0 * k, 1, buf_f32.as_mut_ptr(), n), 0);
                });
                let bil1_max_diff = buf_f32.iter().zip(&bil_out).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll bilateral(fsd): {tb_bil1:.3} ms | max_diff={bil1_max_diff:.3e} | fnv={}", fnv1a64_f32(&buf_f32));

                let (tb_ink0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_ink(luma.as_ptr(), n, solid_u8.as_ptr(), n, w, h, k, 0, buf_u8.as_mut_ptr(), n), 0);
                });
                let ink0_diff = buf_u8.iter().zip(&ink).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll ink_layer(1:1): {tb_ink0:.3} ms | mismatch_px={ink0_diff}");

                let (tb_ink1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_ink(luma.as_ptr(), n, solid_u8.as_ptr(), n, w, h, k, 1, buf_u8.as_mut_ptr(), n), 0);
                });
                let ink1_diff = buf_u8.iter().zip(&ink).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll ink_layer(fst): {tb_ink1:.3} ms | mismatch_px={ink1_diff}");

                let (tb_val0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_val(luma.as_ptr(), n, ink_u8.as_ptr(), n, w, h, k, 0, buf_f32.as_mut_ptr(), n), 0);
                });
                let val0_diff = buf_f32.iter().zip(&val).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll value_map(1:1): {tb_val0:.3} ms | max_diff={val0_diff:.3e}");

                let (tb_val1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_val(luma.as_ptr(), n, ink_u8.as_ptr(), n, w, h, k, 1, buf_f32.as_mut_ptr(), n), 0);
                });
                let val1_diff = buf_f32.iter().zip(&val).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll value_map(fsd): {tb_val1:.3} ms | max_diff={val1_diff:.3e}");

                let (tb_sp0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_sp(lvl.as_ptr(), n, smooth.as_ptr(), n, w, h, 0, buf_f32.as_mut_ptr(), n), 0);
                });
                let sp0_diff = buf_f32.iter().zip(&sp_out).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll spread(BFS)   : {tb_sp0:.3} ms | max_diff={sp0_diff:.3e}");

                let (tb_sp1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_sp(lvl.as_ptr(), n, smooth.as_ptr(), n, w, h, 1, buf_f32.as_mut_ptr(), n), 0);
                });
                let sp1_diff = buf_f32.iter().zip(&sp_out).map(|(a, b)| (a - b).abs()).fold(0.0f32, f32::max);
                println!("blood-dll spread(RLE)   : {tb_sp1:.3} ms | max_diff={sp1_diff:.3e}");

                let (tb_ps0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_ps(cover.as_ptr(), n, w, h, pitch, 0, buf_u8.as_mut_ptr(), n), 0);
                });
                let ps0_diff = buf_u8.iter().zip(&ps_out).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll screen(1:1)   : {tb_ps0:.3} ms | mismatch_px={ps0_diff}");

                let (tb_ps1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_ps(cover.as_ptr(), n, w, h, pitch, 1, buf_u8.as_mut_ptr(), n), 0);
                });
                let ps1_diff = buf_u8.iter().zip(&ps_out).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll screen(fast)  : {tb_ps1:.3} ms | mismatch_px={ps1_diff}");

                let params = MangaFinishParams {
                    white_point: 0.8,
                    black_point: 0.3,
                    light_tone: 0.18,
                    dark_tone: 0.42,
                    gradation: 1.0,
                    pen_threshold: 0.3,
                    white_lines: 0.4,
                    screen_lines: 250.0,
                };
                let (tb_fin0, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_fin(rgb.as_raw().as_ptr(), rgb.as_raw().len(), w, h, &params, std::ptr::null(), 0, 0, buf_u8.as_mut_ptr(), n), 0);
                });
                let fin0_diff = buf_u8.iter().zip(&page).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll finish(1:1)   : {tb_fin0:.3} ms | mismatch_px={fin0_diff}/{n}");

                let (tb_fin1, _) = bench_median_ms(rounds, || {
                    assert_eq!(f_fin(rgb.as_raw().as_ptr(), rgb.as_raw().len(), w, h, &params, std::ptr::null(), 0, 1, buf_u8.as_mut_ptr(), n), 0);
                });
                let fin1_diff = buf_u8.iter().zip(&page).filter(|&(&a, &b)| (a != 0) != b).count();
                println!("blood-dll finish(fused) : {tb_fin1:.3} ms | mismatch_px={fin1_diff}/{n}");

                f_leave();
                // Keep the Blood cdylib resident until process exit because Blood's PoolTasks
                // worker pool registers process-lifetime runtime threads on Windows.
                std::mem::forget(lib);

                assert!(bil0_max_diff <= 1e-6, "bilateral(1:1) parity failed: {bil0_max_diff}");
                assert!(bil1_max_diff <= 1e-6, "bilateral(fused) parity failed: {bil1_max_diff}");
                assert_eq!(ink0_diff, 0, "ink_layer(1:1) parity failed");
                assert_eq!(ink1_diff, 0, "ink_layer(fast) parity failed");
                assert!(val0_diff <= 1e-5, "value_map(1:1) parity failed: {val0_diff}");
                assert!(val1_diff <= 1e-5, "value_map(fused) parity failed: {val1_diff}");
                assert!(sp0_diff <= 1e-6, "region_spread(BFS) parity failed: {sp0_diff}");
                assert!(sp1_diff <= 1e-6, "region_spread(RLE) parity failed: {sp1_diff}");
                assert_eq!(ps0_diff, 0, "print_screen(1:1) parity failed");
                assert_eq!(ps1_diff, 0, "print_screen(fast) parity failed");
                assert_eq!(fin0_diff, 0, "finish(1:1) parity failed");
                assert_eq!(fin1_diff, 0, "finish(fused) parity failed");
            }
        }
    }
}
