#ifndef HUIYU_LIVE2D_D3D11_RENDERER_H
#define HUIYU_LIVE2D_D3D11_RENDERER_H

#include <cstdint>
#include <string>
#include <vector>
#include <windows.h>

#include "live2d_model.h"

struct L2dFraming {
    float zoom = 1.0f;
    float x = 0.0f;
    float y = 0.0f;
};

struct L2dRenderStats {
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t draw_calls = 0;
    uint32_t mask_passes = 0;
    uint32_t total_vertices = 0;
    uint64_t opaque_pixels = 0;
    uint64_t total_pixels = 0;
    uint64_t vram_estimate_bytes = 0;
    double render_ms = 0.0;
};

struct L2dTextureLoadStats {
    uint32_t cache_hits = 0;
    uint32_t cache_misses = 0;
    double load_ms = 0.0;
};

class D3D11Live2DRenderer {
public:
    D3D11Live2DRenderer();
    ~D3D11Live2DRenderer();

    bool initialize(std::string& out_error);
    void shutdown();

    std::string adapter_name() const;
    std::string texture_format_name() const;
    void set_cache_root(const std::string& cache_root);
    bool load_textures(const std::vector<std::string>& texture_paths, uint32_t texture_scale, std::string& out_error, L2dTextureLoadStats* out_stats = nullptr);
    void set_hidden_drawables(const std::vector<int>& hidden_ids);
    void release_model_resources();

    bool ensure_overlay_window(HWND companion_hwnd, int x, int y, int width, int height, bool visible, bool capture_excluded, std::string& out_error);
    void set_capture_excluded(bool excluded);
    void hide_overlay();
    void pump_window_messages();

    void compute_transform(l2d_model* model, uint32_t vp_w, uint32_t vp_h, const L2dFraming& framing, float out_t[4]) const;

    bool render_to_overlay(l2d_model* model, const L2dFraming& framing, float opacity_mul, L2dRenderStats* out_stats);
    bool capture_alpha_mask_bits(uint32_t grid_w, uint32_t grid_h, std::vector<uint8_t>& out_bits);
    bool render_snapshot_png(l2d_model* model, uint32_t width, uint32_t height, const L2dFraming& framing, const std::string& png_path, L2dRenderStats& out_stats, std::string& out_error);

    uint64_t vram_estimate_bytes() const;

private:
    struct Impl;
    Impl* impl_ = nullptr;
};

#endif
