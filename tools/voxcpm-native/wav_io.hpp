#pragma once
#include "voxcpm.h"
#include <cmath>

namespace voxcpm {

struct WavData {
    int sampleRate = 0;
    std::vector<float> samples; // mono float32 in [-1, 1]
};

inline uint16_t readU16Le(const uint8_t *p) {
    return uint16_t(p[0]) | (uint16_t(p[1]) << 8);
}

inline uint32_t readU32Le(const uint8_t *p) {
    return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

inline WavData loadWavMono(const fs::path &path) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    require(f.is_open(), "Cannot open WAV file: " + path.u8string());
    std::streamsize sz = f.tellg();
    require(sz >= 44 && sz <= (256ll << 20), "Invalid WAV file size: " + path.u8string());
    std::vector<uint8_t> buf(static_cast<size_t>(sz));
    f.seekg(0);
    require(bool(f.read(reinterpret_cast<char *>(buf.data()), sz)), "Failed to read WAV file");
    require(std::memcmp(buf.data(), "RIFF", 4) == 0 && std::memcmp(buf.data() + 8, "WAVE", 4) == 0,
            "Not a RIFF WAVE file: " + path.u8string());

    uint16_t audioFormat = 0;
    uint16_t numChannels = 0;
    uint32_t sampleRate = 0;
    uint16_t bitsPerSample = 0;
    const uint8_t *dataPtr = nullptr;
    size_t dataBytes = 0;

    size_t pos = 12;
    while (pos + 8 <= buf.size()) {
        const uint8_t *hdr = buf.data() + pos;
        uint32_t chunkSize = readU32Le(hdr + 4);
        pos += 8;
        if (pos + chunkSize > buf.size()) chunkSize = uint32_t(buf.size() - pos);
        if (std::memcmp(hdr, "fmt ", 4) == 0 && chunkSize >= 16) {
            audioFormat = readU16Le(buf.data() + pos);
            numChannels = readU16Le(buf.data() + pos + 2);
            sampleRate = readU32Le(buf.data() + pos + 4);
            bitsPerSample = readU16Le(buf.data() + pos + 14);
            if (audioFormat == 0xFFFE && chunkSize >= 40) {
                audioFormat = readU16Le(buf.data() + pos + 24);
            }
        } else if (std::memcmp(hdr, "data", 4) == 0) {
            dataPtr = buf.data() + pos;
            dataBytes = chunkSize;
        }
        pos += chunkSize + (chunkSize & 1u);
    }

    require(dataPtr != nullptr && numChannels >= 1 && numChannels <= 8 && sampleRate >= 8000,
            "Invalid WAV format/data chunk: " + path.u8string());
    require(audioFormat == 1 || audioFormat == 3,
            "Unsupported WAV codec (expected PCM or IEEE float): " + path.u8string());

    size_t bytesPerSample = bitsPerSample / 8;
    require(bytesPerSample >= 2 && bytesPerSample <= 4, "Unsupported WAV bit depth");
    size_t frameStride = bytesPerSample * numChannels;
    size_t numFrames = dataBytes / frameStride;

    WavData out;
    out.sampleRate = int(sampleRate);
    out.samples.resize(numFrames);

    for (size_t i = 0; i < numFrames; ++i) {
        double sum = 0.0;
        const uint8_t *frame = dataPtr + i * frameStride;
        for (uint16_t ch = 0; ch < numChannels; ++ch) {
            const uint8_t *s = frame + ch * bytesPerSample;
            double v = 0.0;
            if (audioFormat == 1 && bitsPerSample == 16) {
                int16_t iv = int16_t(readU16Le(s));
                v = double(iv) / 32768.0;
            } else if (audioFormat == 1 && bitsPerSample == 24) {
                int32_t iv = int32_t(s[0]) | (int32_t(s[1]) << 8) | (int32_t(int8_t(s[2])) << 16);
                v = double(iv) / 8388608.0;
            } else if (audioFormat == 1 && bitsPerSample == 32) {
                int32_t iv = int32_t(readU32Le(s));
                v = double(iv) / 2147483648.0;
            } else if (audioFormat == 3 && bitsPerSample == 32) {
                float fv = 0.0f;
                std::memcpy(&fv, s, 4);
                v = double(fv);
            }
            sum += v;
        }
        out.samples[i] = float(sum / double(numChannels));
    }
    return out;
}

inline double besselI0(double x) {
    double sum = 1.0, term = 1.0;
    double half = x * 0.5;
    for (int k = 1; k <= 25; ++k) {
        term *= (half / k) * (half / k);
        sum += term;
        if (term < 1e-12 * sum) break;
    }
    return sum;
}

// High-quality Kaiser-windowed sinc resampler (matches librosa soxr_hq closely).
inline std::vector<float> resampleMono(const std::vector<float> &in, int srcRate, int dstRate) {
    if (in.empty() || srcRate == dstRate) return in;
    const double ratio = double(dstRate) / double(srcRate);
    const size_t outLen = size_t(std::ceil(double(in.size()) * ratio));
    std::vector<float> out(outLen, 0.0f);

    constexpr double kPi = 3.14159265358979323846;
    const double cutoff = std::min(1.0, ratio) * 0.95;
    const int halfWidth = (ratio < 1.0) ? int(std::ceil(32.0 / ratio)) : 32;
    constexpr double kBeta = 8.5;
    const double invI0 = 1.0 / besselI0(kBeta);

    // Fast path for exact 2:1 downsample (32kHz -> 16kHz, all studio character references!)
    if (srcRate == dstRate * 2) {
        const int hw = 48;
        std::vector<double> kernel(2 * hw + 1);
        double wsum = 0.0;
        for (int k = -hw; k <= hw; ++k) {
            double u = double(k) / double(hw);
            double win = besselI0(kBeta * std::sqrt(std::max(0.0, 1.0 - u * u))) * invI0;
            double x = double(k) * 0.475;
            double sinc = (k == 0) ? 1.0 : std::sin(kPi * x) / (kPi * x);
            kernel[k + hw] = sinc * win;
            wsum += kernel[k + hw];
        }
        for (double &v : kernel) v /= wsum;
        const int nIn = int(in.size());
        for (size_t i = 0; i < outLen; ++i) {
            int center = int(i) * 2;
            double acc = 0.0;
            int lo = std::max(-hw, -center);
            int hi = std::min(hw, nIn - 1 - center);
            for (int k = lo; k <= hi; ++k) {
                acc += double(in[center + k]) * kernel[k + hw];
            }
            out[i] = float(acc);
        }
        return out;
    }

    const int nIn = int(in.size());
    for (size_t i = 0; i < outLen; ++i) {
        double srcPos = double(i) / ratio;
        int center = int(std::floor(srcPos));
        int lo = std::max(0, center - halfWidth);
        int hi = std::min(nIn - 1, center + halfWidth);
        double acc = 0.0;
        double wsum = 0.0;
        for (int j = lo; j <= hi; ++j) {
            double d = double(j) - srcPos;
            double u = d / double(halfWidth);
            if (std::abs(u) >= 1.0) continue;
            double win = besselI0(kBeta * std::sqrt(std::max(0.0, 1.0 - u * u))) * invI0;
            double x = d * cutoff;
            double sinc = (std::abs(x) < 1e-9) ? 1.0 : std::sin(kPi * x) / (kPi * x);
            double w = sinc * win;
            acc += double(in[j]) * w;
            wsum += w;
        }
        out[i] = (wsum > 1e-12) ? float(acc / wsum) : 0.0f;
    }
    return out;
}

// Pitch-preserving WSOLA time-stretch for workbench speed_factor != 1.0 (rate > 1 = faster).
inline std::vector<float> timeStretchWsola(const std::vector<float> &in, float rate, int sampleRate) {
    if (in.empty() || std::abs(rate - 1.0f) < 1e-4f) return in;
    const int winLen = std::max(512, sampleRate / 25); // ~40 ms window
    const int synHop = winLen / 2;
    const int anaHop = std::max(1, int(std::round(double(synHop) * double(rate))));
    const int searchRange = synHop / 2;
    const int nIn = int(in.size());
    if (nIn <= winLen + searchRange) return in;

    const int outLen = std::max(1, int(std::round(double(nIn) / double(rate))));
    std::vector<float> out(size_t(outLen) + size_t(winLen), 0.0f);
    std::vector<float> norm(out.size(), 0.0f);

    constexpr double kPi = 3.14159265358979323846;
    std::vector<float> hann(winLen);
    for (int i = 0; i < winLen; ++i) {
        hann[i] = float(0.5 * (1.0 - std::cos(2.0 * kPi * double(i) / double(winLen))));
    }

    // Copy first frame
    for (int i = 0; i < winLen && i < nIn; ++i) {
        out[i] += in[i] * hann[i];
        norm[i] += hann[i];
    }

    int prevSrc = 0;
    for (int outPos = synHop; outPos < outLen; outPos += synHop) {
        int targetSrc = int(std::round(double(outPos) * double(rate)));
        int naturalNext = prevSrc + synHop;
        int bestSrc = std::clamp(targetSrc, 0, nIn - winLen);

        if (naturalNext + synHop <= nIn) {
            int lo = std::max(0, targetSrc - searchRange);
            int hi = std::min(nIn - winLen, targetSrc + searchRange);
            double bestCorr = -1e30;
            for (int cand = lo; cand <= hi; cand += 4) {
                double num = 0.0, denA = 1e-9, denB = 1e-9;
                for (int k = 0; k < synHop; k += 2) {
                    double a = in[naturalNext + k];
                    double b = in[cand + k];
                    num += a * b;
                    denA += a * a;
                    denB += b * b;
                }
                double corr = num / std::sqrt(denA * denB);
                if (corr > bestCorr) {
                    bestCorr = corr;
                    bestSrc = cand;
                }
            }
        }

        for (int i = 0; i < winLen; ++i) {
            out[outPos + i] += in[bestSrc + i] * hann[i];
            norm[outPos + i] += hann[i];
        }
        prevSrc = bestSrc;
    }

    out.resize(size_t(outLen));
    for (int i = 0; i < outLen; ++i) {
        if (norm[i] > 1e-6f) out[i] /= norm[i];
    }
    return out;
}

inline std::vector<uint8_t> buildWavBytes(const std::vector<int16_t> &pcm, int sampleRate) {
    uint32_t dataBytes = uint32_t(pcm.size() * sizeof(int16_t));
    uint32_t riffSize = 36 + dataBytes;
    uint32_t byteRate = uint32_t(sampleRate * 2);
    uint16_t blockAlign = 2;
    uint16_t bitsPerSample = 16;
    uint16_t audioFmt = 1;
    uint16_t channels = 1;
    uint32_t fmtSize = 16;
    uint32_t sr = uint32_t(sampleRate);

    std::vector<uint8_t> wav(44 + dataBytes);
    uint8_t *p = wav.data();
    std::memcpy(p + 0, "RIFF", 4);
    std::memcpy(p + 4, &riffSize, 4);
    std::memcpy(p + 8, "WAVEfmt ", 8);
    std::memcpy(p + 16, &fmtSize, 4);
    std::memcpy(p + 20, &audioFmt, 2);
    std::memcpy(p + 22, &channels, 2);
    std::memcpy(p + 24, &sr, 4);
    std::memcpy(p + 28, &byteRate, 4);
    std::memcpy(p + 32, &blockAlign, 2);
    std::memcpy(p + 34, &bitsPerSample, 2);
    std::memcpy(p + 36, "data", 4);
    std::memcpy(p + 40, &dataBytes, 4);
    if (dataBytes > 0) std::memcpy(p + 44, pcm.data(), dataBytes);
    return wav;
}

} // namespace voxcpm
