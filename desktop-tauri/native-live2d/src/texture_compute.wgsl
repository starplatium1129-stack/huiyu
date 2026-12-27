// GPU texture downsampling, hardware mipmap generation (straight-alpha safe),
// and BC7 Mode 6 block compression for Live2D atlases.

struct DownsampleParams {
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
};

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var dst_tex: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> ds: DownsampleParams;

fn srgb_to_linear_ch(c: f32) -> f32 {
    if (c <= 0.04045) {
        return c / 12.92;
    }
    return pow((c + 0.055) / 1.055, 2.4);
}

fn srgb_to_linear(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        srgb_to_linear_ch(rgb.r),
        srgb_to_linear_ch(rgb.g),
        srgb_to_linear_ch(rgb.b),
    );
}

fn linear_to_srgb_ch(c: f32) -> f32 {
    let x = clamp(c, 0.0, 1.0);
    if (x <= 0.0031308) {
        return x * 12.92;
    }
    return 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}

fn linear_to_srgb(rgb: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        linear_to_srgb_ch(rgb.r),
        linear_to_srgb_ch(rgb.g),
        linear_to_srgb_ch(rgb.b),
    );
}

// Area-weighted downsample / mip filter operating in premultiplied linear
// space, then un-premultiplying and re-encoding to sRGB so straight-alpha
// Live2D edges never develop dark halos.
@compute @workgroup_size(8, 8, 1)
fn downsample_mip(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= ds.dst_w || gid.y >= ds.dst_h) {
        return;
    }
    let scale_x = f32(ds.src_w) / f32(ds.dst_w);
    let scale_y = f32(ds.src_h) / f32(ds.dst_h);
    let fx0 = f32(gid.x) * scale_x;
    let fx1 = f32(gid.x + 1u) * scale_x;
    let fy0 = f32(gid.y) * scale_y;
    let fy1 = f32(gid.y + 1u) * scale_y;

    let sx_start = u32(floor(fx0));
    let sx_end = min(ds.src_w - 1u, max(sx_start, u32(ceil(fx1)) - 1u));
    let sy_start = u32(floor(fy0));
    let sy_end = min(ds.src_h - 1u, max(sy_start, u32(ceil(fy1)) - 1u));

    var acc_rgb = vec3<f32>(0.0);
    var acc_a = 0.0;
    var acc_w = 0.0;

    for (var sy = sy_start; sy <= sy_end; sy = sy + 1u) {
        let wy = max(0.0, min(f32(sy + 1u), fy1) - max(f32(sy), fy0));
        for (var sx = sx_start; sx <= sx_end; sx = sx + 1u) {
            let wx = max(0.0, min(f32(sx + 1u), fx1) - max(f32(sx), fx0));
            let w = wx * wy;
            if (w <= 0.0) {
                continue;
            }
            let px = textureLoad(src_tex, vec2<i32>(i32(sx), i32(sy)), 0);
            let lin = srgb_to_linear(px.rgb);
            let a = px.a;
            acc_rgb = acc_rgb + lin * (a * w);
            acc_a = acc_a + a * w;
            acc_w = acc_w + w;
        }
    }

    let out_a = select(0.0, clamp(acc_a / acc_w, 0.0, 1.0), acc_w > 0.0);
    var out_srgb = vec3<f32>(0.0);
    if (acc_a > 1e-5) {
        let out_lin = clamp(acc_rgb / max(acc_a, 1e-5), vec3<f32>(0.0), vec3<f32>(1.0));
        out_srgb = linear_to_srgb(out_lin);
    }
    textureStore(dst_tex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(out_srgb, out_a));
}

// BC7 Mode 6 compute encoder (128 bits = 4x u32 per 4x4 RGBA8 block).
// Exact DirectX / Khronos BC7 Mode 6 bit layout:
//   bits  0..6  : mode bit 0b1000000 (0x40)
//   bits  7..62 : R0, R1, G0, G1, B0, B1, A0, A1 (7 bits each)
//   bits 63..64 : P0, P1 (1 bit each; 8-bit endpoint = (C << 1) | P)
//   bits 65..67 : index 0 (3 bits, implicit MSB=0; swap endpoints + invert if >= 8)
//   bits 68..127: indices 1..15 (4 bits each)
struct Bc7Params {
    mip_w: u32,
    mip_h: u32,
    blocks_x: u32,
    blocks_y: u32,
    out_offset_blocks: u32,
    out_stride_blocks: u32,
    _pad0: u32,
    _pad1: u32,
};

@group(0) @binding(0) var bc7_src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> bc7_out: array<vec4<u32>>;
@group(0) @binding(2) var<uniform> bc7: Bc7Params;

fn pack_bc7_mode6(
    ep0_7: vec4<u32>,
    ep1_7: vec4<u32>,
    p0_in: u32,
    p1_in: u32,
    indices_in: array<u32, 16>,
) -> vec4<u32> {
    var c0 = ep0_7 & vec4<u32>(0x7Fu);
    var c1 = ep1_7 & vec4<u32>(0x7Fu);
    var p0 = p0_in & 1u;
    var p1 = p1_in & 1u;
    var idx = indices_in;
    if (idx[0] >= 8u) {
        let tc = c0;
        c0 = c1;
        c1 = tc;
        let tp = p0;
        p0 = p1;
        p1 = tp;
        for (var i = 0u; i < 16u; i = i + 1u) {
            idx[i] = 15u - (idx[i] & 0xFu);
        }
    }
    let w0 = (1u << 6u)
        | (c0.r << 7u)
        | (c1.r << 14u)
        | (c0.g << 21u)
        | ((c1.g & 0x0Fu) << 28u);
    let w1 = ((c1.g >> 4u) & 0x07u)
        | (c0.b << 3u)
        | (c1.b << 10u)
        | (c0.a << 17u)
        | (c1.a << 24u)
        | (p0 << 31u);
    let w2 = p1
        | ((idx[0] & 0x07u) << 1u)
        | ((idx[1] & 0x0Fu) << 4u)
        | ((idx[2] & 0x0Fu) << 8u)
        | ((idx[3] & 0x0Fu) << 12u)
        | ((idx[4] & 0x0Fu) << 16u)
        | ((idx[5] & 0x0Fu) << 20u)
        | ((idx[6] & 0x0Fu) << 24u)
        | ((idx[7] & 0x0Fu) << 28u);
    let w3 = ((idx[8] & 0x0Fu) << 0u)
        | ((idx[9] & 0x0Fu) << 4u)
        | ((idx[10] & 0x0Fu) << 8u)
        | ((idx[11] & 0x0Fu) << 12u)
        | ((idx[12] & 0x0Fu) << 16u)
        | ((idx[13] & 0x0Fu) << 20u)
        | ((idx[14] & 0x0Fu) << 24u)
        | ((idx[15] & 0x0Fu) << 28u);
    return vec4<u32>(w0, w1, w2, w3);
}

@compute @workgroup_size(8, 8, 1)
fn encode_bc7_mode6(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= bc7.blocks_x || gid.y >= bc7.blocks_y) {
        return;
    }

    var w4 = array<u32, 16>(
        0u, 4u, 9u, 13u, 17u, 21u, 26u, 30u,
        34u, 38u, 43u, 47u, 51u, 55u, 60u, 64u,
    );
    var pixels: array<vec4<f32>, 16>;
    var bmin = vec4<f32>(255.0);
    var bmax = vec4<f32>(0.0);
    var mean = vec4<f32>(0.0);

    let base_x = gid.x * 4u;
    let base_y = gid.y * 4u;
    for (var py = 0u; py < 4u; py = py + 1u) {
        let sy = min(base_y + py, bc7.mip_h - 1u);
        for (var px = 0u; px < 4u; px = px + 1u) {
            let sx = min(base_x + px, bc7.mip_w - 1u);
            let c = round(textureLoad(bc7_src, vec2<i32>(i32(sx), i32(sy)), 0) * 255.0);
            let i = py * 4u + px;
            pixels[i] = c;
            bmin = min(bmin, c);
            bmax = max(bmax, c);
            mean = mean + c;
        }
    }
    mean = mean * (1.0 / 16.0);

    var ep0 = bmin;
    var ep1 = bmax;
    let span = bmax - bmin;
    if (dot(span, span) > 1e-4) {
        // Principal axis via 4 iterations of power method in 4D RGBA space.
        var axis = normalize(span);
        for (var iter = 0u; iter < 4u; iter = iter + 1u) {
            var cov_v = vec4<f32>(0.0);
            for (var i = 0u; i < 16u; i = i + 1u) {
                let d = pixels[i] - mean;
                cov_v = cov_v + d * dot(d, axis);
            }
            let len2 = dot(cov_v, cov_v);
            if (len2 > 1e-8) {
                axis = cov_v * inverseSqrt(len2);
            }
        }
        var min_t = 1e9;
        var max_t = -1e9;
        for (var i = 0u; i < 16u; i = i + 1u) {
            let t = dot(pixels[i] - mean, axis);
            min_t = min(min_t, t);
            max_t = max(max_t, t);
        }
        ep0 = clamp(mean + axis * min_t, vec4<f32>(0.0), vec4<f32>(255.0));
        ep1 = clamp(mean + axis * max_t, vec4<f32>(0.0), vec4<f32>(255.0));

        // Two passes of least-squares endpoint refinement.
        for (var pass_i = 0u; pass_i < 2u; pass_i = pass_i + 1u) {
            let dir = ep1 - ep0;
            let dir_len2 = dot(dir, dir);
            if (dir_len2 <= 1e-4) {
                break;
            }
            var a2 = 0.0;
            var b2 = 0.0;
            var ab = 0.0;
            var at = vec4<f32>(0.0);
            var bt = vec4<f32>(0.0);
            for (var i = 0u; i < 16u; i = i + 1u) {
                let t = clamp(dot(pixels[i] - ep0, dir) / dir_len2, 0.0, 1.0);
                let idx_est = u32(round(t * 15.0));
                let wf = f32(w4[idx_est]) * (1.0 / 64.0);
                let omw = 1.0 - wf;
                a2 = a2 + omw * omw;
                b2 = b2 + wf * wf;
                ab = ab + omw * wf;
                at = at + pixels[i] * omw;
                bt = bt + pixels[i] * wf;
            }
            let det = a2 * b2 - ab * ab;
            if (det > 1e-5) {
                let inv_det = 1.0 / det;
                ep0 = clamp((at * b2 - bt * ab) * inv_det, vec4<f32>(0.0), vec4<f32>(255.0));
                ep1 = clamp((bt * a2 - at * ab) * inv_det, vec4<f32>(0.0), vec4<f32>(255.0));
            }
        }
    }

    // Evaluate all 4 (p0, p1) bit combinations against exact Mode 6 hardware decoding.
    var best_err = 1e30;
    var best_c0 = vec4<u32>(0u);
    var best_c1 = vec4<u32>(0u);
    var best_p0 = 0u;
    var best_p1 = 0u;
    var best_idx = array<u32, 16>(
        0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
        0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u,
    );

    for (var combo = 0u; combo < 4u; combo = combo + 1u) {
        let p0 = combo & 1u;
        let p1 = (combo >> 1u) & 1u;
        let c0_7 = vec4<u32>(clamp(round((ep0 - f32(p0)) * 0.5), vec4<f32>(0.0), vec4<f32>(127.0)));
        let c1_7 = vec4<u32>(clamp(round((ep1 - f32(p1)) * 0.5), vec4<f32>(0.0), vec4<f32>(127.0)));
        let q0 = (c0_7 << vec4<u32>(1u)) | vec4<u32>(p0);
        let q1 = (c1_7 << vec4<u32>(1u)) | vec4<u32>(p1);
        let q0f = vec4<f32>(q0);
        let q1f = vec4<f32>(q1);
        let qd = q1f - q0f;
        let qd_len2 = dot(qd, qd);

        var cur_idx: array<u32, 16>;
        var total_err = 0.0;
        for (var i = 0u; i < 16u; i = i + 1u) {
            var est = 0u;
            if (qd_len2 > 1e-6) {
                est = u32(clamp(round(dot(pixels[i] - q0f, qd) / qd_len2 * 15.0), 0.0, 15.0));
            }
            let k_lo = select(0u, est - 1u, est > 0u);
            let k_hi = min(15u, est + 1u);
            var px_best_k = est;
            var px_best_err = 1e30;
            for (var k = k_lo; k <= k_hi; k = k + 1u) {
                let w = w4[k];
                let dec = vec4<f32>(
                    ((vec4<u32>(64u - w) * q0 + vec4<u32>(w) * q1 + vec4<u32>(32u)) >> vec4<u32>(6u))
                );
                let diff = pixels[i] - dec;
                let err = dot(diff, diff);
                if (err < px_best_err) {
                    px_best_err = err;
                    px_best_k = k;
                }
            }
            cur_idx[i] = px_best_k;
            total_err = total_err + px_best_err;
        }
        if (total_err < best_err) {
            best_err = total_err;
            best_c0 = c0_7;
            best_c1 = c1_7;
            best_p0 = p0;
            best_p1 = p1;
            best_idx = cur_idx;
        }
    }

    let out_index = bc7.out_offset_blocks + gid.y * bc7.out_stride_blocks + gid.x;
    bc7_out[out_index] = pack_bc7_mode6(best_c0, best_c1, best_p0, best_p1, best_idx);
}
