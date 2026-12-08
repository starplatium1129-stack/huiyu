// Compare both the quantized bytes and the FP32 scale of each row against
// sd.cpp's original CUDA implementation, including zero rows and odd row counts.
#define SD_CUDA_VENDOR_CUDA 1
#include "ada_h256.cuh"
#include <cstdio>
#include <cstdlib>
#include <random>
#include <vector>

using namespace sd_cuda::sd_convrot;

static void check(cudaError_t status) {
    if (status != cudaSuccess) {
        std::fprintf(stderr, "%s\n", cudaGetErrorString(status));
        std::exit(1);
    }
}

template<int K, Input Mode>
static void compare(const char* label, bool with_shift) {
    constexpr int rows = 513;
    constexpr int count = K * rows;
    constexpr int bytes = count + rows * sizeof(float);
    constexpr float eps = 1e-6f;
    std::vector<float> host(count + K * 3);
    std::mt19937 random(3326);
    std::uniform_real_distribution<float> value(-5.f, 5.f);
    for (size_t i = K; i < host.size(); ++i)
        host[i] = value(random);
    float* src;
    int8_t *ref, *out;
    check(cudaMalloc(&src, host.size() * sizeof(float)));
    check(cudaMalloc(&ref, bytes));
    check(cudaMalloc(&out, bytes));
    check(cudaMemcpy(src, host.data(), host.size() * sizeof(float), cudaMemcpyHostToDevice));
    const float* mod = src + count;
    const float* shift = with_shift ? mod + K : nullptr;
    const float* weight = mod + 2 * K;
    constexpr bool layer = Mode == Input::LayerNorm;
    constexpr bool rms = Mode == Input::RmsNorm;
    constexpr bool gelu = Mode == Input::Gelu;
    quantize<false, false, layer, false, !layer, float, false, rms, layer, false, gelu>
        <<<rows, layer ? 1024 : 256, K * sizeof(float)>>>(
            src, ref, reinterpret_cast<float*>(ref + count), K, rows, K, nullptr, K, K,
            nullptr, nullptr, mod, eps, 1.f, 0.f, weight, shift);
    check(cudaGetLastError());
    h256_register<K, Mode><<<rows, K / 16>>>(
        src, out, reinterpret_cast<float*>(out + count), mod, shift, eps, weight);
    check(cudaGetLastError());
    std::vector<int8_t> expected(bytes), actual(bytes);
    check(cudaMemcpy(expected.data(), ref, bytes, cudaMemcpyDeviceToHost));
    check(cudaMemcpy(actual.data(), out, bytes, cudaMemcpyDeviceToHost));
    if (expected != actual) {
        std::fprintf(stderr, "%s shift=%d mismatch\n", label, int(with_shift));
        std::exit(2);
    }
    std::printf("%s shift=%d matched %d bytes\n", label, int(with_shift), bytes);
    check(cudaFree(src));
    check(cudaFree(ref));
    check(cudaFree(out));
}

int main() {
    compare<2048, Input::Plain>("ConvRot", false);
    compare<8192, Input::Gelu>("GELU", false);
    compare<2560, Input::Plain>("Wide ConvRot", false);
    compare<10240, Input::Gelu>("Wide GELU", false);
    for (bool shift : {false, true}) {
        compare<2560, Input::LayerNorm>("Wide LayerNorm", shift);
        compare<2048, Input::LayerNorm>("Anima LayerNorm", shift);
        compare<3072, Input::RmsNorm>("MOSS RMSNorm", shift);
    }
}
