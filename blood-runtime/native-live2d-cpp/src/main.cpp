#include "d3d11_renderer.h"
#include "live2d_model.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <queue>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;

// Minimal zero-dependency JSON parser/extractor tailored for the private parent/child RPC protocol
// and Cubism `.model3.json` manifests (zero external JSON libraries needed).

static std::string json_escape(const std::string& s) {
    std::string o;
    o.reserve(s.size() + 8);
    for (unsigned char c : s) {
        if (c == '"') o += "\\\"";
        else if (c == '\\') o += "\\\\";
        else if (c == '\n') o += "\\n";
        else if (c == '\r') o += "\\r";
        else if (c == '\t') o += "\\t";
        else if (c < 0x20) {
            char buf[8];
            std::snprintf(buf, sizeof(buf), "\\u%04x", c);
            o += buf;
        } else o.push_back((char)c);
    }
    return o;
}

static size_t skip_ws(const std::string& s, size_t p) {
    while (p < s.size() && (s[p] == ' ' || s[p] == '\t' || s[p] == '\r' || s[p] == '\n')) ++p;
    return p;
}

static size_t skip_json_value(const std::string& s, size_t p) {
    p = skip_ws(s, p);
    if (p >= s.size()) return p;
    if (s[p] == '"') {
        ++p;
        while (p < s.size()) {
            if (s[p] == '\\' && p + 1 < s.size()) { p += 2; continue; }
            if (s[p] == '"') return p + 1;
            ++p;
        }
        return p;
    }
    if (s[p] == '{' || s[p] == '[') {
        char open = s[p], close = (open == '{') ? '}' : ']';
        int depth = 1;
        ++p;
        bool in_str = false;
        while (p < s.size() && depth > 0) {
            if (in_str) {
                if (s[p] == '\\' && p + 1 < s.size()) { p += 2; continue; }
                if (s[p] == '"') in_str = false;
            } else {
                if (s[p] == '"') in_str = true;
                else if (s[p] == open) ++depth;
                else if (s[p] == close) --depth;
            }
            ++p;
        }
        return p;
    }
    while (p < s.size() && s[p] != ',' && s[p] != '}' && s[p] != ']' && s[p] != ' ' && s[p] != '\r' && s[p] != '\n' && s[p] != '\t') ++p;
    return p;
}

static bool parse_json_string(const std::string& s, size_t p, std::string& out, size_t* end_pos = nullptr) {
    p = skip_ws(s, p);
    if (p >= s.size() || s[p] != '"') return false;
    ++p;
    out.clear();
    while (p < s.size()) {
        if (s[p] == '\\' && p + 1 < s.size()) {
            char e = s[p + 1];
            if (e == '"' || e == '\\' || e == '/') out.push_back(e);
            else if (e == 'n') out.push_back('\n');
            else if (e == 'r') out.push_back('\r');
            else if (e == 't') out.push_back('\t');
            else out.push_back(e);
            p += 2;
            continue;
        }
        if (s[p] == '"') {
            if (end_pos) *end_pos = p + 1;
            return true;
        }
        out.push_back(s[p++]);
    }
    return false;
}

static bool json_get_raw_field(const std::string& obj, const std::string& key, std::string& out) {
    size_t p = skip_ws(obj, 0);
    if (p >= obj.size() || obj[p] != '{') return false;
    ++p;
    while (p < obj.size()) {
        p = skip_ws(obj, p);
        if (p >= obj.size() || obj[p] == '}') return false;
        if (obj[p] == ',') { ++p; continue; }
        std::string k;
        size_t after_k = 0;
        if (!parse_json_string(obj, p, k, &after_k)) return false;
        p = skip_ws(obj, after_k);
        if (p >= obj.size() || obj[p] != ':') return false;
        ++p;
        size_t v_start = skip_ws(obj, p);
        size_t v_end = skip_json_value(obj, v_start);
        if (k == key) {
            out = obj.substr(v_start, v_end - v_start);
            return true;
        }
        p = v_end;
    }
    return false;
}

static std::string json_get_str(const std::string& obj, const std::string& key, const std::string& def = "") {
    std::string raw;
    if (!json_get_raw_field(obj, key, raw)) return def;
    std::string v;
    return parse_json_string(raw, 0, v) ? v : def;
}

static double json_get_num(const std::string& obj, const std::string& key, double def = 0.0) {
    std::string raw;
    if (!json_get_raw_field(obj, key, raw) || raw == "null") return def;
    try { return std::stod(raw); } catch (...) { return def; }
}

static bool json_get_bool(const std::string& obj, const std::string& key, bool def = false) {
    std::string raw;
    if (!json_get_raw_field(obj, key, raw)) return def;
    if (raw == "true") return true;
    if (raw == "false") return false;
    return def;
}

static std::vector<std::string> json_get_array_raw(const std::string& arr_raw) {
    std::vector<std::string> out;
    size_t p = skip_ws(arr_raw, 0);
    if (p >= arr_raw.size() || arr_raw[p] != '[') return out;
    ++p;
    while (p < arr_raw.size()) {
        p = skip_ws(arr_raw, p);
        if (p >= arr_raw.size() || arr_raw[p] == ']') break;
        if (arr_raw[p] == ',') { ++p; continue; }
        size_t ve = skip_json_value(arr_raw, p);
        out.push_back(arr_raw.substr(p, ve - p));
        p = ve;
    }
    return out;
}

static std::vector<std::pair<std::string, std::string>> json_get_object_entries(const std::string& obj_raw) {
    std::vector<std::pair<std::string, std::string>> out;
    size_t p = skip_ws(obj_raw, 0);
    if (p >= obj_raw.size() || obj_raw[p] != '{') return out;
    ++p;
    while (p < obj_raw.size()) {
        p = skip_ws(obj_raw, p);
        if (p >= obj_raw.size() || obj_raw[p] == '}') break;
        if (obj_raw[p] == ',') { ++p; continue; }
        std::string k;
        size_t ak = 0;
        if (!parse_json_string(obj_raw, p, k, &ak)) break;
        p = skip_ws(obj_raw, ak);
        if (p >= obj_raw.size() || obj_raw[p] != ':') break;
        ++p;
        size_t vs = skip_ws(obj_raw, p);
        size_t ve = skip_json_value(obj_raw, vs);
        out.emplace_back(k, obj_raw.substr(vs, ve - vs));
        p = ve;
    }
    return out;
}

static bool read_file_bytes(const fs::path& p, std::vector<uint8_t>& out) {
    std::ifstream f(p, std::ios::binary | std::ios::ate);
    if (!f) return false;
    auto sz = f.tellg();
    if (sz <= 0 || sz > 64 * 1024 * 1024) return false;
    f.seekg(0, std::ios::beg);
    out.resize((size_t)sz);
    return (bool)f.read(reinterpret_cast<char*>(out.data()), sz);
}

// Cubism 5-r.5's legacy CubismJson parser requires numeric tokens to end with `\n` or `,`
// (inline `0.6 }` fails!). Pretty-splitting around `{`, `}`, `[`, `]`, `,` outside strings
// guarantees every JSON asset parses reliably.
static std::vector<uint8_t> normalize_cubism_json(const std::vector<uint8_t>& raw) {
    std::vector<uint8_t> out;
    out.reserve(raw.size() + raw.size() / 4 + 16);
    size_t i = 0;
    // Strip optional UTF-8 BOM
    if (raw.size() >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF) i = 3;
    bool in_str = false;
    for (; i < raw.size(); ++i) {
        uint8_t c = raw[i];
        if (in_str) {
            out.push_back(c);
            if (c == '\\' && i + 1 < raw.size()) {
                out.push_back(raw[++i]);
            } else if (c == '"') {
                in_str = false;
            }
            continue;
        }
        if (c == '"') {
            in_str = true;
            out.push_back(c);
        } else if (c == '{' || c == '[') {
            out.push_back(c);
            out.push_back('\n');
        } else if (c == '}' || c == ']') {
            out.push_back('\n');
            out.push_back(c);
        } else if (c == ',') {
            out.push_back(',');
            out.push_back('\n');
        } else if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
            // strip whitespace outside strings so numbers always end cleanly on '\n' or ','
        } else {
            out.push_back(c);
        }
    }
    out.push_back('\n');
    return out;
}

static bool is_safe_character_id(const std::string& id) {
    if (id.empty() || id.size() > 64) return false;
    if (id.find("..") != std::string::npos) return false;
    for (unsigned char c : id) {
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                  (c >= '0' && c <= '9') || c == '-' || c == '_';
        if (!ok) return false;
    }
    return true;
}

static fs::path find_model3_json(const fs::path& dir) {
    if (!fs::exists(dir) || !fs::is_directory(dir)) return {};
    for (const auto& entry : fs::directory_iterator(dir)) {
        if (!entry.is_regular_file()) continue;
        std::string name = entry.path().filename().string();
        if (name.size() > 12 && name.substr(name.size() - 12) == ".model3.json") {
            return entry.path();
        }
    }
    return {};
}

static std::mutex g_stdout_mtx;
static void emit_line(const std::string& line) {
    std::lock_guard<std::mutex> lk(g_stdout_mtx);
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

static void emit_reply_ok(uint64_t id, const std::string& payload_json) {
    emit_line("{\"type\":\"reply\",\"id\":" + std::to_string(id) + ",\"result\":{\"Ok\":" + payload_json + "}}");
}

static void emit_reply_err(uint64_t id, const std::string& err) {
    emit_line("{\"type\":\"reply\",\"id\":" + std::to_string(id) + ",\"result\":{\"Err\":\"" + json_escape(err) + "\"}}");
}

static void emit_event(const std::string& name, const std::string& payload_json) {
    emit_line("{\"type\":\"event\",\"name\":\"" + json_escape(name) + "\",\"payload\":" + payload_json + "}");
}

static std::string base64_encode(const std::vector<uint8_t>& src) {
    static const char T[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((src.size() + 2) / 3) * 4);
    for (size_t i = 0; i < src.size(); i += 3) {
        uint32_t v = ((uint32_t)src[i]) << 16;
        if (i + 1 < src.size()) v |= ((uint32_t)src[i + 1]) << 8;
        if (i + 2 < src.size()) v |= (uint32_t)src[i + 2];
        out.push_back(T[(v >> 18) & 63]);
        out.push_back(T[(v >> 12) & 63]);
        out.push_back(i + 1 < src.size() ? T[(v >> 6) & 63] : '=');
        out.push_back(i + 2 < src.size() ? T[v & 63] : '=');
    }
    return out;
}

struct Live2DRuntimeState {
    D3D11Live2DRenderer renderer;
    l2d_model* model = nullptr;
    std::string assets_root;
    std::string local_root;
    std::string cache_root;
    std::string current_character;
    uint32_t texture_scale = 1;
    L2dTextureLoadStats last_tex_stats{};
    std::vector<std::string> expression_names;
    std::vector<std::string> motion_groups;
    std::vector<std::string> lip_sync_params;

    L2dFraming framing{};
    int rect_x = 0, rect_y = 0, rect_w = 420, rect_h = 610;
    bool visible = false;
    bool capture_excluded = false;
    bool inference_pressure = false;
    bool first_frame_sent = false;
    float opacity = 1.0f;
    uint32_t max_fps = 60;

    float mouth_level = 0.0f;
    float gaze_x = 0.0f;
    float gaze_y = 0.0f;
    std::string emotion_name = "neutral";
    float emotion_intensity = 0.0f;
    L2dRenderStats last_stats{};
    uint64_t frames_rendered = 0;

    void apply_intent_parameters() {
        if (!model) return;
        // Gaze -> head angle & eye ball
        l2d_model_set_parameter(model, "ParamAngleX", gaze_x * 22.0f, 0.7f);
        l2d_model_set_parameter(model, "ParamAngleY", gaze_y * 16.0f, 0.7f);
        l2d_model_set_parameter(model, "ParamBodyAngleX", gaze_x * 8.0f, 0.6f);
        l2d_model_set_parameter(model, "ParamEyeBallX", gaze_x, 0.9f);
        l2d_model_set_parameter(model, "ParamEyeBallY", gaze_y, 0.9f);

        // Lip-sync -> model3.json LipSync group params (fallback ParamMouthOpenY)
        if (!lip_sync_params.empty()) {
            for (const auto& pid : lip_sync_params) {
                l2d_model_set_parameter(model, pid.c_str(), mouth_level, 1.0f);
            }
        } else {
            l2d_model_set_parameter(model, "ParamMouthOpenY", mouth_level, 1.0f);
        }

        // Emotion intent mapping
        float inten = std::clamp(emotion_intensity, 0.0f, 1.0f);
        if (inten > 0.01f) {
            if (emotion_name == "happy" || emotion_name == "excited" || emotion_name == "joy") {
                l2d_model_set_parameter(model, "ParamMouthForm", inten, 0.85f);
                l2d_model_set_parameter(model, "ParamEyeLSmile", inten, 0.85f);
                l2d_model_set_parameter(model, "ParamEyeRSmile", inten, 0.85f);
                l2d_model_set_parameter(model, "ParamCheek", inten * 0.5f, 0.7f);
            } else if (emotion_name == "shy" || emotion_name == "blush" || emotion_name == "affectionate") {
                l2d_model_set_parameter(model, "ParamCheek", inten, 0.9f);
                l2d_model_set_parameter(model, "ParamMouthForm", inten * 0.4f, 0.6f);
            } else if (emotion_name == "sad" || emotion_name == "worried") {
                l2d_model_set_parameter(model, "ParamBrowLY", -inten * 0.8f, 0.8f);
                l2d_model_set_parameter(model, "ParamBrowRY", -inten * 0.8f, 0.8f);
                l2d_model_set_parameter(model, "ParamMouthForm", -inten * 0.7f, 0.8f);
            } else if (emotion_name == "angry") {
                l2d_model_set_parameter(model, "ParamBrowLAngle", -inten, 0.85f);
                l2d_model_set_parameter(model, "ParamBrowRAngle", -inten, 0.85f);
                l2d_model_set_parameter(model, "ParamMouthForm", -inten * 0.6f, 0.8f);
            } else if (emotion_name == "surprised") {
                l2d_model_set_parameter(model, "ParamBrowLY", inten * 0.9f, 0.85f);
                l2d_model_set_parameter(model, "ParamBrowRY", inten * 0.9f, 0.85f);
                l2d_model_set_parameter(model, "ParamMouthOpenY", std::max(mouth_level, inten * 0.75f), 0.9f);
            }
        }
    }

    bool load_character(const std::string& character, uint32_t tex_scale, const std::vector<int>& extra_hidden, std::string& err) {
        if (!is_safe_character_id(character)) {
            err = "invalid character id: " + character;
            return false;
        }
        fs::path model_dir;
        if (!assets_root.empty()) {
            fs::path cand = fs::path(assets_root) / "live2d" / character;
            if (!find_model3_json(cand).empty()) model_dir = cand;
        }
        if (model_dir.empty() && !local_root.empty()) {
            fs::path cand = fs::path(local_root) / character;
            if (!find_model3_json(cand).empty()) model_dir = cand;
        }
        if (model_dir.empty()) {
            err = "Live2D model assets not found for character: " + character;
            return false;
        }
        fs::path model3_path = find_model3_json(model_dir);
        std::vector<uint8_t> model3_bytes;
        if (!read_file_bytes(model3_path, model3_bytes)) {
            err = "failed to read model3.json: " + model3_path.string();
            return false;
        }
        std::string model3_str(reinterpret_cast<const char*>(model3_bytes.data()), model3_bytes.size());
        std::string file_refs;
        if (!json_get_raw_field(model3_str, "FileReferences", file_refs)) {
            err = "model3.json missing FileReferences";
            return false;
        }
        std::string moc_rel = json_get_str(file_refs, "Moc");
        if (moc_rel.empty() || moc_rel.find("..") != std::string::npos) {
            err = "invalid Moc path in model3.json";
            return false;
        }
        std::vector<uint8_t> moc_bytes;
        if (!read_file_bytes(model_dir / moc_rel, moc_bytes)) {
            err = "failed to read moc3 file: " + moc_rel;
            return false;
        }

        // Parse Textures array
        std::vector<std::string> tex_paths;
        std::string tex_arr_raw;
        if (json_get_raw_field(file_refs, "Textures", tex_arr_raw)) {
            for (const auto& item : json_get_array_raw(tex_arr_raw)) {
                std::string rel;
                if (parse_json_string(item, 0, rel) && rel.find("..") == std::string::npos) {
                    tex_paths.push_back((model_dir / rel).string());
                }
            }
        }
        if (tex_paths.empty()) {
            err = "model3.json has no Textures";
            return false;
        }

        // Release previous model & GPU textures before loading next (zero VRAM leak!)
        destroy_model();

        std::vector<uint8_t> norm_model3 = normalize_cubism_json(model3_bytes);
        l2d_model* next = l2d_model_create(moc_bytes.data(), moc_bytes.size(), norm_model3.data(), norm_model3.size());
        if (!next) {
            err = "Cubism l2d_model_create failed";
            return false;
        }

        if (!renderer.load_textures(tex_paths, tex_scale, err, &last_tex_stats)) {
            l2d_model_destroy(next);
            return false;
        }

        // Apply per-character hidden drawables (matches `desktop-tauri/src-tauri/src/live2d_renderer/model.rs`:
        // hides natsume's 3 visible rectangular backdrop plates 101/102/104 without affecting hit-tests).
        std::vector<int> hidden = extra_hidden;
        if (character == "natsume") {
            hidden.push_back(101);
            hidden.push_back(102);
            hidden.push_back(104);
        }
        renderer.set_hidden_drawables(hidden);

        // Load Physics / Pose
        std::string phys_rel = json_get_str(file_refs, "Physics");
        if (!phys_rel.empty() && phys_rel.find("..") == std::string::npos) {
            std::vector<uint8_t> pb;
            if (read_file_bytes(model_dir / phys_rel, pb)) {
                auto npb = normalize_cubism_json(pb);
                l2d_model_load_physics(next, npb.data(), npb.size());
            }
        }
        std::string pose_rel = json_get_str(file_refs, "Pose");
        if (!pose_rel.empty() && pose_rel.find("..") == std::string::npos) {
            std::vector<uint8_t> pb;
            if (read_file_bytes(model_dir / pose_rel, pb)) {
                auto npb = normalize_cubism_json(pb);
                l2d_model_load_pose(next, npb.data(), npb.size());
            }
        }

        // Load Expressions
        expression_names.clear();
        std::string exp_arr;
        if (json_get_raw_field(file_refs, "Expressions", exp_arr)) {
            for (const auto& eobj : json_get_array_raw(exp_arr)) {
                std::string ename = json_get_str(eobj, "Name");
                std::string efile = json_get_str(eobj, "File");
                if (!ename.empty() && !efile.empty() && efile.find("..") == std::string::npos) {
                    std::vector<uint8_t> eb;
                    if (read_file_bytes(model_dir / efile, eb)) {
                        auto neb = normalize_cubism_json(eb);
                        if (l2d_model_add_expression(next, ename.c_str(), neb.data(), neb.size()) == 0) {
                            expression_names.push_back(ename);
                        }
                    }
                }
            }
        }

        // Load Motions
        motion_groups.clear();
        std::string mot_obj;
        if (json_get_raw_field(file_refs, "Motions", mot_obj)) {
            for (const auto& kv : json_get_object_entries(mot_obj)) {
                auto items = json_get_array_raw(kv.second);
                int idx = 0;
                bool any = false;
                for (const auto& mobj : items) {
                    std::string mfile = json_get_str(mobj, "File");
                    if (!mfile.empty() && mfile.find("..") == std::string::npos) {
                        std::vector<uint8_t> mb;
                        if (read_file_bytes(model_dir / mfile, mb)) {
                            auto nmb = normalize_cubism_json(mb);
                            if (l2d_model_add_motion(next, kv.first.c_str(), idx, nmb.data(), nmb.size()) == 0) {
                                any = true;
                            }
                        }
                    }
                    ++idx;
                }
                if (any) motion_groups.push_back(kv.first);
            }
        }

        // Parse LipSync group param IDs
        lip_sync_params.clear();
        std::string groups_raw;
        if (json_get_raw_field(model3_str, "Groups", groups_raw)) {
            for (const auto& gobj : json_get_array_raw(groups_raw)) {
                if (json_get_str(gobj, "Name") == "LipSync") {
                    std::string ids_raw;
                    if (json_get_raw_field(gobj, "Ids", ids_raw)) {
                        for (const auto& id_item : json_get_array_raw(ids_raw)) {
                            std::string pid;
                            if (parse_json_string(id_item, 0, pid)) lip_sync_params.push_back(pid);
                        }
                    }
                }
            }
        }

        model = next;
        current_character = character;
        texture_scale = tex_scale;
        first_frame_sent = false;
        // Start Idle motion by default if present, and step 1 initial update so geometry is valid
        l2d_model_start_motion(model, "Idle", 0, 1);
        l2d_model_update(model, 1.0f / 60.0f);
        return true;
    }

    void destroy_model() {
        if (model) {
            l2d_model_destroy(model);
            model = nullptr;
        }
        renderer.release_model_resources();
        current_character.clear();
        expression_names.clear();
        motion_groups.clear();
        lip_sync_params.clear();
    }
};

int main(int argc, char** argv) {
    (void)argc; (void)argv;
    Live2DRuntimeState state;
    std::string init_err;
    if (!state.renderer.initialize(init_err)) {
        emit_event("aics:live2d:stopped", "{\"reason\":\"" + json_escape(init_err) + "\"}");
        return 1;
    }

    std::mutex q_mtx;
    std::queue<std::string> cmd_queue;
    std::atomic<bool> stdin_eof{ false };
    HANDLE wake_event = CreateEventW(NULL, FALSE, FALSE, NULL);

    std::thread reader([&]() {
        std::string line;
        while (std::getline(std::cin, line)) {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (!line.empty()) {
                {
                    std::lock_guard<std::mutex> lk(q_mtx);
                    cmd_queue.push(std::move(line));
                }
                if (wake_event) SetEvent(wake_event);
            }
        }
        stdin_eof.store(true);
        if (wake_event) SetEvent(wake_event);
    });

    bool running = true;
    auto last_tick = std::chrono::steady_clock::now();
    auto last_alpha_emit = std::chrono::steady_clock::now() - std::chrono::seconds(1);

    while (running) {
        state.renderer.pump_window_messages();

        std::vector<std::string> batch;
        {
            std::lock_guard<std::mutex> lk(q_mtx);
            while (!cmd_queue.empty()) {
                batch.push_back(std::move(cmd_queue.front()));
                cmd_queue.pop();
            }
        }

        for (const auto& line : batch) {
            uint64_t id = (uint64_t)json_get_num(line, "id", 0.0);
            std::string cmd_raw;
            if (!json_get_raw_field(line, "command", cmd_raw)) {
                emit_reply_err(id, "missing command field");
                continue;
            }
            std::string ctype = json_get_str(cmd_raw, "type");

            if (ctype == "initialize") {
                state.assets_root = json_get_str(cmd_raw, "assets_root", json_get_str(cmd_raw, "assetsRoot"));
                state.local_root = json_get_str(cmd_raw, "local_root", json_get_str(cmd_raw, "localRoot"));
                state.cache_root = json_get_str(cmd_raw, "cache_root", json_get_str(cmd_raw, "cacheRoot"));
                if (state.cache_root.empty() && !state.local_root.empty()) {
                    state.cache_root = (fs::path(state.local_root).parent_path() / "cache" / "live2d-bc7-v1").string();
                }
                if (state.cache_root.empty()) {
                    const char* la = std::getenv("LOCALAPPDATA");
                    if (la && *la) {
                        state.cache_root = (fs::path(la) / "com.aics.studio" / "cache" / "live2d-bc7-v1").string();
                    }
                }
                state.renderer.set_cache_root(state.cache_root);
                emit_reply_ok(id, "{\"ok\":true,\"adapter\":\"" + json_escape(state.renderer.adapter_name()) + "\",\"backend\":\"d3d11-dcomp-cubism5\",\"cacheRoot\":\"" + json_escape(state.cache_root) + "\"}");
            } else if (ctype == "setCharacter") {
                std::string ch = json_get_str(cmd_raw, "character", "nene");
                uint32_t ts = (uint32_t)json_get_num(cmd_raw, "texture_scale", json_get_num(cmd_raw, "textureScale", 1.0));
                std::vector<int> extra_hidden;
                std::string adapter_raw;
                if (json_get_raw_field(cmd_raw, "adapter", adapter_raw) && adapter_raw != "null") {
                    std::string hd_raw;
                    if (json_get_raw_field(adapter_raw, "hiddenDrawables", hd_raw)) {
                        for (const auto& item : json_get_array_raw(hd_raw)) {
                            try { extra_hidden.push_back(std::stoi(item)); } catch (...) {}
                        }
                    }
                }
                std::string err;
                if (state.load_character(ch, ts, extra_hidden, err)) {
                    std::ostringstream oss;
                    oss << "{\"ok\":true,\"character\":\"" << json_escape(ch)
                        << "\",\"drawables\":" << l2d_model_drawable_count(state.model)
                        << ",\"expressions\":" << state.expression_names.size()
                        << ",\"motions\":" << state.motion_groups.size()
                        << ",\"adapter\":\"" << json_escape(state.renderer.adapter_name())
                        << "\",\"textureFormat\":\"" << json_escape(state.renderer.texture_format_name())
                        << "\",\"vramBytes\":" << state.renderer.vram_estimate_bytes()
                        << ",\"cacheHits\":" << state.last_tex_stats.cache_hits
                        << ",\"cacheMisses\":" << state.last_tex_stats.cache_misses
                        << ",\"textureLoadMs\":" << state.last_tex_stats.load_ms << "}";
                    emit_reply_ok(id, oss.str());
                } else {
                    emit_reply_ok(id, "{\"ok\":false,\"error\":\"" + json_escape(err) + "\"}");
                }
            } else if (ctype == "setFrame") {
                std::string rect_raw;
                if (json_get_raw_field(cmd_raw, "rect", rect_raw)) {
                    state.rect_x = (int)json_get_num(rect_raw, "x", state.rect_x);
                    state.rect_y = (int)json_get_num(rect_raw, "y", state.rect_y);
                    state.rect_w = (int)json_get_num(rect_raw, "width", state.rect_w);
                    state.rect_h = (int)json_get_num(rect_raw, "height", state.rect_h);
                }
                state.visible = json_get_bool(cmd_raw, "visible", state.visible);
                double op = json_get_num(cmd_raw, "opacity", -1.0);
                if (op >= 0.0) state.opacity = (float)(op > 1.0 ? op / 255.0 : op);
                std::string fr_raw;
                if (json_get_raw_field(cmd_raw, "framing", fr_raw) && fr_raw != "null") {
                    state.framing.zoom = (float)json_get_num(fr_raw, "zoom", state.framing.zoom);
                    state.framing.x = (float)json_get_num(fr_raw, "x", state.framing.x);
                    state.framing.y = (float)json_get_num(fr_raw, "y", state.framing.y);
                }
                intptr_t chwnd_raw = (intptr_t)json_get_num(cmd_raw, "companion_hwnd", json_get_num(cmd_raw, "companionHwnd", 0.0));
                std::string err;
                if (state.visible) {
                    if (!state.renderer.ensure_overlay_window((HWND)chwnd_raw, state.rect_x, state.rect_y, state.rect_w, state.rect_h, true, state.capture_excluded, err)) {
                        emit_reply_err(id, err);
                        continue;
                    }
                } else {
                    state.renderer.hide_overlay();
                }
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "playMotion") {
                std::string grp = json_get_str(cmd_raw, "group");
                int idx = (int)json_get_num(cmd_raw, "index", 0.0);
                std::string pri_s = json_get_str(cmd_raw, "priority", "normal");
                int pri = (pri_s == "force") ? 3 : ((pri_s == "idle") ? 1 : 2);
                if (!state.model) {
                    emit_reply_ok(id, "{\"ok\":false,\"error\":\"no model loaded\"}");
                } else {
                    int64_t h = l2d_model_start_motion(state.model, grp.c_str(), idx, pri);
                    if (h > 0) {
                        emit_reply_ok(id, "{\"ok\":true}");
                    } else {
                        emit_event("aics:live2d:motion-failed", "{\"group\":\"" + json_escape(grp) + "\",\"index\":" + std::to_string(idx) + ",\"reason\":\"motion_not_found_or_busy\"}");
                        emit_reply_ok(id, "{\"ok\":false,\"error\":\"motion could not start\"}");
                    }
                }
            } else if (ctype == "setExpression") {
                std::string nm = json_get_str(cmd_raw, "name");
                if (!state.model) {
                    emit_reply_ok(id, "{\"ok\":false,\"error\":\"no model loaded\"}");
                } else {
                    int64_t h = l2d_model_start_expression(state.model, nm.c_str(), 2);
                    if (h > 0) emit_reply_ok(id, "{\"ok\":true}");
                    else emit_reply_ok(id, "{\"ok\":false,\"error\":\"expression not found: " + json_escape(nm) + "\"}");
                }
            } else if (ctype == "setMouthLevel") {
                state.mouth_level = std::clamp((float)json_get_num(cmd_raw, "level", 0.0), 0.0f, 1.0f);
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "setEmotion") {
                state.emotion_name = json_get_str(cmd_raw, "name", "neutral");
                state.emotion_intensity = std::clamp((float)json_get_num(cmd_raw, "intensity", 0.0), 0.0f, 1.0f);
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "setGaze") {
                state.gaze_x = std::clamp((float)json_get_num(cmd_raw, "x", 0.0), -1.0f, 1.0f);
                state.gaze_y = std::clamp((float)json_get_num(cmd_raw, "y", 0.0), -1.0f, 1.0f);
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "setMaxFps") {
                uint32_t fps = (uint32_t)json_get_num(cmd_raw, "fps", 60.0);
                state.max_fps = (fps == 0) ? 0u : std::clamp(fps, 1u, 240u);
                emit_reply_ok(id, "{\"ok\":true,\"maxFps\":" + std::to_string(state.max_fps) + "}");
            } else if (ctype == "setCaptureExcluded") {
                state.capture_excluded = json_get_bool(cmd_raw, "excluded", false);
                state.renderer.set_capture_excluded(state.capture_excluded);
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "setInferencePressure") {
                state.inference_pressure = json_get_bool(cmd_raw, "busy", false);
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "hitTest") {
                float nx = (float)json_get_num(cmd_raw, "x", 0.5);
                float ny = (float)json_get_num(cmd_raw, "y", 0.5);
                std::string areas = "[";
                bool first = true;
                if (state.model) {
                    float tf[4];
                    state.renderer.compute_transform(state.model, (uint32_t)std::max(1, state.rect_w), (uint32_t)std::max(1, state.rect_h), state.framing, tf);
                    float cx = ((nx * 2.0f - 1.0f) - tf[2]) / (tf[0] != 0.0f ? tf[0] : 1.0f);
                    float cy = ((1.0f - ny * 2.0f) - tf[3]) / (tf[1] != 0.0f ? tf[1] : 1.0f);
                    int hc = l2d_model_hit_area_count(state.model);
                    for (int h = 0; h < hc; ++h) {
                        const char* nm = l2d_model_hit_area_name(state.model, h);
                        if (nm && l2d_model_hit_test(state.model, nm, cx, cy)) {
                            if (!first) areas += ",";
                            areas += "\"" + json_escape(nm) + "\"";
                            first = false;
                        }
                    }
                }
                areas += "]";
                emit_reply_ok(id, "{\"areas\":" + areas + "}");
            } else if (ctype == "snapshot") {
                std::string path = json_get_str(cmd_raw, "path");
                uint32_t w = (uint32_t)json_get_num(cmd_raw, "width", 512.0);
                uint32_t h = (uint32_t)json_get_num(cmd_raw, "height", 768.0);
                if (!state.model) {
                    emit_reply_err(id, "no model loaded");
                } else {
                    state.apply_intent_parameters();
                    l2d_model_update(state.model, 1.0f / 60.0f);
                    L2dRenderStats st{};
                    std::string err;
                    if (state.renderer.render_snapshot_png(state.model, w, h, state.framing, path, st, err)) {
                        state.last_stats = st;
                        state.frames_rendered++;
                        std::ostringstream oss;
                        oss << "{\"ok\":true,\"path\":\"" << json_escape(path)
                            << "\",\"adapter\":\"" << json_escape(state.renderer.adapter_name())
                            << "\",\"width\":" << st.width << ",\"height\":" << st.height
                            << ",\"drawCalls\":" << st.draw_calls << ",\"maskPasses\":" << st.mask_passes
                            << ",\"totalVertices\":" << st.total_vertices
                            << ",\"opaquePixels\":" << st.opaque_pixels << ",\"totalPixels\":" << st.total_pixels
                            << ",\"textureFormat\":\"" << json_escape(state.renderer.texture_format_name()) << "\""
                            << ",\"vramBytes\":" << st.vram_estimate_bytes
                            << ",\"renderMs\":" << st.render_ms << "}";
                        emit_reply_ok(id, oss.str());
                    } else {
                        emit_reply_err(id, err);
                    }
                }
            } else if (ctype == "getState") {
                std::ostringstream oss;
                oss << "{\"ok\":true,\"character\":\"" << json_escape(state.current_character)
                    << "\",\"loaded\":" << (state.model ? "true" : "false")
                    << ",\"visible\":" << (state.visible ? "true" : "false")
                    << ",\"maxFps\":" << state.max_fps
                    << ",\"framesRendered\":" << state.frames_rendered
                    << ",\"adapter\":\"" << json_escape(state.renderer.adapter_name())
                    << "\",\"textureFormat\":\"" << json_escape(state.renderer.texture_format_name())
                    << "\",\"vramBytes\":" << state.renderer.vram_estimate_bytes() << "}";
                emit_reply_ok(id, oss.str());
            } else if (ctype == "destroy") {
                state.destroy_model();
                state.renderer.hide_overlay();
                state.visible = false;
                emit_reply_ok(id, "{\"ok\":true}");
            } else if (ctype == "shutdown") {
                state.destroy_model();
                emit_reply_ok(id, "{\"ok\":true}");
                running = false;
            } else {
                emit_reply_err(id, "unknown Live2D command: " + ctype);
            }
        }

        if (!running || (stdin_eof.load() && batch.empty())) break;

        // Frame-paced overlay rendering when visible and not paused
        auto now = std::chrono::steady_clock::now();
        double dt_ms = std::chrono::duration<double, std::milli>(now - last_tick).count();
        uint32_t eff_fps = state.inference_pressure ? std::min(state.max_fps, 15u) : state.max_fps;
        double frame_interval_ms = (eff_fps > 0) ? (1000.0 / (double)eff_fps) : 1000.0;
        bool active_render = (state.model != nullptr && state.visible && eff_fps > 0);

        if (active_render && dt_ms >= frame_interval_ms) {
            float dt_sec = (float)std::clamp(dt_ms / 1000.0, 0.001, 0.1);
            last_tick = now;
            state.apply_intent_parameters();
            l2d_model_update(state.model, dt_sec);
            L2dRenderStats st{};
            if (state.renderer.render_to_overlay(state.model, state.framing, state.opacity, &st)) {
                state.last_stats = st;
                state.frames_rendered++;
                if (!state.first_frame_sent) {
                    state.first_frame_sent = true;
                    emit_event("aics:live2d:first-frame", "{\"character\":\"" + json_escape(state.current_character) + "\"}");
                }
                // Emit compact 64x96 (768 B) per-pixel alpha bitmask to desktop shell for click-through hit-testing
                if (std::chrono::duration<double, std::milli>(now - last_alpha_emit).count() >= 250.0) {
                    last_alpha_emit = now;
                    std::vector<uint8_t> bits;
                    if (state.renderer.capture_alpha_mask_bits(64u, 96u, bits)) {
                        std::ostringstream aoss;
                        aoss << "{\"rect\":{\"x\":" << state.rect_x << ",\"y\":" << state.rect_y
                             << ",\"width\":" << state.rect_w << ",\"height\":" << state.rect_h
                             << "},\"maskWidth\":64,\"maskHeight\":96,\"bitsB64\":\"" << base64_encode(bits) << "\"}";
                        emit_event("aics:live2d:alpha-mask", aoss.str());
                    }
                }
            }
        }

        // Event-driven wait: wake immediately on stdin command, EOF, or Win32 window message;
        // sleep INFINITE when hidden/paused/unloaded (0 Hz), or exact remaining frame budget when rendering.
        bool has_pending = false;
        {
            std::lock_guard<std::mutex> lk(q_mtx);
            has_pending = !cmd_queue.empty();
        }
        if (!has_pending && !stdin_eof.load()) {
            DWORD wait_ms = INFINITE;
            if (active_render) {
                auto after = std::chrono::steady_clock::now();
                double elapsed_ms = std::chrono::duration<double, std::milli>(after - last_tick).count();
                double rem_ms = frame_interval_ms - elapsed_ms;
                wait_ms = (rem_ms <= 0.5) ? 0u : (DWORD)std::ceil(rem_ms);
            }
            if (wait_ms > 0u) {
                if (wake_event) {
                    MsgWaitForMultipleObjects(1u, &wake_event, FALSE, wait_ms, QS_ALLINPUT);
                } else {
                    MsgWaitForMultipleObjects(0u, NULL, FALSE, wait_ms, QS_ALLINPUT);
                }
            }
        }
    }

    state.destroy_model();
    state.renderer.shutdown();
    if (reader.joinable()) reader.detach();
    return 0;
}
