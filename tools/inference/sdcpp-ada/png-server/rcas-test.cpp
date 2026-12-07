#include "huiyu_rcas.h"
#include "huiyu_job_poll.h"

#include <array>
#include <iostream>
#include <string_view>

int main() {
    if (huiyu::preview_cursor("0") != 0 || huiyu::preview_cursor("12") != 12) {
        std::cerr << "Invalid preview cursor parsing\n";
        return 1;
    }
    for (const auto invalid : {"", "-1", "+1", "3.5", "4x", "9999999999999999999"}) {
        if (huiyu::preview_cursor(invalid) != -1) {
            std::cerr << "Accepted invalid preview cursor: " << invalid << '\n';
            return 1;
        }
    }
    if (huiyu::new_preview(8, 1, 8, 1) || !huiyu::new_preview(9, 1, 8, 1) ||
        !huiyu::new_preview(1, 2, 8, 1) || huiyu::new_preview(1, 2, 8, -1)) {
        std::cerr << "Preview cursor failed across sampling passes\n";
        return 1;
    }
    float strength = 0.0f;
    if (!huiyu::parse_rcas_strength("0.75", strength) || strength != 0.75f) {
        return 1;
    }
    for (const auto invalid : {"", "nan", "inf", "-0.1", "1.2", "0.75f", "0.5 0.75"}) {
        if (huiyu::parse_rcas_strength(invalid, strength)) {
            std::cerr << "Accepted invalid strength: " << invalid << '\n';
            return 1;
        }
    }

    std::array<uint8_t, 36> source, expected;
    source.fill(128);
    std::fill_n(source.begin() + 16, 3, 160);
    expected.fill(128);
    std::fill_n(expected.begin() + 16, 3, 201);
    for (const size_t neighbor : {4, 12, 20, 28}) {
        std::fill_n(expected.begin() + neighbor, 3, 108);
    }
    const auto sharpened = huiyu::sharpen_rcas(source.data(), 3, 3, 4, 0.75f);
    if (sharpened != std::vector<uint8_t>(expected.begin(), expected.end()) ||
        huiyu::sharpen_rcas(source.data(), 3, 3, 4, 0.0f) !=
            std::vector<uint8_t>(source.begin(), source.end())) {
        std::cerr << "RCAS pixel fixture differs from the Rust reference\n";
        return 1;
    }
    const auto png = huiyu::encode_rgb_png(sharpened.data(), 3, 3, 4, "test recipe");
    const std::string_view bytes(reinterpret_cast<const char*>(png.data()), png.size());
    if (bytes.size() < 80 || bytes.substr(0, 8) != "\x89PNG\r\n\x1a\n" ||
        bytes.find(std::string_view("tEXtparameters\0test recipe", 26)) == std::string_view::npos) {
        std::cerr << "RCAS PNG lost its format or embedded generation parameters\n";
        return 1;
    }
}
