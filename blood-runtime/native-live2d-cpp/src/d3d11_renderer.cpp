#include "d3d11_renderer.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <dcomp.h>
#include <d3dcompiler.h>
#include <wincodec.h>
#include <dwmapi.h>
#include <bcrypt.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <numeric>
#include <queue>
#include <thread>
#include <vector>

namespace fs = std::filesystem;

using Microsoft::WRL::ComPtr;

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif

static std::wstring utf8_to_wstring(const std::string& s) {
    if (s.empty()) return std::wstring();
    int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    if (len <= 0) return std::wstring();
    std::wstring out((size_t)len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), len);
    return out;
}

static std::string wstring_to_utf8(const std::wstring& s) {
    if (s.empty()) return std::string();
    int len = WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return std::string();
    std::string out((size_t)len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), len, nullptr, nullptr);
    return out;
}

// HLSL CS_5_0 port of `native-live2d/src/texture_compute.wgsl`:
//   1. `downsample_mip`: area-weighted premultiplied-linear downsampler (prevents straight-alpha dark edge halos)
//   2. `encode_bc7_mode6`: exact 128-bit BC7 Mode 6 GPU block encoder (4D RGBA PCA + 2-pass LS + 4 p-bit combos)
static const char* kTextureComputeHlsl = R"(
cbuffer DownsampleParams : register(b0) {
    uint src_w;
    uint src_h;
    uint dst_w;
    uint dst_h;
};

Texture2D<float4> src_tex : register(t0);
RWTexture2D<unorm float4> dst_tex : register(u0);

float srgb_to_linear_ch(float c) {
    if (c <= 0.04045f) return c / 12.92f;
    return pow(max((c + 0.055f) / 1.055f, 0.0f), 2.4f);
}

float3 srgb_to_linear(float3 rgb) {
    return float3(srgb_to_linear_ch(rgb.r), srgb_to_linear_ch(rgb.g), srgb_to_linear_ch(rgb.b));
}

float linear_to_srgb_ch(float c) {
    float x = clamp(c, 0.0f, 1.0f);
    if (x <= 0.0031308f) return x * 12.92f;
    return 1.055f * pow(max(x, 0.0f), 1.0f / 2.4f) - 0.055f;
}

float3 linear_to_srgb(float3 rgb) {
    return float3(linear_to_srgb_ch(rgb.r), linear_to_srgb_ch(rgb.g), linear_to_srgb_ch(rgb.b));
}

[numthreads(8, 8, 1)]
void downsample_mip(uint3 gid : SV_DispatchThreadID) {
    if (gid.x >= dst_w || gid.y >= dst_h) return;

    float scale_x = (float)src_w / (float)dst_w;
    float scale_y = (float)src_h / (float)dst_h;
    float fx0 = (float)gid.x * scale_x;
    float fx1 = (float)(gid.x + 1u) * scale_x;
    float fy0 = (float)gid.y * scale_y;
    float fy1 = (float)(gid.y + 1u) * scale_y;

    uint sx_start = (uint)floor(fx0);
    uint sx_end = min(src_w - 1u, max(sx_start, (uint)ceil(fx1) - 1u));
    uint sy_start = (uint)floor(fy0);
    uint sy_end = min(src_h - 1u, max(sy_start, (uint)ceil(fy1) - 1u));

    float3 acc_rgb = float3(0.0f, 0.0f, 0.0f);
    float acc_a = 0.0f;
    float acc_w = 0.0f;

    for (uint sy = sy_start; sy <= sy_end; ++sy) {
        float wy = max(0.0f, min((float)(sy + 1u), fy1) - max((float)sy, fy0));
        for (uint sx = sx_start; sx <= sx_end; ++sx) {
            float wx = max(0.0f, min((float)(sx + 1u), fx1) - max((float)sx, fx0));
            float w = wx * wy;
            if (w <= 0.0f) continue;
            float4 px = src_tex.Load(int3((int)sx, (int)sy, 0));
            float3 lin = srgb_to_linear(px.rgb);
            float a = px.a;
            acc_rgb += lin * (a * w);
            acc_a += a * w;
            acc_w += w;
        }
    }

    float out_a = (acc_w > 0.0f) ? clamp(acc_a / acc_w, 0.0f, 1.0f) : 0.0f;
    float3 out_srgb = float3(0.0f, 0.0f, 0.0f);
    if (acc_a > 1e-5f) {
        float3 out_lin = clamp(acc_rgb / max(acc_a, 1e-5f), 0.0f, 1.0f);
        out_srgb = linear_to_srgb(out_lin);
    }
    dst_tex[gid.xy] = float4(out_srgb, out_a);
}

cbuffer Bc7Params : register(b0) {
    uint mip_w;
    uint mip_h;
    uint blocks_x;
    uint blocks_y;
};

Texture2D<float4> bc7_src : register(t0);
RWTexture2D<uint4> bc7_out : register(u0);

uint4 pack_bc7_mode6(uint4 ep0_7, uint4 ep1_7, uint p0_in, uint p1_in, uint idx[16]) {
    uint4 c0 = ep0_7 & 0x7Fu;
    uint4 c1 = ep1_7 & 0x7Fu;
    uint p0 = p0_in & 1u;
    uint p1 = p1_in & 1u;
    if (idx[0] >= 8u) {
        uint4 tc = c0; c0 = c1; c1 = tc;
        uint tp = p0; p0 = p1; p1 = tp;
        [unroll]
        for (uint i = 0u; i < 16u; ++i) {
            idx[i] = 15u - (idx[i] & 0xFu);
        }
    }
    uint w0 = (1u << 6u)
        | (c0.r << 7u)
        | (c1.r << 14u)
        | (c0.g << 21u)
        | ((c1.g & 0x0Fu) << 28u);
    uint w1 = ((c1.g >> 4u) & 0x07u)
        | (c0.b << 3u)
        | (c1.b << 10u)
        | (c0.a << 17u)
        | (c1.a << 24u)
        | (p0 << 31u);
    uint w2 = p1
        | ((idx[0] & 0x07u) << 1u)
        | ((idx[1] & 0x0Fu) << 4u)
        | ((idx[2] & 0x0Fu) << 8u)
        | ((idx[3] & 0x0Fu) << 12u)
        | ((idx[4] & 0x0Fu) << 16u)
        | ((idx[5] & 0x0Fu) << 20u)
        | ((idx[6] & 0x0Fu) << 24u)
        | ((idx[7] & 0x0Fu) << 28u);
    uint w3 = ((idx[8] & 0x0Fu) << 0u)
        | ((idx[9] & 0x0Fu) << 4u)
        | ((idx[10] & 0x0Fu) << 8u)
        | ((idx[11] & 0x0Fu) << 12u)
        | ((idx[12] & 0x0Fu) << 16u)
        | ((idx[13] & 0x0Fu) << 20u)
        | ((idx[14] & 0x0Fu) << 24u)
        | ((idx[15] & 0x0Fu) << 28u);
    return uint4(w0, w1, w2, w3);
}

[numthreads(8, 8, 1)]
void encode_bc7_mode6(uint3 gid : SV_DispatchThreadID) {
    if (gid.x >= blocks_x || gid.y >= blocks_y) return;

    static const uint w4[16] = {
        0u, 4u, 9u, 13u, 17u, 21u, 26u, 30u,
        34u, 38u, 43u, 47u, 51u, 55u, 60u, 64u
    };

    float4 pixels[16];
    float4 bmin = float4(255.0f, 255.0f, 255.0f, 255.0f);
    float4 bmax = float4(0.0f, 0.0f, 0.0f, 0.0f);
    float4 mean = float4(0.0f, 0.0f, 0.0f, 0.0f);

    uint base_x = gid.x * 4u;
    uint base_y = gid.y * 4u;
    for (uint py = 0u; py < 4u; ++py) {
        uint sy = min(base_y + py, mip_h - 1u);
        for (uint px = 0u; px < 4u; ++px) {
            uint sx = min(base_x + px, mip_w - 1u);
            float4 c = round(bc7_src.Load(int3((int)sx, (int)sy, 0)) * 255.0f);
            uint i = py * 4u + px;
            pixels[i] = c;
            bmin = min(bmin, c);
            bmax = max(bmax, c);
            mean += c;
        }
    }
    mean *= (1.0f / 16.0f);

    float4 ep0 = bmin;
    float4 ep1 = bmax;
    float4 span = bmax - bmin;
    if (dot(span, span) > 1e-4f) {
        float4 axis = normalize(span);
        for (uint iter = 0u; iter < 4u; ++iter) {
            float4 cov_v = float4(0.0f, 0.0f, 0.0f, 0.0f);
            for (uint i = 0u; i < 16u; ++i) {
                float4 d = pixels[i] - mean;
                cov_v += d * dot(d, axis);
            }
            float len2 = dot(cov_v, cov_v);
            if (len2 > 1e-8f) axis = cov_v * rsqrt(len2);
        }
        float min_t = 1e9f;
        float max_t = -1e9f;
        for (uint i = 0u; i < 16u; ++i) {
            float t = dot(pixels[i] - mean, axis);
            min_t = min(min_t, t);
            max_t = max(max_t, t);
        }
        ep0 = clamp(mean + axis * min_t, 0.0f, 255.0f);
        ep1 = clamp(mean + axis * max_t, 0.0f, 255.0f);

        for (uint pass_i = 0u; pass_i < 2u; ++pass_i) {
            float4 dir = ep1 - ep0;
            float dir_len2 = dot(dir, dir);
            if (dir_len2 <= 1e-4f) break;
            float a2 = 0.0f, b2 = 0.0f, ab = 0.0f;
            float4 at = float4(0.0f, 0.0f, 0.0f, 0.0f);
            float4 bt = float4(0.0f, 0.0f, 0.0f, 0.0f);
            for (uint i = 0u; i < 16u; ++i) {
                float t = clamp(dot(pixels[i] - ep0, dir) / dir_len2, 0.0f, 1.0f);
                uint idx_est = (uint)round(t * 15.0f);
                float wf = (float)w4[idx_est] * (1.0f / 64.0f);
                float omw = 1.0f - wf;
                a2 += omw * omw;
                b2 += wf * wf;
                ab += omw * wf;
                at += pixels[i] * omw;
                bt += pixels[i] * wf;
            }
            float det = a2 * b2 - ab * ab;
            if (det > 1e-5f) {
                float inv_det = 1.0f / det;
                ep0 = clamp((at * b2 - bt * ab) * inv_det, 0.0f, 255.0f);
                ep1 = clamp((bt * a2 - at * ab) * inv_det, 0.0f, 255.0f);
            }
        }
    }

    float best_err = 1e30f;
    uint4 best_c0 = uint4(0u, 0u, 0u, 0u);
    uint4 best_c1 = uint4(0u, 0u, 0u, 0u);
    uint best_p0 = 0u;
    uint best_p1 = 0u;
    uint best_idx[16] = { 0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u };

    for (uint combo = 0u; combo < 4u; ++combo) {
        uint p0 = combo & 1u;
        uint p1 = (combo >> 1u) & 1u;
        uint4 c0_7 = (uint4)clamp(round((ep0 - (float)p0) * 0.5f), 0.0f, 127.0f);
        uint4 c1_7 = (uint4)clamp(round((ep1 - (float)p1) * 0.5f), 0.0f, 127.0f);
        uint4 q0 = (c0_7 << 1u) | p0;
        uint4 q1 = (c1_7 << 1u) | p1;
        float4 q0f = (float4)q0;
        float4 q1f = (float4)q1;
        float4 qd = q1f - q0f;
        float qd_len2 = dot(qd, qd);

        uint cur_idx[16];
        float total_err = 0.0f;
        for (uint i = 0u; i < 16u; ++i) {
            uint est = 0u;
            if (qd_len2 > 1e-6f) {
                est = (uint)clamp(round(dot(pixels[i] - q0f, qd) / qd_len2 * 15.0f), 0.0f, 15.0f);
            }
            uint k_lo = (est > 0u) ? (est - 1u) : 0u;
            uint k_hi = min(15u, est + 1u);
            uint px_best_k = est;
            float px_best_err = 1e30f;
            for (uint k = k_lo; k <= k_hi; ++k) {
                uint w = w4[k];
                float4 dec = (float4)(((64u - w) * q0 + w * q1 + 32u) >> 6u);
                float4 diff = pixels[i] - dec;
                float err = dot(diff, diff);
                if (err < px_best_err) {
                    px_best_err = err;
                    px_best_k = k;
                }
            }
            cur_idx[i] = px_best_k;
            total_err += px_best_err;
        }
        if (total_err < best_err) {
            best_err = total_err;
            best_c0 = c0_7;
            best_c1 = c1_7;
            best_p0 = p0;
            best_p1 = p1;
            for (uint i = 0u; i < 16u; ++i) best_idx[i] = cur_idx[i];
        }
    }

    bc7_out[gid.xy] = pack_bc7_mode6(best_c0, best_c1, best_p0, best_p1, best_idx);
}
)";

struct alignas(16) ComputeParams4U {
    uint32_t a, b, c, d;
};

// HLSL port of `native-live2d/src/shader.wgsl` (exact Cubism premultiplied-alpha + mask + SSAA blit semantics).
static const char* kLive2DHlsl = R"(
cbuffer DrawUniforms : register(b0) {
    float4 u_transform;      // [sx, sy, tx, ty]
    float4 u_multiply_color; // rgba
    float4 u_screen_color;   // rgba
    float4 u_misc;           // x = opacity, y = has_mask, z = inverted_mask, w = uv_flip_y
};

Texture2D color_tex : register(t0);
Texture2D mask_tex  : register(t1);
SamplerState color_sampler : register(s0);
SamplerState mask_sampler  : register(s1);

struct VsIn {
    float2 pos : POSITION;
    float2 uv  : TEXCOORD0;
};

struct VsOut {
    float4 position : SV_POSITION;
    float2 uv       : TEXCOORD0;
    float2 mask_uv  : TEXCOORD1;
};

VsOut vs_main(VsIn input) {
    VsOut o;
    o.position = float4(
        input.pos.x * u_transform.x + u_transform.z,
        input.pos.y * u_transform.y + u_transform.w,
        0.0f,
        1.0f
    );
    o.uv = float2(input.uv.x, u_misc.w > 0.5f ? (1.0f - input.uv.y) : input.uv.y);
    o.mask_uv = float2(o.position.x * 0.5f + 0.5f, 0.5f - o.position.y * 0.5f);
    return o;
}

float4 ps_main(VsOut input) : SV_TARGET {
    float4 tex = color_tex.Sample(color_sampler, input.uv);
    float mask_a = 1.0f;
    if (u_misc.y > 0.5f) {
        mask_a = mask_tex.Sample(mask_sampler, input.mask_uv).r;
        if (u_misc.z > 0.5f) {
            mask_a = 1.0f - mask_a;
        }
    }
    float3 mult = tex.rgb * u_multiply_color.rgb;
    float3 scr  = mult + u_screen_color.rgb - mult * u_screen_color.rgb;
    float a = tex.a * u_misc.x * u_multiply_color.a * mask_a;
    return float4(scr * a, a);
}

float4 ps_mask(VsOut input) : SV_TARGET {
    float a = color_tex.Sample(color_sampler, input.uv).a;
    return float4(a, a, a, a);
}

VsOut vs_blit(uint vi : SV_VertexID) {
    float2 pos = (vi == 0) ? float2(-1.0f, -1.0f) : ((vi == 1) ? float2(3.0f, -1.0f) : float2(-1.0f, 3.0f));
    VsOut o;
    o.position = float4(pos, 0.0f, 1.0f);
    o.uv = float2(pos.x * 0.5f + 0.5f, 0.5f - pos.y * 0.5f);
    o.mask_uv = float2(0.0f, 0.0f);
    return o;
}

float4 ps_blit(VsOut input) : SV_TARGET {
    float4 c = color_tex.Sample(color_sampler, input.uv);
    return float4(c.rgb * u_misc.x, c.a * u_misc.x);
}
)";

struct alignas(16) DrawUniforms {
    float transform[4];
    float multiply_color[4];
    float screen_color[4];
    float misc[4];
};

struct Vertex2D {
    float px, py;
    float u, v;
};

struct LoadedTexture {
    uint32_t width = 0;
    uint32_t height = 0;
    uint64_t vram_bytes = 0;
    bool is_bc7 = false;
    ComPtr<ID3D11Texture2D> tex;
    ComPtr<ID3D11ShaderResourceView> srv;
};

static LRESULT CALLBACK overlay_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_NCHITTEST) return HTTRANSPARENT;
    return DefWindowProcW(hwnd, msg, wp, lp);
}

struct D3D11Live2DRenderer::Impl {
    bool com_inited = false;
    std::string adapter_desc;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> ctx;
    ComPtr<IDXGIFactory2> dxgi_factory;
    ComPtr<IDCompositionDevice> dcomp_device;
    ComPtr<IWICImagingFactory> wic;

    ComPtr<ID3D11VertexShader> vs_main;
    ComPtr<ID3D11PixelShader> ps_main;
    ComPtr<ID3D11PixelShader> ps_mask;
    ComPtr<ID3D11VertexShader> vs_blit;
    ComPtr<ID3D11PixelShader> ps_blit;
    ComPtr<ID3D11ComputeShader> cs_downsample;
    ComPtr<ID3D11ComputeShader> cs_bc7;
    ComPtr<ID3D11Buffer> cs_cbuffer;
    ComPtr<ID3D11InputLayout> input_layout;
    ComPtr<ID3D11Buffer> cbuffer;
    ComPtr<ID3D11Buffer> vbuffer;
    ComPtr<ID3D11Buffer> ibuffer;
    size_t vbuf_cap = 0;
    size_t ibuf_cap = 0;

    ComPtr<ID3D11SamplerState> color_sampler;
    ComPtr<ID3D11SamplerState> mask_sampler;
    ComPtr<ID3D11SamplerState> blit_sampler;
    ComPtr<ID3D11RasterizerState> rs_nocull;
    ComPtr<ID3D11RasterizerState> rs_backcull;
    ComPtr<ID3D11BlendState> blend_states[4]; // Normal, Add, Multiply, Screen
    ComPtr<ID3D11BlendState> blend_mask;
    ComPtr<ID3D11BlendState> blend_opaque;

    ComPtr<ID3D11Texture2D> white_tex;
    ComPtr<ID3D11ShaderResourceView> white_srv;

    std::vector<LoadedTexture> textures;
    std::vector<int> hidden_drawables;
    std::string cache_root;

    // Background atomic write-behind queue for AICSBC71 disk cache
    struct CacheWriteJob {
        std::string path;
        uint32_t width;
        uint32_t height;
        uint8_t mip_count;
        uint8_t format; // 0 = RGBA8, 1 = BC7
        std::vector<uint8_t> payload;
    };
    std::mutex cache_mtx;
    std::condition_variable cache_cv;
    std::queue<CacheWriteJob> cache_queue;
    std::thread cache_thread;
    bool cache_stop = false;
    bool cache_thread_started = false;
    std::atomic<uint64_t> cache_write_seq{ 0 };

    // Small reusable GPU target for per-pixel alpha mask readback (64x96 = 24 KiB)
    uint32_t alpha_grid_w = 0, alpha_grid_h = 0;
    ComPtr<ID3D11Texture2D> alpha_rt_tex;
    ComPtr<ID3D11RenderTargetView> alpha_rtv;
    ComPtr<ID3D11Texture2D> alpha_staging;

    void start_cache_writer() {
        if (cache_thread_started) return;
        cache_thread_started = true;
        cache_stop = false;
        cache_thread = std::thread([this]() {
            while (true) {
                CacheWriteJob job;
                {
                    std::unique_lock<std::mutex> lk(cache_mtx);
                    cache_cv.wait(lk, [&]() { return cache_stop || !cache_queue.empty(); });
                    if (cache_stop && cache_queue.empty()) break;
                    job = std::move(cache_queue.front());
                    cache_queue.pop();
                }
                std::error_code ec;
                fs::path dst(utf8_to_wstring(job.path));
                fs::create_directories(dst.parent_path(), ec);
                uint64_t seq = cache_write_seq.fetch_add(1) + 1;
                fs::path tmp = dst;
                tmp += L"." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(seq) + L".tmp";
                {
                    std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
                    if (!out) continue;
                    uint8_t hdr[24] = { 'A','I','C','S','B','C','7','1' };
                    std::memcpy(hdr + 8, &job.width, 4);
                    std::memcpy(hdr + 12, &job.height, 4);
                    hdr[16] = job.mip_count;
                    hdr[17] = job.format;
                    out.write(reinterpret_cast<const char*>(hdr), 24);
                    out.write(reinterpret_cast<const char*>(job.payload.data()), (std::streamsize)job.payload.size());
                    if (!out.good()) {
                        out.close();
                        fs::remove(tmp, ec);
                        continue;
                    }
                }
                if (!MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                    fs::remove(tmp, ec);
                }
            }
        });
    }

    void stop_cache_writer() {
        if (!cache_thread_started) return;
        {
            std::lock_guard<std::mutex> lk(cache_mtx);
            cache_stop = true;
        }
        cache_cv.notify_all();
        if (cache_thread.joinable()) cache_thread.join();
        cache_thread_started = false;
    }

    void enqueue_cache_write(CacheWriteJob&& job) {
        if (job.path.empty() || job.payload.empty() || job.payload.size() > 384ULL * 1024 * 1024) return;
        start_cache_writer();
        std::lock_guard<std::mutex> lk(cache_mtx);
        if (cache_queue.size() < 16) {
            cache_queue.push(std::move(job));
            cache_cv.notify_one();
        }
    }

    // 2x supersampled offscreen color + R8 mask target
    uint32_t ss_w = 0, ss_h = 0;
    ComPtr<ID3D11Texture2D> ss_color_tex;
    ComPtr<ID3D11RenderTargetView> ss_color_rtv;
    ComPtr<ID3D11ShaderResourceView> ss_color_srv;
    ComPtr<ID3D11Texture2D> mask_tex;
    ComPtr<ID3D11RenderTargetView> mask_rtv;
    ComPtr<ID3D11ShaderResourceView> mask_srv;

    // DirectComposition transparent overlay
    HWND overlay_hwnd = nullptr;
    uint32_t swap_w = 0, swap_h = 0;
    ComPtr<IDXGISwapChain1> swapchain;
    ComPtr<ID3D11RenderTargetView> swap_rtv;
    ComPtr<IDCompositionTarget> dcomp_target;
    ComPtr<IDCompositionVisual> dcomp_visual;
    bool overlay_visible = false;

    std::vector<l2d_drawable_frame> frame_scratch;
    std::vector<int> order_scratch;
    std::vector<Vertex2D> vert_scratch;

    bool ensure_offscreen_targets(uint32_t target_w, uint32_t target_h) {
        uint32_t want_w = std::min(4096u, std::max(64u, target_w * 2u));
        uint32_t want_h = std::min(4096u, std::max(64u, target_h * 2u));
        if (ss_w == want_w && ss_h == want_h && ss_color_tex && mask_tex) return true;

        ss_color_tex.Reset(); ss_color_rtv.Reset(); ss_color_srv.Reset();
        mask_tex.Reset(); mask_rtv.Reset(); mask_srv.Reset();

        D3D11_TEXTURE2D_DESC cd{};
        cd.Width = want_w; cd.Height = want_h; cd.MipLevels = 1; cd.ArraySize = 1;
        cd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        cd.SampleDesc.Count = 1;
        cd.Usage = D3D11_USAGE_DEFAULT;
        cd.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(device->CreateTexture2D(&cd, nullptr, &ss_color_tex))) return false;
        if (FAILED(device->CreateRenderTargetView(ss_color_tex.Get(), nullptr, &ss_color_rtv))) return false;
        if (FAILED(device->CreateShaderResourceView(ss_color_tex.Get(), nullptr, &ss_color_srv))) return false;

        D3D11_TEXTURE2D_DESC md{};
        md.Width = want_w; md.Height = want_h; md.MipLevels = 1; md.ArraySize = 1;
        md.Format = DXGI_FORMAT_R8_UNORM;
        md.SampleDesc.Count = 1;
        md.Usage = D3D11_USAGE_DEFAULT;
        md.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        if (FAILED(device->CreateTexture2D(&md, nullptr, &mask_tex))) return false;
        if (FAILED(device->CreateRenderTargetView(mask_tex.Get(), nullptr, &mask_rtv))) return false;
        if (FAILED(device->CreateShaderResourceView(mask_tex.Get(), nullptr, &mask_srv))) return false;

        ss_w = want_w;
        ss_h = want_h;
        return true;
    }

    bool ensure_dynamic_buffers(size_t vcount, size_t icount) {
        if (vcount > vbuf_cap) {
            vbuf_cap = std::max(vcount, std::max<size_t>(4096, vbuf_cap * 2));
            vbuffer.Reset();
            D3D11_BUFFER_DESC bd{};
            bd.ByteWidth = (UINT)(vbuf_cap * sizeof(Vertex2D));
            bd.Usage = D3D11_USAGE_DYNAMIC;
            bd.BindFlags = D3D11_BIND_VERTEX_BUFFER;
            bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
            if (FAILED(device->CreateBuffer(&bd, nullptr, &vbuffer))) return false;
        }
        if (icount > ibuf_cap) {
            ibuf_cap = std::max(icount, std::max<size_t>(8192, ibuf_cap * 2));
            ibuffer.Reset();
            D3D11_BUFFER_DESC bd{};
            bd.ByteWidth = (UINT)(ibuf_cap * sizeof(uint16_t));
            bd.Usage = D3D11_USAGE_DYNAMIC;
            bd.BindFlags = D3D11_BIND_INDEX_BUFFER;
            bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
            if (FAILED(device->CreateBuffer(&bd, nullptr, &ibuffer))) return false;
        }
        return true;
    }

    void update_uniforms(const DrawUniforms& u) {
        D3D11_MAPPED_SUBRESOURCE ms{};
        if (SUCCEEDED(ctx->Map(cbuffer.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &ms))) {
            std::memcpy(ms.pData, &u, sizeof(u));
            ctx->Unmap(cbuffer.Get(), 0);
        }
    }

    void draw_single_mesh(l2d_model* model, int idx) {
        int vc = l2d_model_drawable_vertex_count(model, idx);
        int ic = l2d_model_drawable_index_count(model, idx);
        if (vc <= 0 || ic <= 0) return;
        const float* pos = l2d_model_drawable_positions(model, idx);
        const float* uvs = l2d_model_drawable_uvs(model, idx);
        const uint16_t* inds = l2d_model_drawable_indices(model, idx);
        if (!pos || !uvs || !inds) return;

        if (!ensure_dynamic_buffers((size_t)vc, (size_t)ic)) return;
        vert_scratch.resize((size_t)vc);
        for (int v = 0; v < vc; ++v) {
            vert_scratch[(size_t)v] = { pos[v * 2], pos[v * 2 + 1], uvs[v * 2], uvs[v * 2 + 1] };
        }
        D3D11_MAPPED_SUBRESOURCE msv{}, msi{};
        if (SUCCEEDED(ctx->Map(vbuffer.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &msv))) {
            std::memcpy(msv.pData, vert_scratch.data(), (size_t)vc * sizeof(Vertex2D));
            ctx->Unmap(vbuffer.Get(), 0);
        }
        if (SUCCEEDED(ctx->Map(ibuffer.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &msi))) {
            std::memcpy(msi.pData, inds, (size_t)ic * sizeof(uint16_t));
            ctx->Unmap(ibuffer.Get(), 0);
        }
        UINT stride = sizeof(Vertex2D), offset = 0;
        ID3D11Buffer* vb = vbuffer.Get();
        ctx->IASetVertexBuffers(0, 1, &vb, &stride, &offset);
        ctx->IASetIndexBuffer(ibuffer.Get(), DXGI_FORMAT_R16_UINT, 0);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->DrawIndexed((UINT)ic, 0, 0);
    }

    bool render_model_into_rtv(
        l2d_model* model,
        ID3D11RenderTargetView* final_rtv,
        uint32_t out_w,
        uint32_t out_h,
        const float transform[4],
        float opacity_mul,
        L2dRenderStats& stats
    ) {
        if (!model || !final_rtv || out_w == 0 || out_h == 0) return false;
        if (!ensure_offscreen_targets(out_w, out_h)) return false;

        auto t0 = std::chrono::steady_clock::now();
        int count = l2d_model_drawable_count(model);
        if (count <= 0) return false;

        frame_scratch.resize((size_t)count);
        l2d_model_drawable_frame(model, frame_scratch.data(), (size_t)count);
        order_scratch.resize((size_t)count);
        std::iota(order_scratch.begin(), order_scratch.end(), 0);
        std::stable_sort(order_scratch.begin(), order_scratch.end(), [&](int a, int b) {
            return frame_scratch[(size_t)a].render_order < frame_scratch[(size_t)b].render_order;
        });

        // Clear 2x supersample color target to transparent black
        const float clear_zero[4] = { 0.0f, 0.0f, 0.0f, 0.0f };
        ctx->ClearRenderTargetView(ss_color_rtv.Get(), clear_zero);

        D3D11_VIEWPORT vp_ss{ 0.0f, 0.0f, (float)ss_w, (float)ss_h, 0.0f, 1.0f };
        ctx->RSSetViewports(1, &vp_ss);
        ctx->IASetInputLayout(input_layout.Get());
        ctx->VSSetShader(vs_main.Get(), nullptr, 0);
        ID3D11Buffer* cb = cbuffer.Get();
        ctx->VSSetConstantBuffers(0, 1, &cb);
        ctx->PSSetConstantBuffers(0, 1, &cb);
        ID3D11SamplerState* samplers[2] = { color_sampler.Get(), mask_sampler.Get() };
        ctx->PSSetSamplers(0, 2, samplers);

        std::vector<int> cached_masks;
        uint32_t draw_calls = 0;
        uint32_t mask_passes = 0;
        uint32_t total_verts = 0;
        const float blend_factor[4] = { 0, 0, 0, 0 };

        for (int idx : order_scratch) {
            if (!hidden_drawables.empty() &&
                std::find(hidden_drawables.begin(), hidden_drawables.end(), idx) != hidden_drawables.end()) {
                continue;
            }
            const auto& f = frame_scratch[(size_t)idx];
            if (!f.visible || f.opacity <= 0.001f) continue;
            int ic = l2d_model_drawable_index_count(model, idx);
            if (ic <= 0) continue;

            int tex_idx = l2d_model_drawable_texture_index(model, idx);
            ID3D11ShaderResourceView* color_srv = (tex_idx >= 0 && (size_t)tex_idx < textures.size())
                ? textures[(size_t)tex_idx].srv.Get()
                : white_srv.Get();

            int mcnt = l2d_model_drawable_mask_count(model, idx);
            const int* masks = l2d_model_drawable_masks(model, idx);
            bool has_mask = (mcnt > 0 && masks != nullptr);
            if (has_mask) {
                bool same_masks = (cached_masks.size() == (size_t)mcnt) &&
                    std::equal(cached_masks.begin(), cached_masks.end(), masks);
                if (!same_masks) {
                    cached_masks.assign(masks, masks + mcnt);
                    // Unbind mask_srv before using mask_rtv as render target
                    ID3D11ShaderResourceView* null_srvs[2] = { nullptr, nullptr };
                    ctx->PSSetShaderResources(0, 2, null_srvs);
                    ID3D11RenderTargetView* m_rtv = mask_rtv.Get();
                    ctx->OMSetRenderTargets(1, &m_rtv, nullptr);
                    ctx->ClearRenderTargetView(m_rtv, clear_zero);
                    ctx->PSSetShader(ps_mask.Get(), nullptr, 0);
                    ctx->OMSetBlendState(blend_mask.Get(), blend_factor, 0xFFFFFFFF);
                    ctx->RSSetState(rs_nocull.Get());

                    for (int m = 0; m < mcnt; ++m) {
                        int midx = masks[m];
                        if (midx < 0 || midx >= count) continue;
                        int mtex = l2d_model_drawable_texture_index(model, midx);
                        ID3D11ShaderResourceView* msrv = (mtex >= 0 && (size_t)mtex < textures.size())
                            ? textures[(size_t)mtex].srv.Get()
                            : white_srv.Get();
                        ctx->PSSetShaderResources(0, 1, &msrv);
                        DrawUniforms mu{};
                        std::memcpy(mu.transform, transform, sizeof(mu.transform));
                        mu.multiply_color[0] = mu.multiply_color[1] = mu.multiply_color[2] = mu.multiply_color[3] = 1.0f;
                        mu.misc[0] = 1.0f; mu.misc[3] = 1.0f;
                        update_uniforms(mu);
                        draw_single_mesh(model, midx);
                    }
                    mask_passes++;
                }
            }

            ID3D11RenderTargetView* c_rtv = ss_color_rtv.Get();
            ctx->OMSetRenderTargets(1, &c_rtv, nullptr);
            ID3D11ShaderResourceView* srvs[2] = { color_srv, has_mask ? mask_srv.Get() : white_srv.Get() };
            ctx->PSSetShaderResources(0, 2, srvs);
            ctx->PSSetShader(ps_main.Get(), nullptr, 0);

            int cblend = l2d_model_drawable_color_blend(model, idx);
            int bslot = (cblend >= 0 && cblend <= 3) ? cblend : 0;
            ctx->OMSetBlendState(blend_states[bslot].Get(), blend_factor, 0xFFFFFFFF);
            ctx->RSSetState(l2d_model_drawable_culling(model, idx) ? rs_backcull.Get() : rs_nocull.Get());

            DrawUniforms u{};
            std::memcpy(u.transform, transform, sizeof(u.transform));
            std::memcpy(u.multiply_color, f.multiply_color, sizeof(u.multiply_color));
            std::memcpy(u.screen_color, f.screen_color, sizeof(u.screen_color));
            u.misc[0] = f.opacity;
            u.misc[1] = has_mask ? 1.0f : 0.0f;
            u.misc[2] = (has_mask && l2d_model_drawable_inverted_mask(model, idx)) ? 1.0f : 0.0f;
            u.misc[3] = 1.0f; // flip V for Cubism -> D3D11
            update_uniforms(u);

            draw_single_mesh(model, idx);
            draw_calls++;
            total_verts += (uint32_t)l2d_model_drawable_vertex_count(model, idx);
        }

        // Unbind SRVs before downsampling ss_color_tex -> final_rtv
        ID3D11ShaderResourceView* null_srvs[2] = { nullptr, nullptr };
        ctx->PSSetShaderResources(0, 2, null_srvs);

        // Fullscreen 2x SSAA downsample blit to final_rtv
        D3D11_VIEWPORT vp_out{ 0.0f, 0.0f, (float)out_w, (float)out_h, 0.0f, 1.0f };
        ctx->RSSetViewports(1, &vp_out);
        ctx->OMSetRenderTargets(1, &final_rtv, nullptr);
        ctx->ClearRenderTargetView(final_rtv, clear_zero);
        ctx->IASetInputLayout(nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->VSSetShader(vs_blit.Get(), nullptr, 0);
        ctx->PSSetShader(ps_blit.Get(), nullptr, 0);
        ID3D11ShaderResourceView* ss_srv_raw = ss_color_srv.Get();
        ctx->PSSetShaderResources(0, 1, &ss_srv_raw);
        ID3D11SamplerState* bs_raw = blit_sampler.Get();
        ctx->PSSetSamplers(0, 1, &bs_raw);
        ctx->OMSetBlendState(blend_opaque.Get(), blend_factor, 0xFFFFFFFF);
        ctx->RSSetState(rs_nocull.Get());

        DrawUniforms bu{};
        bu.misc[0] = std::clamp(opacity_mul, 0.0f, 1.0f);
        update_uniforms(bu);
        ctx->Draw(3, 0);

        ctx->PSSetShaderResources(0, 2, null_srvs);

        auto t1 = std::chrono::steady_clock::now();
        stats.width = out_w;
        stats.height = out_h;
        stats.draw_calls = draw_calls;
        stats.mask_passes = mask_passes;
        stats.total_vertices = total_verts;
        stats.render_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();
        stats.vram_estimate_bytes = vram_total();
        return true;
    }

    uint64_t vram_total() const {
        uint64_t total = 0;
        for (const auto& t : textures) total += t.vram_bytes;
        if (ss_color_tex) total += (uint64_t)ss_w * ss_h * 4;
        if (mask_tex) total += (uint64_t)ss_w * ss_h;
        if (swapchain) total += (uint64_t)swap_w * swap_h * 4 * 2;
        return total;
    }
};

D3D11Live2DRenderer::D3D11Live2DRenderer() : impl_(new Impl()) {}
D3D11Live2DRenderer::~D3D11Live2DRenderer() { shutdown(); delete impl_; impl_ = nullptr; }

bool D3D11Live2DRenderer::initialize(std::string& out_error) {
    if (SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        impl_->com_inited = true;
    }
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&impl_->wic)))) {
        out_error = "CoCreateInstance(WICImagingFactory) failed";
        return false;
    }

    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    UINT flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    HRESULT hr = D3D11CreateDevice(
        nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, flags,
        levels, 2, D3D11_SDK_VERSION,
        &impl_->device, nullptr, &impl_->ctx
    );
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(
            nullptr, D3D_DRIVER_TYPE_WARP, nullptr, flags,
            levels, 2, D3D11_SDK_VERSION,
            &impl_->device, nullptr, &impl_->ctx
        );
    }
    if (FAILED(hr)) {
        out_error = "D3D11CreateDevice failed";
        return false;
    }

    ComPtr<IDXGIDevice> dxgi_dev;
    if (SUCCEEDED(impl_->device.As(&dxgi_dev))) {
        ComPtr<IDXGIAdapter> adapter;
        if (SUCCEEDED(dxgi_dev->GetAdapter(&adapter))) {
            DXGI_ADAPTER_DESC desc{};
            if (SUCCEEDED(adapter->GetDesc(&desc))) {
                impl_->adapter_desc = wstring_to_utf8(desc.Description);
            }
            adapter->GetParent(IID_PPV_ARGS(&impl_->dxgi_factory));
        }
        DCompositionCreateDevice(dxgi_dev.Get(), IID_PPV_ARGS(&impl_->dcomp_device));
    }

    auto compile = [&](const char* entry, const char* target, ComPtr<ID3DBlob>& blob) -> bool {
        ComPtr<ID3DBlob> err;
        HRESULT chr = D3DCompile(kLive2DHlsl, std::strlen(kLive2DHlsl), "live2d.hlsl", nullptr, nullptr,
                                 entry, target, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &blob, &err);
        if (FAILED(chr)) {
            if (err) out_error = std::string((const char*)err->GetBufferPointer(), err->GetBufferSize());
            else out_error = std::string("D3DCompile failed for ") + entry;
            return false;
        }
        return true;
    };

    ComPtr<ID3DBlob> b_vs, b_ps, b_pm, b_vb, b_pb, b_cs_ds, b_cs_bc7;
    if (!compile("vs_main", "vs_5_0", b_vs)) return false;
    if (!compile("ps_main", "ps_5_0", b_ps)) return false;
    if (!compile("ps_mask", "ps_5_0", b_pm)) return false;
    if (!compile("vs_blit", "vs_5_0", b_vb)) return false;
    if (!compile("ps_blit", "ps_5_0", b_pb)) return false;

    auto compile_cs = [&](const char* entry, ComPtr<ID3DBlob>& blob) -> bool {
        ComPtr<ID3DBlob> err;
        HRESULT chr = D3DCompile(kTextureComputeHlsl, std::strlen(kTextureComputeHlsl), "texture_compute.hlsl", nullptr, nullptr,
                                 entry, "cs_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &blob, &err);
        if (FAILED(chr)) {
            if (err) out_error = std::string((const char*)err->GetBufferPointer(), err->GetBufferSize());
            else out_error = std::string("D3DCompile(CS) failed for ") + entry;
            return false;
        }
        return true;
    };
    if (!compile_cs("downsample_mip", b_cs_ds)) return false;
    if (!compile_cs("encode_bc7_mode6", b_cs_bc7)) return false;

    if (FAILED(impl_->device->CreateVertexShader(b_vs->GetBufferPointer(), b_vs->GetBufferSize(), nullptr, &impl_->vs_main)) ||
        FAILED(impl_->device->CreatePixelShader(b_ps->GetBufferPointer(), b_ps->GetBufferSize(), nullptr, &impl_->ps_main)) ||
        FAILED(impl_->device->CreatePixelShader(b_pm->GetBufferPointer(), b_pm->GetBufferSize(), nullptr, &impl_->ps_mask)) ||
        FAILED(impl_->device->CreateVertexShader(b_vb->GetBufferPointer(), b_vb->GetBufferSize(), nullptr, &impl_->vs_blit)) ||
        FAILED(impl_->device->CreatePixelShader(b_pb->GetBufferPointer(), b_pb->GetBufferSize(), nullptr, &impl_->ps_blit)) ||
        FAILED(impl_->device->CreateComputeShader(b_cs_ds->GetBufferPointer(), b_cs_ds->GetBufferSize(), nullptr, &impl_->cs_downsample)) ||
        FAILED(impl_->device->CreateComputeShader(b_cs_bc7->GetBufferPointer(), b_cs_bc7->GetBufferSize(), nullptr, &impl_->cs_bc7))) {
        out_error = "CreateShader failed";
        return false;
    }

    D3D11_BUFFER_DESC cscb{};
    cscb.ByteWidth = sizeof(ComputeParams4U);
    cscb.Usage = D3D11_USAGE_DYNAMIC;
    cscb.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cscb.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    if (FAILED(impl_->device->CreateBuffer(&cscb, nullptr, &impl_->cs_cbuffer))) {
        out_error = "CreateBuffer(cs_cbuffer) failed";
        return false;
    }

    D3D11_INPUT_ELEMENT_DESC ied[] = {
        { "POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 8, D3D11_INPUT_PER_VERTEX_DATA, 0 },
    };
    if (FAILED(impl_->device->CreateInputLayout(ied, 2, b_vs->GetBufferPointer(), b_vs->GetBufferSize(), &impl_->input_layout))) {
        out_error = "CreateInputLayout failed";
        return false;
    }

    D3D11_BUFFER_DESC cbd{};
    cbd.ByteWidth = sizeof(DrawUniforms);
    cbd.Usage = D3D11_USAGE_DYNAMIC;
    cbd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cbd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    if (FAILED(impl_->device->CreateBuffer(&cbd, nullptr, &impl_->cbuffer))) {
        out_error = "CreateBuffer(cbuffer) failed";
        return false;
    }

    // Samplers: anisotropic trilinear mipmap for color atlases, linear clamp for mask & blit
    D3D11_SAMPLER_DESC sd{};
    sd.Filter = D3D11_FILTER_ANISOTROPIC;
    sd.MaxAnisotropy = 8;
    sd.AddressU = sd.AddressV = sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    sd.MaxLOD = D3D11_FLOAT32_MAX;
    impl_->device->CreateSamplerState(&sd, &impl_->color_sampler);

    D3D11_SAMPLER_DESC msd{};
    msd.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
    msd.AddressU = msd.AddressV = msd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    msd.MaxLOD = 0.0f;
    impl_->device->CreateSamplerState(&msd, &impl_->mask_sampler);
    impl_->device->CreateSamplerState(&msd, &impl_->blit_sampler);

    D3D11_RASTERIZER_DESC rd{};
    rd.FillMode = D3D11_FILL_SOLID;
    rd.CullMode = D3D11_CULL_NONE;
    rd.FrontCounterClockwise = TRUE;
    impl_->device->CreateRasterizerState(&rd, &impl_->rs_nocull);
    rd.CullMode = D3D11_CULL_BACK;
    impl_->device->CreateRasterizerState(&rd, &impl_->rs_backcull);

    auto make_blend = [&](D3D11_BLEND sc, D3D11_BLEND dc, D3D11_BLEND sa, D3D11_BLEND da, ComPtr<ID3D11BlendState>& out_bs) {
        D3D11_BLEND_DESC bd{};
        bd.RenderTarget[0].BlendEnable = TRUE;
        bd.RenderTarget[0].SrcBlend = sc;
        bd.RenderTarget[0].DestBlend = dc;
        bd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
        bd.RenderTarget[0].SrcBlendAlpha = sa;
        bd.RenderTarget[0].DestBlendAlpha = da;
        bd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        impl_->device->CreateBlendState(&bd, &out_bs);
    };
    // Exact Cubism premultiplied-alpha blend modes:
    make_blend(D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, impl_->blend_states[0]); // Normal
    make_blend(D3D11_BLEND_ONE, D3D11_BLEND_ONE,           D3D11_BLEND_ZERO, D3D11_BLEND_ONE,          impl_->blend_states[1]); // Add
    make_blend(D3D11_BLEND_DEST_COLOR, D3D11_BLEND_INV_SRC_ALPHA, D3D11_BLEND_ZERO, D3D11_BLEND_ONE,   impl_->blend_states[2]); // Multiply
    make_blend(D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_COLOR, D3D11_BLEND_ZERO, D3D11_BLEND_ONE,          impl_->blend_states[3]); // Screen
    make_blend(D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, D3D11_BLEND_ONE, D3D11_BLEND_INV_SRC_ALPHA, impl_->blend_mask);

    D3D11_BLEND_DESC obd{};
    obd.RenderTarget[0].BlendEnable = FALSE;
    obd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    impl_->device->CreateBlendState(&obd, &impl_->blend_opaque);

    // 1x1 white fallback mask texture
    uint32_t white_px = 0xFFFFFFFFu;
    D3D11_TEXTURE2D_DESC wtd{};
    wtd.Width = 1; wtd.Height = 1; wtd.MipLevels = 1; wtd.ArraySize = 1;
    wtd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    wtd.SampleDesc.Count = 1;
    wtd.Usage = D3D11_USAGE_IMMUTABLE;
    wtd.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    D3D11_SUBRESOURCE_DATA wsd{ &white_px, 4, 0 };
    impl_->device->CreateTexture2D(&wtd, &wsd, &impl_->white_tex);
    impl_->device->CreateShaderResourceView(impl_->white_tex.Get(), nullptr, &impl_->white_srv);

    return true;
}

void D3D11Live2DRenderer::shutdown() {
    if (!impl_) return;
    impl_->stop_cache_writer();
    release_model_resources();
    impl_->alpha_staging.Reset();
    impl_->alpha_rtv.Reset();
    impl_->alpha_rt_tex.Reset();
    hide_overlay();
    if (impl_->overlay_hwnd) {
        DestroyWindow(impl_->overlay_hwnd);
        impl_->overlay_hwnd = nullptr;
    }
    impl_->dcomp_visual.Reset();
    impl_->dcomp_target.Reset();
    impl_->swap_rtv.Reset();
    impl_->swapchain.Reset();
    impl_->dcomp_device.Reset();
    impl_->dxgi_factory.Reset();
    impl_->ctx.Reset();
    impl_->device.Reset();
    impl_->wic.Reset();
    if (impl_->com_inited) {
        CoUninitialize();
        impl_->com_inited = false;
    }
}

std::string D3D11Live2DRenderer::adapter_name() const {
    return impl_ ? impl_->adapter_desc : std::string();
}

std::string D3D11Live2DRenderer::texture_format_name() const {
    if (!impl_ || impl_->textures.empty()) return "NONE";
    for (const auto& t : impl_->textures) {
        if (!t.is_bc7) return "RGBA8_UNORM";
    }
    return "BC7_UNORM";
}

void D3D11Live2DRenderer::set_hidden_drawables(const std::vector<int>& hidden_ids) {
    if (impl_) impl_->hidden_drawables = hidden_ids;
}

void D3D11Live2DRenderer::set_cache_root(const std::string& cache_root) {
    if (!impl_) return;
    impl_->cache_root = cache_root;
    if (!cache_root.empty()) {
        std::error_code ec;
        fs::path root(utf8_to_wstring(cache_root));
        if (fs::exists(root, ec) && fs::is_directory(root, ec)) {
            for (const auto& entry : fs::directory_iterator(root, ec)) {
                if (entry.path().extension() == L".tmp") {
                    fs::remove(entry.path(), ec);
                }
            }
        }
    }
}

static std::string compute_bc7_cache_path(
    const std::string& cache_root,
    const std::string& src_path,
    uint32_t div,
    bool supports_bc7
) {
    if (cache_root.empty()) return {};
    WIN32_FILE_ATTRIBUTE_DATA fad{};
    std::wstring wp = utf8_to_wstring(src_path);
    if (!GetFileAttributesExW(wp.c_str(), GetFileExInfoStandard, &fad)) return {};
    uint64_t fsize = ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
    uint64_t mtime = ((uint64_t)fad.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)fad.ftLastWriteTime.dwLowDateTime;

    BCRYPT_ALG_HANDLE h_alg = nullptr;
    BCRYPT_HASH_HANDLE h_hash = nullptr;
    uint8_t digest[32]{};
    bool ok = false;
    if (BCryptOpenAlgorithmProvider(&h_alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) == 0) {
        if (BCryptCreateHash(h_alg, &h_hash, nullptr, 0, nullptr, 0, 0) == 0) {
            uint8_t bc7_b = supports_bc7 ? 1 : 0;
            if (BCryptHashData(h_hash, (PUCHAR)src_path.data(), (ULONG)src_path.size(), 0) == 0 &&
                BCryptHashData(h_hash, (PUCHAR)&fsize, sizeof(fsize), 0) == 0 &&
                BCryptHashData(h_hash, (PUCHAR)&mtime, sizeof(mtime), 0) == 0 &&
                BCryptHashData(h_hash, (PUCHAR)&div, sizeof(div), 0) == 0 &&
                BCryptHashData(h_hash, (PUCHAR)&bc7_b, 1, 0) == 0 &&
                BCryptFinishHash(h_hash, digest, sizeof(digest), 0) == 0) {
                ok = true;
            }
            BCryptDestroyHash(h_hash);
        }
        BCryptCloseAlgorithmProvider(h_alg, 0);
    }
    if (!ok) return {};
    static const char kHex[] = "0123456789abcdef";
    std::string hex(64, '0');
    for (int i = 0; i < 32; ++i) {
        hex[i * 2] = kHex[(digest[i] >> 4) & 0xF];
        hex[i * 2 + 1] = kHex[digest[i] & 0xF];
    }
    return (fs::path(utf8_to_wstring(cache_root)) / utf8_to_wstring(hex + ".bc7m")).string();
}

static uint64_t expected_mip_payload_bytes(uint32_t w, uint32_t h, uint32_t mip_count, bool is_bc7) {
    uint64_t total = 0;
    uint32_t mw = w, mh = h;
    for (uint32_t lvl = 0; lvl < mip_count; ++lvl) {
        if (is_bc7) {
            uint32_t bx = std::max(1u, (mw + 3u) / 4u);
            uint32_t by = std::max(1u, (mh + 3u) / 4u);
            total += (uint64_t)bx * by * 16u;
        } else {
            total += (uint64_t)mw * mh * 4u;
        }
        mw = std::max(1u, mw >> 1u);
        mh = std::max(1u, mh >> 1u);
    }
    return total;
}

static bool try_load_cached_bc7_texture(
    ID3D11Device* device,
    const std::string& cache_path,
    bool supports_bc7,
    LoadedTexture& out_lt
) {
    if (cache_path.empty()) return false;
    std::ifstream in(utf8_to_wstring(cache_path), std::ios::binary | std::ios::ate);
    if (!in) return false;
    auto sz = in.tellg();
    if (sz < 24 || sz > 384LL * 1024 * 1024) return false;
    in.seekg(0, std::ios::beg);

    uint8_t hdr[24]{};
    if (!in.read(reinterpret_cast<char*>(hdr), 24)) return false;
    if (std::memcmp(hdr, "AICSBC71", 8) != 0) return false;

    uint32_t w = 0, h = 0;
    std::memcpy(&w, hdr + 8, 4);
    std::memcpy(&h, hdr + 12, 4);
    uint32_t mip_count = hdr[16];
    uint8_t fmt = hdr[17];
    if (w == 0 || h == 0 || w > 8192 || h > 8192 || (fmt != 0 && fmt != 1)) return false;
    bool is_bc7 = (fmt == 1);
    if (is_bc7 && (!supports_bc7 || w < 4 || h < 4 || (w % 4) != 0 || (h % 4) != 0)) return false;

    uint32_t want_mips = 1;
    for (uint32_t m = std::max(w, h); m > 1u; m >>= 1u) want_mips++;
    if (mip_count != want_mips) return false;

    uint64_t want_bytes = expected_mip_payload_bytes(w, h, mip_count, is_bc7);
    if ((uint64_t)sz != 24ULL + want_bytes) return false;

    std::vector<uint8_t> data((size_t)want_bytes);
    if (!in.read(reinterpret_cast<char*>(data.data()), (std::streamsize)want_bytes)) return false;

    std::vector<D3D11_SUBRESOURCE_DATA> init_sr(mip_count);
    size_t off = 0;
    uint32_t mw = w, mh = h;
    for (uint32_t lvl = 0; lvl < mip_count; ++lvl) {
        init_sr[lvl].pSysMem = data.data() + off;
        if (is_bc7) {
            uint32_t bx = std::max(1u, (mw + 3u) / 4u);
            uint32_t by = std::max(1u, (mh + 3u) / 4u);
            init_sr[lvl].SysMemPitch = bx * 16u;
            init_sr[lvl].SysMemSlicePitch = 0;
            off += (size_t)bx * by * 16u;
        } else {
            init_sr[lvl].SysMemPitch = mw * 4u;
            init_sr[lvl].SysMemSlicePitch = 0;
            off += (size_t)mw * mh * 4u;
        }
        mw = std::max(1u, mw >> 1u);
        mh = std::max(1u, mh >> 1u);
    }

    D3D11_TEXTURE2D_DESC td{};
    td.Width = w; td.Height = h; td.MipLevels = mip_count; td.ArraySize = 1;
    td.Format = is_bc7 ? DXGI_FORMAT_BC7_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_IMMUTABLE;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    LoadedTexture lt;
    lt.width = w; lt.height = h; lt.is_bc7 = is_bc7; lt.vram_bytes = want_bytes;
    if (FAILED(device->CreateTexture2D(&td, init_sr.data(), &lt.tex))) return false;

    D3D11_SHADER_RESOURCE_VIEW_DESC srvd{};
    srvd.Format = td.Format;
    srvd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    srvd.Texture2D.MostDetailedMip = 0;
    srvd.Texture2D.MipLevels = mip_count;
    if (FAILED(device->CreateShaderResourceView(lt.tex.Get(), &srvd, &lt.srv))) return false;

    out_lt = std::move(lt);
    return true;
}

uint64_t D3D11Live2DRenderer::vram_estimate_bytes() const {
    return impl_ ? impl_->vram_total() : 0;
}

void D3D11Live2DRenderer::release_model_resources() {
    if (!impl_) return;
    impl_->textures.clear();
    impl_->hidden_drawables.clear();
    impl_->ss_color_srv.Reset(); impl_->ss_color_rtv.Reset(); impl_->ss_color_tex.Reset();
    impl_->mask_srv.Reset(); impl_->mask_rtv.Reset(); impl_->mask_tex.Reset();
    impl_->ss_w = impl_->ss_h = 0;
}

bool D3D11Live2DRenderer::load_textures(const std::vector<std::string>& texture_paths, uint32_t texture_scale, std::string& out_error, L2dTextureLoadStats* out_stats) {
    auto t0 = std::chrono::steady_clock::now();
    L2dTextureLoadStats stats{};
    impl_->textures.clear();
    uint32_t div = (texture_scale == 2 || texture_scale == 4) ? texture_scale : 1u;

    UINT bc7_dev_support = 0;
    bool dev_supports_bc7 = SUCCEEDED(impl_->device->CheckFormatSupport(DXGI_FORMAT_BC7_UNORM, &bc7_dev_support))
        && ((bc7_dev_support & D3D11_FORMAT_SUPPORT_TEXTURE2D) != 0);

    auto set_cs_params = [&](uint32_t a, uint32_t b, uint32_t c, uint32_t d) {
        D3D11_MAPPED_SUBRESOURCE ms{};
        if (SUCCEEDED(impl_->ctx->Map(impl_->cs_cbuffer.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &ms))) {
            ComputeParams4U p{ a, b, c, d };
            std::memcpy(ms.pData, &p, sizeof(p));
            impl_->ctx->Unmap(impl_->cs_cbuffer.Get(), 0);
        }
        ID3D11Buffer* cb = impl_->cs_cbuffer.Get();
        impl_->ctx->CSSetConstantBuffers(0, 1, &cb);
    };

    auto clear_cs_bindings = [&]() {
        ID3D11ShaderResourceView* null_srv = nullptr;
        ID3D11UnorderedAccessView* null_uav = nullptr;
        impl_->ctx->CSSetShaderResources(0, 1, &null_srv);
        impl_->ctx->CSSetUnorderedAccessViews(0, 1, &null_uav, nullptr);
    };

    for (const auto& p : texture_paths) {
        // Fast path: AICSBC71 pre-encoded BC7 mipmap disk cache hit (zero WIC decode, zero GPU compute!)
        std::string cache_path = compute_bc7_cache_path(impl_->cache_root, p, div, dev_supports_bc7);
        LoadedTexture cached_lt;
        if (try_load_cached_bc7_texture(impl_->device.Get(), cache_path, dev_supports_bc7, cached_lt)) {
            impl_->textures.push_back(std::move(cached_lt));
            stats.cache_hits++;
            continue;
        }
        stats.cache_misses++;
        std::wstring wp = utf8_to_wstring(p);
        ComPtr<IWICBitmapDecoder> decoder;
        if (FAILED(impl_->wic->CreateDecoderFromFilename(wp.c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnLoad, &decoder))) {
            out_error = "Failed to decode Live2D texture: " + p;
            return false;
        }
        ComPtr<IWICBitmapFrameDecode> frame;
        if (FAILED(decoder->GetFrame(0, &frame))) {
            out_error = "WIC GetFrame failed: " + p;
            return false;
        }
        UINT w = 0, h = 0;
        frame->GetSize(&w, &h);
        if (w == 0 || h == 0) {
            out_error = "Empty Live2D texture: " + p;
            return false;
        }

        ComPtr<IWICFormatConverter> conv;
        if (FAILED(impl_->wic->CreateFormatConverter(&conv)) ||
            FAILED(conv->Initialize(frame.Get(), GUID_WICPixelFormat32bppRGBA, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) {
            out_error = "WIC RGBA format convert failed: " + p;
            return false;
        }
        std::vector<uint8_t> pixels((size_t)w * h * 4);
        if (FAILED(conv->CopyPixels(nullptr, w * 4, (UINT)pixels.size(), pixels.data()))) {
            out_error = "WIC CopyPixels failed: " + p;
            return false;
        }

        // Upload full-res source RGBA8 texture
        D3D11_TEXTURE2D_DESC sd{};
        sd.Width = w; sd.Height = h; sd.MipLevels = 1; sd.ArraySize = 1;
        sd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        sd.SampleDesc.Count = 1;
        sd.Usage = D3D11_USAGE_IMMUTABLE;
        sd.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        D3D11_SUBRESOURCE_DATA init_data{ pixels.data(), w * 4, 0 };
        ComPtr<ID3D11Texture2D> cur_tex;
        ComPtr<ID3D11ShaderResourceView> cur_srv;
        if (FAILED(impl_->device->CreateTexture2D(&sd, &init_data, &cur_tex)) ||
            FAILED(impl_->device->CreateShaderResourceView(cur_tex.Get(), nullptr, &cur_srv))) {
            out_error = "CreateTexture2D(src) failed: " + p;
            return false;
        }

        // Optional straight-alpha-safe GPU downsample when texture_scale > 1
        UINT tw = std::max(1u, w / div);
        UINT th = std::max(1u, h / div);
        if (div > 1u && (tw != w || th != h)) {
            D3D11_TEXTURE2D_DESC dd{};
            dd.Width = tw; dd.Height = th; dd.MipLevels = 1; dd.ArraySize = 1;
            dd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
            dd.SampleDesc.Count = 1;
            dd.Usage = D3D11_USAGE_DEFAULT;
            dd.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
            ComPtr<ID3D11Texture2D> ds_tex;
            ComPtr<ID3D11UnorderedAccessView> ds_uav;
            ComPtr<ID3D11ShaderResourceView> ds_srv;
            if (SUCCEEDED(impl_->device->CreateTexture2D(&dd, nullptr, &ds_tex)) &&
                SUCCEEDED(impl_->device->CreateUnorderedAccessView(ds_tex.Get(), nullptr, &ds_uav)) &&
                SUCCEEDED(impl_->device->CreateShaderResourceView(ds_tex.Get(), nullptr, &ds_srv))) {
                impl_->ctx->CSSetShader(impl_->cs_downsample.Get(), nullptr, 0);
                set_cs_params(w, h, tw, th);
                ID3D11ShaderResourceView* s0 = cur_srv.Get();
                ID3D11UnorderedAccessView* u0 = ds_uav.Get();
                impl_->ctx->CSSetShaderResources(0, 1, &s0);
                impl_->ctx->CSSetUnorderedAccessViews(0, 1, &u0, nullptr);
                impl_->ctx->Dispatch((tw + 7u) / 8u, (th + 7u) / 8u, 1u);
                clear_cs_bindings();
                cur_tex = ds_tex;
                cur_srv = ds_srv;
            } else {
                tw = w; th = h;
            }
        }

        // Build straight-alpha-safe premultiplied-linear mip chain on GPU
        uint32_t mip_count = 1;
        {
            uint32_t m = std::max(tw, th);
            while (m > 1u) { m >>= 1u; mip_count++; }
        }

        std::vector<ComPtr<ID3D11Texture2D>> mip_tex(mip_count);
        std::vector<ComPtr<ID3D11ShaderResourceView>> mip_srv(mip_count);
        std::vector<uint32_t> mip_w(mip_count), mip_h(mip_count);
        mip_tex[0] = cur_tex;
        mip_srv[0] = cur_srv;
        mip_w[0] = tw;
        mip_h[0] = th;

        for (uint32_t lvl = 1; lvl < mip_count; ++lvl) {
            uint32_t mw = std::max(1u, mip_w[lvl - 1] >> 1u);
            uint32_t mh = std::max(1u, mip_h[lvl - 1] >> 1u);
            mip_w[lvl] = mw;
            mip_h[lvl] = mh;

            D3D11_TEXTURE2D_DESC md{};
            md.Width = mw; md.Height = mh; md.MipLevels = 1; md.ArraySize = 1;
            md.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
            md.SampleDesc.Count = 1;
            md.Usage = D3D11_USAGE_DEFAULT;
            md.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
            ComPtr<ID3D11UnorderedAccessView> uav;
            if (FAILED(impl_->device->CreateTexture2D(&md, nullptr, &mip_tex[lvl])) ||
                FAILED(impl_->device->CreateUnorderedAccessView(mip_tex[lvl].Get(), nullptr, &uav)) ||
                FAILED(impl_->device->CreateShaderResourceView(mip_tex[lvl].Get(), nullptr, &mip_srv[lvl]))) {
                out_error = "CreateTexture2D(mip level) failed: " + p;
                return false;
            }
            impl_->ctx->CSSetShader(impl_->cs_downsample.Get(), nullptr, 0);
            set_cs_params(mip_w[lvl - 1], mip_h[lvl - 1], mw, mh);
            ID3D11ShaderResourceView* s0 = mip_srv[lvl - 1].Get();
            ID3D11UnorderedAccessView* u0 = uav.Get();
            impl_->ctx->CSSetShaderResources(0, 1, &s0);
            impl_->ctx->CSSetUnorderedAccessViews(0, 1, &u0, nullptr);
            impl_->ctx->Dispatch((mw + 7u) / 8u, (mh + 7u) / 8u, 1u);
            clear_cs_bindings();
        }

        // Encode every mip into BC7 Mode 6 on GPU when dimensions are 4-aligned (4x VRAM reduction!)
        UINT bc7_support = 0;
        bool use_bc7 = (tw >= 4u && th >= 4u && (tw % 4u) == 0u && (th % 4u) == 0u)
            && SUCCEEDED(impl_->device->CheckFormatSupport(DXGI_FORMAT_BC7_UNORM, &bc7_support))
            && ((bc7_support & D3D11_FORMAT_SUPPORT_TEXTURE2D) != 0);

        LoadedTexture lt;
        lt.width = tw;
        lt.height = th;
        lt.is_bc7 = use_bc7;

        D3D11_TEXTURE2D_DESC final_desc{};
        final_desc.Width = tw;
        final_desc.Height = th;
        final_desc.MipLevels = mip_count;
        final_desc.ArraySize = 1;
        final_desc.Format = use_bc7 ? DXGI_FORMAT_BC7_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
        final_desc.SampleDesc.Count = 1;
        final_desc.Usage = D3D11_USAGE_DEFAULT;
        final_desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

        if (FAILED(impl_->device->CreateTexture2D(&final_desc, nullptr, &lt.tex))) {
            out_error = "CreateTexture2D(final atlas) failed: " + p;
            return false;
        }

        uint64_t total_vram = 0;
        std::vector<uint8_t> cache_blob;
        bool want_cache_write = !cache_path.empty();
        if (want_cache_write) {
            cache_blob.reserve((size_t)expected_mip_payload_bytes(tw, th, mip_count, use_bc7));
        }

        for (uint32_t lvl = 0; lvl < mip_count; ++lvl) {
            if (use_bc7) {
                uint32_t bx = std::max(1u, (mip_w[lvl] + 3u) / 4u);
                uint32_t by = std::max(1u, (mip_h[lvl] + 3u) / 4u);
                total_vram += (uint64_t)bx * by * 16u;

                D3D11_TEXTURE2D_DESC bd{};
                bd.Width = bx; bd.Height = by; bd.MipLevels = 1; bd.ArraySize = 1;
                bd.Format = DXGI_FORMAT_R32G32B32A32_UINT;
                bd.SampleDesc.Count = 1;
                bd.Usage = D3D11_USAGE_DEFAULT;
                bd.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
                ComPtr<ID3D11Texture2D> blk_tex;
                ComPtr<ID3D11UnorderedAccessView> blk_uav;
                if (FAILED(impl_->device->CreateTexture2D(&bd, nullptr, &blk_tex)) ||
                    FAILED(impl_->device->CreateUnorderedAccessView(blk_tex.Get(), nullptr, &blk_uav))) {
                    out_error = "CreateTexture2D(BC7 block scratch) failed: " + p;
                    return false;
                }
                impl_->ctx->CSSetShader(impl_->cs_bc7.Get(), nullptr, 0);
                set_cs_params(mip_w[lvl], mip_h[lvl], bx, by);
                ID3D11ShaderResourceView* s0 = mip_srv[lvl].Get();
                ID3D11UnorderedAccessView* u0 = blk_uav.Get();
                impl_->ctx->CSSetShaderResources(0, 1, &s0);
                impl_->ctx->CSSetUnorderedAccessViews(0, 1, &u0, nullptr);
                impl_->ctx->Dispatch((bx + 7u) / 8u, (by + 7u) / 8u, 1u);
                clear_cs_bindings();

                // Direct GPU-to-GPU 128-bit block copy into BC7_UNORM mip subresource
                D3D11_BOX src_box{ 0u, 0u, 0u, bx, by, 1u };
                impl_->ctx->CopySubresourceRegion(lt.tex.Get(), lvl, 0u, 0u, 0u, blk_tex.Get(), 0u, &src_box);

                // Read back compact BC7 blocks (4x smaller than RGBA8) for background disk cache
                if (want_cache_write) {
                    D3D11_TEXTURE2D_DESC sd_st = bd;
                    sd_st.Usage = D3D11_USAGE_STAGING;
                    sd_st.BindFlags = 0;
                    sd_st.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                    ComPtr<ID3D11Texture2D> st_tex;
                    if (SUCCEEDED(impl_->device->CreateTexture2D(&sd_st, nullptr, &st_tex))) {
                        impl_->ctx->CopyResource(st_tex.Get(), blk_tex.Get());
                        D3D11_MAPPED_SUBRESOURCE mapped{};
                        if (SUCCEEDED(impl_->ctx->Map(st_tex.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
                            size_t row_bytes = (size_t)bx * 16u;
                            size_t old_sz = cache_blob.size();
                            cache_blob.resize(old_sz + row_bytes * by);
                            for (uint32_t y = 0; y < by; ++y) {
                                std::memcpy(
                                    cache_blob.data() + old_sz + (size_t)y * row_bytes,
                                    (const uint8_t*)mapped.pData + (size_t)y * mapped.RowPitch,
                                    row_bytes
                                );
                            }
                            impl_->ctx->Unmap(st_tex.Get(), 0);
                        } else {
                            want_cache_write = false;
                        }
                    } else {
                        want_cache_write = false;
                    }
                }
            } else {
                total_vram += (uint64_t)mip_w[lvl] * mip_h[lvl] * 4u;
                impl_->ctx->CopySubresourceRegion(lt.tex.Get(), lvl, 0u, 0u, 0u, mip_tex[lvl].Get(), 0u, nullptr);
                want_cache_write = false;
            }
        }
        impl_->ctx->CSSetShader(nullptr, nullptr, 0);
        lt.vram_bytes = total_vram;

        if (want_cache_write && cache_blob.size() == total_vram) {
            Impl::CacheWriteJob job;
            job.path = cache_path;
            job.width = tw;
            job.height = th;
            job.mip_count = (uint8_t)mip_count;
            job.format = use_bc7 ? 1 : 0;
            job.payload = std::move(cache_blob);
            impl_->enqueue_cache_write(std::move(job));
        }

        D3D11_SHADER_RESOURCE_VIEW_DESC srvd{};
        srvd.Format = final_desc.Format;
        srvd.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srvd.Texture2D.MostDetailedMip = 0;
        srvd.Texture2D.MipLevels = mip_count;
        if (FAILED(impl_->device->CreateShaderResourceView(lt.tex.Get(), &srvd, &lt.srv))) {
            out_error = "CreateShaderResourceView(final atlas) failed: " + p;
            return false;
        }
        impl_->textures.push_back(std::move(lt));
    }
    stats.load_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    if (out_stats) *out_stats = stats;
    return true;
}

bool D3D11Live2DRenderer::ensure_overlay_window(
    HWND companion_hwnd, int x, int y, int width, int height,
    bool visible, bool capture_excluded, std::string& out_error
) {
    uint32_t uw = (uint32_t)std::max(16, width);
    uint32_t uh = (uint32_t)std::max(16, height);

    if (!impl_->overlay_hwnd) {
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = overlay_wnd_proc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"HuiyuNativeLive2DOverlayClass";
        RegisterClassExW(&wc);

        DWORD ex = WS_EX_NOREDIRECTIONBITMAP | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
        impl_->overlay_hwnd = CreateWindowExW(
            ex, wc.lpszClassName, L"Huiyu Live2D Overlay",
            WS_POPUP, x, y, (int)uw, (int)uh,
            companion_hwnd, nullptr, wc.hInstance, nullptr
        );
        if (!impl_->overlay_hwnd) {
            out_error = "CreateWindowExW for Live2D overlay failed";
            return false;
        }
    }

    SetWindowDisplayAffinity(impl_->overlay_hwnd, capture_excluded ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE);

    int abs_x = x, abs_y = y;
    if (companion_hwnd && IsWindow(companion_hwnd)) {
        RECT cr{};
        if (GetWindowRect(companion_hwnd, &cr)) {
            abs_x = cr.left + x;
            abs_y = cr.top + y;
        }
    }
    UINT swp_flags = SWP_NOACTIVATE | (visible ? SWP_SHOWWINDOW : SWP_HIDEWINDOW);
    SetWindowPos(impl_->overlay_hwnd, HWND_TOPMOST, abs_x, abs_y, (int)uw, (int)uh, swp_flags);
    impl_->overlay_visible = visible;

    if (!visible) return true;

    if (!impl_->swapchain || impl_->swap_w != uw || impl_->swap_h != uh) {
        impl_->swap_rtv.Reset();
        if (!impl_->swapchain && impl_->dxgi_factory && impl_->dcomp_device) {
            DXGI_SWAP_CHAIN_DESC1 scd{};
            scd.Width = uw; scd.Height = uh;
            scd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
            scd.SampleDesc.Count = 1;
            scd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
            scd.BufferCount = 2;
            scd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
            scd.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
            if (FAILED(impl_->dxgi_factory->CreateSwapChainForComposition(impl_->device.Get(), &scd, nullptr, &impl_->swapchain))) {
                out_error = "CreateSwapChainForComposition failed";
                return false;
            }
            impl_->dcomp_device->CreateTargetForHwnd(impl_->overlay_hwnd, TRUE, &impl_->dcomp_target);
            impl_->dcomp_device->CreateVisual(&impl_->dcomp_visual);
            if (impl_->dcomp_target && impl_->dcomp_visual) {
                impl_->dcomp_visual->SetContent(impl_->swapchain.Get());
                impl_->dcomp_target->SetRoot(impl_->dcomp_visual.Get());
                impl_->dcomp_device->Commit();
            }
        } else if (impl_->swapchain) {
            impl_->swapchain->ResizeBuffers(2, uw, uh, DXGI_FORMAT_B8G8R8A8_UNORM, 0);
        }
        if (impl_->swapchain) {
            ComPtr<ID3D11Texture2D> bb;
            if (SUCCEEDED(impl_->swapchain->GetBuffer(0, IID_PPV_ARGS(&bb)))) {
                impl_->device->CreateRenderTargetView(bb.Get(), nullptr, &impl_->swap_rtv);
                impl_->swap_w = uw;
                impl_->swap_h = uh;
            }
        }
    }
    return true;
}

void D3D11Live2DRenderer::set_capture_excluded(bool excluded) {
    if (impl_ && impl_->overlay_hwnd) {
        SetWindowDisplayAffinity(impl_->overlay_hwnd, excluded ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE);
    }
}

void D3D11Live2DRenderer::hide_overlay() {
    if (impl_ && impl_->overlay_hwnd) {
        ShowWindow(impl_->overlay_hwnd, SW_HIDE);
        impl_->overlay_visible = false;
    }
}

void D3D11Live2DRenderer::pump_window_messages() {
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
}

void D3D11Live2DRenderer::compute_transform(
    l2d_model* model, uint32_t vp_w, uint32_t vp_h, const L2dFraming& framing, float out_t[4]
) const {
    float cw = model ? l2d_model_canvas_width(model) : 2.0f;
    float ch = model ? l2d_model_canvas_height(model) : 2.0f;
    if (cw <= 0.0001f) cw = 2.0f;
    if (ch <= 0.0001f) ch = 2.0f;
    float vw = (float)std::max(1u, vp_w);
    float vh = (float)std::max(1u, vp_h);
    float va = vw / vh;
    float ca = cw / ch;
    float zoom = std::clamp(framing.zoom, 0.25f, 4.0f);
    float sx, sy;
    if (va >= ca) {
        sy = (2.0f / ch) * zoom;
        sx = sy * (vh / vw);
    } else {
        sx = (2.0f / cw) * zoom;
        sy = sx * (vw / vh);
    }
    out_t[0] = sx;
    out_t[1] = sy;
    out_t[2] = framing.x * 2.0f;
    out_t[3] = -framing.y * 2.0f;
}

bool D3D11Live2DRenderer::render_to_overlay(l2d_model* model, const L2dFraming& framing, float opacity_mul, L2dRenderStats* out_stats) {
    if (!impl_ || !impl_->overlay_visible || !impl_->swapchain || !impl_->swap_rtv) return false;
    float tf[4];
    compute_transform(model, impl_->swap_w, impl_->swap_h, framing, tf);
    L2dRenderStats st{};
    if (!impl_->render_model_into_rtv(model, impl_->swap_rtv.Get(), impl_->swap_w, impl_->swap_h, tf, opacity_mul, st)) {
        return false;
    }
    impl_->swapchain->Present(1, 0);
    if (out_stats) *out_stats = st;
    return true;
}

bool D3D11Live2DRenderer::capture_alpha_mask_bits(uint32_t grid_w, uint32_t grid_h, std::vector<uint8_t>& out_bits) {
    if (!impl_ || !impl_->device || !impl_->ss_color_srv || grid_w == 0 || grid_h == 0 || grid_w > 256 || grid_h > 256) {
        return false;
    }
    if (impl_->alpha_grid_w != grid_w || impl_->alpha_grid_h != grid_h || !impl_->alpha_rt_tex || !impl_->alpha_staging) {
        impl_->alpha_rt_tex.Reset(); impl_->alpha_rtv.Reset(); impl_->alpha_staging.Reset();
        D3D11_TEXTURE2D_DESC td{};
        td.Width = grid_w; td.Height = grid_h; td.MipLevels = 1; td.ArraySize = 1;
        td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_DEFAULT;
        td.BindFlags = D3D11_BIND_RENDER_TARGET;
        if (FAILED(impl_->device->CreateTexture2D(&td, nullptr, &impl_->alpha_rt_tex)) ||
            FAILED(impl_->device->CreateRenderTargetView(impl_->alpha_rt_tex.Get(), nullptr, &impl_->alpha_rtv))) {
            return false;
        }
        td.Usage = D3D11_USAGE_STAGING;
        td.BindFlags = 0;
        td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        if (FAILED(impl_->device->CreateTexture2D(&td, nullptr, &impl_->alpha_staging))) {
            return false;
        }
        impl_->alpha_grid_w = grid_w;
        impl_->alpha_grid_h = grid_h;
    }

    const float clear_zero[4] = { 0, 0, 0, 0 };
    const float bf[4] = { 0, 0, 0, 0 };
    D3D11_VIEWPORT vp{ 0.0f, 0.0f, (float)grid_w, (float)grid_h, 0.0f, 1.0f };
    impl_->ctx->RSSetViewports(1, &vp);
    ID3D11RenderTargetView* rtv = impl_->alpha_rtv.Get();
    impl_->ctx->OMSetRenderTargets(1, &rtv, nullptr);
    impl_->ctx->ClearRenderTargetView(rtv, clear_zero);
    impl_->ctx->IASetInputLayout(nullptr);
    impl_->ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    impl_->ctx->VSSetShader(impl_->vs_blit.Get(), nullptr, 0);
    impl_->ctx->PSSetShader(impl_->ps_blit.Get(), nullptr, 0);
    ID3D11ShaderResourceView* s0 = impl_->ss_color_srv.Get();
    impl_->ctx->PSSetShaderResources(0, 1, &s0);
    ID3D11SamplerState* smp = impl_->blit_sampler.Get();
    impl_->ctx->PSSetSamplers(0, 1, &smp);
    impl_->ctx->OMSetBlendState(impl_->blend_opaque.Get(), bf, 0xFFFFFFFF);
    impl_->ctx->RSSetState(impl_->rs_nocull.Get());
    DrawUniforms bu{};
    bu.misc[0] = 1.0f;
    impl_->update_uniforms(bu);
    impl_->ctx->Draw(3, 0);

    ID3D11ShaderResourceView* null_s = nullptr;
    impl_->ctx->PSSetShaderResources(0, 1, &null_s);
    impl_->ctx->CopyResource(impl_->alpha_staging.Get(), impl_->alpha_rt_tex.Get());

    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(impl_->ctx->Map(impl_->alpha_staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
    size_t total_cells = (size_t)grid_w * grid_h;
    out_bits.assign((total_cells + 7u) / 8u, 0u);
    for (uint32_t y = 0; y < grid_h; ++y) {
        const uint8_t* row = (const uint8_t*)mapped.pData + (size_t)y * mapped.RowPitch;
        for (uint32_t x = 0; x < grid_w; ++x) {
            if (row[x * 4 + 3] > 16u) {
                size_t bit_idx = (size_t)y * grid_w + x;
                out_bits[bit_idx >> 3u] |= (uint8_t)(1u << (bit_idx & 7u));
            }
        }
    }
    impl_->ctx->Unmap(impl_->alpha_staging.Get(), 0);
    return true;
}

bool D3D11Live2DRenderer::render_snapshot_png(
    l2d_model* model, uint32_t width, uint32_t height, const L2dFraming& framing,
    const std::string& png_path, L2dRenderStats& out_stats, std::string& out_error
) {
    if (!impl_ || !impl_->device || !model) {
        out_error = "renderer or model not initialized";
        return false;
    }
    uint32_t w = std::clamp(width, 64u, 2048u);
    uint32_t h = std::clamp(height, 64u, 2048u);

    D3D11_TEXTURE2D_DESC rtd{};
    rtd.Width = w; rtd.Height = h; rtd.MipLevels = 1; rtd.ArraySize = 1;
    rtd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    rtd.SampleDesc.Count = 1;
    rtd.Usage = D3D11_USAGE_DEFAULT;
    rtd.BindFlags = D3D11_BIND_RENDER_TARGET;

    ComPtr<ID3D11Texture2D> rt_tex;
    ComPtr<ID3D11RenderTargetView> rtv;
    if (FAILED(impl_->device->CreateTexture2D(&rtd, nullptr, &rt_tex)) ||
        FAILED(impl_->device->CreateRenderTargetView(rt_tex.Get(), nullptr, &rtv))) {
        out_error = "CreateTexture2D(snapshot RT) failed";
        return false;
    }

    float tf[4];
    compute_transform(model, w, h, framing, tf);
    if (!impl_->render_model_into_rtv(model, rtv.Get(), w, h, tf, 1.0f, out_stats)) {
        out_error = "render_model_into_rtv failed";
        return false;
    }

    D3D11_TEXTURE2D_DESC std_desc = rtd;
    std_desc.Usage = D3D11_USAGE_STAGING;
    std_desc.BindFlags = 0;
    std_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    if (FAILED(impl_->device->CreateTexture2D(&std_desc, nullptr, &staging))) {
        out_error = "CreateTexture2D(staging) failed";
        return false;
    }
    impl_->ctx->CopyResource(staging.Get(), rt_tex.Get());

    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(impl_->ctx->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) {
        out_error = "Map(staging) failed";
        return false;
    }

    std::vector<uint8_t> rgba((size_t)w * h * 4);
    uint64_t opaque_px = 0;
    for (uint32_t y = 0; y < h; ++y) {
        const uint8_t* src_row = (const uint8_t*)mapped.pData + (size_t)y * mapped.RowPitch;
        uint8_t* dst_row = rgba.data() + (size_t)y * w * 4;
        for (uint32_t x = 0; x < w; ++x) {
            uint8_t r = src_row[x * 4 + 0];
            uint8_t g = src_row[x * 4 + 1];
            uint8_t b = src_row[x * 4 + 2];
            uint8_t a = src_row[x * 4 + 3];
            if (a >= 16) opaque_px++;
            // Un-premultiply for standard straight-alpha PNG output
            if (a > 0 && a < 255) {
                r = (uint8_t)std::min(255u, ((uint32_t)r * 255u) / a);
                g = (uint8_t)std::min(255u, ((uint32_t)g * 255u) / a);
                b = (uint8_t)std::min(255u, ((uint32_t)b * 255u) / a);
            }
            dst_row[x * 4 + 0] = r;
            dst_row[x * 4 + 1] = g;
            dst_row[x * 4 + 2] = b;
            dst_row[x * 4 + 3] = a;
        }
    }
    impl_->ctx->Unmap(staging.Get(), 0);
    out_stats.opaque_pixels = opaque_px;
    out_stats.total_pixels = (uint64_t)w * h;

    if (!png_path.empty()) {
        std::wstring wp = utf8_to_wstring(png_path);
        ComPtr<IWICStream> stream;
        ComPtr<IWICBitmapEncoder> encoder;
        ComPtr<IWICBitmapFrameEncode> frame_enc;
        if (FAILED(impl_->wic->CreateStream(&stream)) ||
            FAILED(stream->InitializeFromFilename(wp.c_str(), GENERIC_WRITE)) ||
            FAILED(impl_->wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) ||
            FAILED(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache)) ||
            FAILED(encoder->CreateNewFrame(&frame_enc, nullptr)) ||
            FAILED(frame_enc->Initialize(nullptr)) ||
            FAILED(frame_enc->SetSize(w, h))) {
            out_error = "WIC PNG encoder init failed: " + png_path;
            return false;
        }
        WICPixelFormatGUID pf = GUID_WICPixelFormat32bppRGBA;
        frame_enc->SetPixelFormat(&pf);
        // If WIC negotiated BGRA instead of RGBA, swap R/B in-place
        if (pf == GUID_WICPixelFormat32bppBGRA) {
            for (size_t i = 0; i < rgba.size(); i += 4) std::swap(rgba[i], rgba[i + 2]);
        }
        if (FAILED(frame_enc->WritePixels(h, w * 4, (UINT)rgba.size(), rgba.data())) ||
            FAILED(frame_enc->Commit()) ||
            FAILED(encoder->Commit())) {
            out_error = "WIC PNG write failed: " + png_path;
            return false;
        }
    }
    return true;
}
