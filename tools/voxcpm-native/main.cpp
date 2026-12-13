#include "voxcpm.h"
#include "worker.hpp"
#include <cstdlib>
#include <iostream>
#include <sstream>

using namespace voxcpm;

namespace {

string getArg(int argc, char **argv, const string &flag, const string &def = "") {
    for (int i = 1; i + 1 < argc; ++i) {
        if (argv[i] == flag) return argv[i + 1];
    }
    return def;
}

bool hasFlag(int argc, char **argv, const string &flag) {
    for (int i = 1; i < argc; ++i) {
        if (argv[i] == flag) return true;
    }
    return false;
}

} // namespace

int main(int argc, char **argv) {
    try {
        SetConsoleOutputCP(CP_UTF8);
        SetConsoleCP(CP_UTF8);

        string modelDirStr = getArg(argc, argv, "--model-dir");
        require(!modelDirStr.empty(), "Missing --model-dir");
        fs::path modelDir = fs::u8path(modelDirStr);

        bool noGraph = hasFlag(argc, argv, "--no-cuda-graph");
        if (const char *envNoGraph = std::getenv("HUIYU_VOXCPM_NO_GRAPH")) {
            if (std::strcmp(envNoGraph, "1") == 0) noGraph = true;
        }

        string quantPref = getArg(argc, argv, "--quant", "");
        if (quantPref.empty()) {
            if (const char *envQuant = std::getenv("AICS_VOXCPM_QUANT")) {
                quantPref = envQuant;
            } else {
                quantPref = "auto";
            }
        }

        if (hasFlag(argc, argv, "--serve")) {
            ResidentWorker worker(modelDir, !noGraph, quantPref);
            return worker.run();
        }

        if (hasFlag(argc, argv, "--tokenize")) {
            string text = getArg(argc, argv, "--text");
            if (hasFlag(argc, argv, "--text-stdin")) {
                std::ostringstream ss;
                ss << std::cin.rdbuf();
                text = ss.str();
                while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) text.pop_back();
            }
            VoxCPM2Engine engine(modelDir, false);
            auto ids = engine.tokenize(text);
            Json out = {{"ids", ids}};
            std::cout << out.dump() << "\n";
            return 0;
        }

        if (hasFlag(argc, argv, "--test-vae-encode")) {
            string wavPath = getArg(argc, argv, "--wav");
            string padMode = getArg(argc, argv, "--pad", "right");
            string outBin = getArg(argc, argv, "--out");
            VoxCPM2Engine engine(modelDir, false);
            std::vector<float> feat;
            int patches = 0;
            engine.testAudioVaeEncode(fs::u8path(wavPath), padMode, feat, patches);
            std::ofstream f(fs::u8path(outBin), std::ios::binary);
            require(f.is_open(), "Cannot write VAE encode output");
            f.write(reinterpret_cast<const char *>(feat.data()), std::streamsize(feat.size() * sizeof(float)));
            Json out = {{"patches", patches}, {"floats", feat.size()}};
            std::cout << out.dump() << "\n";
            return 0;
        }

        if (hasFlag(argc, argv, "--test-vae-decode")) {
            string inBin = getArg(argc, argv, "--in");
            int frames = std::stoi(getArg(argc, argv, "--frames", "4"));
            string outBin = getArg(argc, argv, "--out");
            std::ifstream inf(fs::u8path(inBin), std::ios::binary);
            require(inf.is_open(), "Cannot read latent input");
            std::vector<float> latent(size_t(64) * frames);
            inf.read(reinterpret_cast<char *>(latent.data()), std::streamsize(latent.size() * 4));
            VoxCPM2Engine engine(modelDir, false);
            std::vector<float> audio;
            engine.testAudioVaeDecode(latent, frames, true, audio);
            std::ofstream f(fs::u8path(outBin), std::ios::binary);
            require(f.is_open(), "Cannot write VAE decode output");
            f.write(reinterpret_cast<const char *>(audio.data()), std::streamsize(audio.size() * sizeof(float)));
            Json out = {{"samples", audio.size()}};
            std::cout << out.dump() << "\n";
            return 0;
        }

        if (hasFlag(argc, argv, "--synthesize")) {
            auto tCold0 = Clock::now();
            VoxCPM2Engine engine(modelDir, !noGraph, quantPref);
            string loraPath = getArg(argc, argv, "--lora");
            string refAudio = getArg(argc, argv, "--ref-audio");
            string promptText = getArg(argc, argv, "--prompt-text");
            string text = getArg(argc, argv, "--text");
            string outWav = getArg(argc, argv, "--out");
            uint64_t seed = std::stoull(getArg(argc, argv, "--seed", "1234"));
            float speed = std::stof(getArg(argc, argv, "--speed", "1.0"));
            float cfgVal = std::stof(getArg(argc, argv, "--cfg", "2.0"));
            int steps = std::stoi(getArg(argc, argv, "--steps", "10"));
            int repeat = std::stoi(getArg(argc, argv, "--repeat", "1"));

            if (hasFlag(argc, argv, "--json-file")) {
                std::ifstream jf(fs::u8path(getArg(argc, argv, "--json-file")), std::ios::binary);
                Json j = Json::parse(jf);
                if (j.contains("lora")) loraPath = j["lora"].get<string>();
                if (j.contains("ref_audio")) refAudio = j["ref_audio"].get<string>();
                if (j.contains("prompt_text")) promptText = j["prompt_text"].get<string>();
                if (j.contains("text")) text = j["text"].get<string>();
                if (j.contains("seed")) seed = j["seed"].get<uint64_t>();
                if (j.contains("speed")) speed = j["speed"].get<float>();
            }

            engine.preparePrompt(loraPath, refAudio, promptText);
            double coldLoadMs = msSince(tCold0);

            SynthesisRequest req;
            req.lora_weights_path = loraPath;
            req.ref_audio_path = refAudio;
            req.prompt_text = promptText;
            req.text = text;
            req.seed = seed;
            req.speed_factor = speed;
            req.cfg_value = cfgVal;
            req.inference_timesteps = steps;
            req.streaming = true;

            Json runs = Json::array();
            std::vector<int16_t> lastPcm;
            for (int r = 0; r < repeat; ++r) {
                lastPcm.clear();
                SynthesisStats st = engine.synthesize(req, [&](const int16_t *pcm, size_t cnt) {
                    lastPcm.insert(lastPcm.end(), pcm, pcm + cnt);
                    return true;
                });
                runs.push_back({
                    {"run", r},
                    {"prefillMs", st.prefill_ms},
                    {"firstChunkMs", st.first_chunk_ms},
                    {"totalMs", st.total_ms},
                    {"patches", st.patches},
                    {"samples", lastPcm.size()},
                    {"durationSec", double(lastPcm.size()) / 48000.0},
                    {"cudaGraph", st.cuda_graph_used},
                });
            }

            if (!outWav.empty()) {
                auto wav = buildWavBytes(lastPcm, 48000);
                fs::path op = fs::u8path(outWav);
                if (op.has_parent_path()) fs::create_directories(op.parent_path());
                std::ofstream wf(op, std::ios::binary);
                require(wf.is_open(), "Cannot open output WAV: " + outWav);
                wf.write(reinterpret_cast<const char *>(wav.data()), std::streamsize(wav.size()));
            }

            Json summary = {
                {"ok", true},
                {"coldLoadMs", coldLoadMs},
                {"cudaGraph", !noGraph},
                {"quant", engine.activeQuantMode()},
                {"vramAllocatedMib", double(engine.vramAllocatedBytes()) / (1024.0 * 1024.0)},
                {"runs", runs},
            };
            std::cout << summary.dump(2) << "\n";
            return 0;
        }

        fprintf(stderr, "Usage: huiyu-voxcpm2.exe --model-dir <dir> [--serve | --synthesize ... | --tokenize ...]\n");
        return 2;
    } catch (const std::exception &e) {
        fprintf(stderr, "VoxCPM2 native error: %s\n", e.what());
        return 1;
    }
}
