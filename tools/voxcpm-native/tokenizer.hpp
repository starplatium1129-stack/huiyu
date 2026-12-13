#pragma once
#include "voxcpm.h"
#include <queue>
#include <unordered_set>

namespace voxcpm {

// Pure C++ implementation of VoxCPM2's HuggingFace BPE tokenizer.json
// plus mask_multichar_chinese_tokens (splitting multi-char CJK tokens into single chars).
class Tokenizer {
public:
    void load(const fs::path &tokenizerJsonPath) {
        std::ifstream f(tokenizerJsonPath, std::ios::binary);
        require(f.is_open(), "Cannot open tokenizer.json: " + tokenizerJsonPath.u8string());
        Json doc = Json::parse(f);

        vocab_.clear();
        idToToken_.clear();
        merges_.clear();
        addedTokens_.clear();
        multicharCjkTokens_.clear();

        const auto &model = doc.at("model");
        require(model.at("type").get<string>() == "BPE", "Expected BPE tokenizer");
        byteFallback_ = model.value("byte_fallback", true);

        const auto &vocabObj = model.at("vocab");
        int maxId = 0;
        for (auto it = vocabObj.begin(); it != vocabObj.end(); ++it) {
            int id = it.value().get<int>();
            if (id > maxId) maxId = id;
        }
        if (doc.contains("added_tokens") && doc["added_tokens"].is_array()) {
            for (const auto &at : doc["added_tokens"]) {
                int id = at.at("id").get<int>();
                if (id > maxId) maxId = id;
            }
        }
        idToToken_.resize(size_t(maxId) + 1);
        vocab_.reserve(vocabObj.size() + 32);

        for (auto it = vocabObj.begin(); it != vocabObj.end(); ++it) {
            const string &tok = it.key();
            int id = it.value().get<int>();
            vocab_[tok] = id;
            if (id >= 0 && size_t(id) < idToToken_.size()) idToToken_[size_t(id)] = tok;
        }

        if (doc.contains("added_tokens") && doc["added_tokens"].is_array()) {
            for (const auto &at : doc["added_tokens"]) {
                int id = at.at("id").get<int>();
                string content = at.at("content").get<string>();
                vocab_[content] = id;
                if (id >= 0 && size_t(id) < idToToken_.size()) idToToken_[size_t(id)] = content;
                addedTokens_.push_back({content, id});
            }
            // Match longer added tokens first
            std::sort(addedTokens_.begin(), addedTokens_.end(),
                      [](const auto &a, const auto &b) { return a.first.size() > b.first.size(); });
        }

        string unkStr = model.value("unk_token", string("<unk>"));
        auto unkIt = vocab_.find(unkStr);
        unkId_ = (unkIt != vocab_.end()) ? unkIt->second : 0;

        for (int b = 0; b < 256; ++b) {
            char buf[8];
            std::snprintf(buf, sizeof(buf), "<0x%02X>", b);
            auto it = vocab_.find(buf);
            byteTokenIds_[b] = (it != vocab_.end()) ? it->second : unkId_;
        }

        const auto &mergesArr = model.at("merges");
        merges_.reserve(mergesArr.size() * 2);
        int rank = 0;
        for (const auto &entry : mergesArr) {
            string a, b;
            if (entry.is_string()) {
                const string &s = entry.get_ref<const string &>();
                size_t sp = s.find(' ');
                if (sp == string::npos) continue;
                a = s.substr(0, sp);
                b = s.substr(sp + 1);
            } else if (entry.is_array() && entry.size() == 2) {
                a = entry[0].get<string>();
                b = entry[1].get<string>();
            } else {
                continue;
            }
            auto itA = vocab_.find(a);
            auto itB = vocab_.find(b);
            auto itAB = vocab_.find(a + b);
            if (itA != vocab_.end() && itB != vocab_.end() && itAB != vocab_.end()) {
                uint64_t key = pairKey(itA->second, itB->second);
                if (merges_.find(key) == merges_.end()) {
                    merges_[key] = {rank, itAB->second};
                }
            }
            ++rank;
        }

        // Precompute multi-character pure CJK tokens (U+4E00..U+9FFF, len >= 2)
        // matching voxcpm/model/utils.py::mask_multichar_chinese_tokens
        for (const auto &kv : vocab_) {
            const string &tok = kv.first;
            auto cps = decodeUtf8(tok);
            if (cps.size() >= 2) {
                bool allCjk = true;
                for (uint32_t cp : cps) {
                    if (cp < 0x4E00u || cp > 0x9FFFu) {
                        allCjk = false;
                        break;
                    }
                }
                if (allCjk) multicharCjkTokens_.insert(tok);
            }
        }
    }

    std::vector<int> encode(const string &text) const {
        if (text.empty()) return {};

        // 1. Split around added_tokens (exact literal match)
        std::vector<int> rawIds;
        size_t pos = 0;
        size_t plainStart = 0;
        while (pos < text.size()) {
            int matchedId = -1;
            size_t matchedLen = 0;
            for (const auto &at : addedTokens_) {
                if (pos + at.first.size() <= text.size() &&
                    text.compare(pos, at.first.size(), at.first) == 0) {
                    matchedId = at.second;
                    matchedLen = at.first.size();
                    break;
                }
            }
            if (matchedId >= 0) {
                if (pos > plainStart) {
                    encodePlainSegment(text.substr(plainStart, pos - plainStart), rawIds);
                }
                rawIds.push_back(matchedId);
                pos += matchedLen;
                plainStart = pos;
            } else {
                ++pos;
            }
        }
        if (plainStart < text.size()) {
            encodePlainSegment(text.substr(plainStart), rawIds);
        }

        // 2. Apply mask_multichar_chinese_tokens
        static const string kSp = "\xE2\x96\x81"; // U+2581 LOWER ONE EIGHTH BLOCK
        std::vector<int> out;
        out.reserve(rawIds.size() + 16);
        for (int id : rawIds) {
            const string &tok = (id >= 0 && size_t(id) < idToToken_.size()) ? idToToken_[size_t(id)] : string();
            string clean = removeAll(tok, kSp);
            if (!clean.empty() && multicharCjkTokens_.find(clean) != multicharCjkTokens_.end()) {
                auto cps = decodeUtf8(clean);
                for (uint32_t cp : cps) {
                    string ch = encodeUtf8(cp);
                    auto it = vocab_.find(ch);
                    out.push_back(it != vocab_.end() ? it->second : unkId_);
                }
            } else {
                out.push_back(id);
            }
        }
        return out;
    }

private:
    struct MergeInfo {
        int rank;
        int mergedId;
    };

    static uint64_t pairKey(int a, int b) {
        return (uint64_t(uint32_t(a)) << 32) | uint64_t(uint32_t(b));
    }

    static std::vector<uint32_t> decodeUtf8(const string &s) {
        std::vector<uint32_t> out;
        size_t i = 0;
        const size_t n = s.size();
        while (i < n) {
            unsigned char c = static_cast<unsigned char>(s[i]);
            uint32_t cp = 0;
            size_t len = 1;
            if ((c & 0x80) == 0) {
                cp = c;
                len = 1;
            } else if ((c & 0xE0) == 0xC0 && i + 1 < n) {
                cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(s[i + 1]) & 0x3Fu);
                len = 2;
            } else if ((c & 0xF0) == 0xE0 && i + 2 < n) {
                cp = ((c & 0x0Fu) << 12) |
                     ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                     (static_cast<unsigned char>(s[i + 2]) & 0x3Fu);
                len = 3;
            } else if ((c & 0xF8) == 0xF0 && i + 3 < n) {
                cp = ((c & 0x07u) << 18) |
                     ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                     ((static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                     (static_cast<unsigned char>(s[i + 3]) & 0x3Fu);
                len = 4;
            } else {
                cp = 0xFFFDu;
                len = 1;
            }
            out.push_back(cp);
            i += len;
        }
        return out;
    }

    static string encodeUtf8(uint32_t cp) {
        string s;
        if (cp < 0x80) {
            s.push_back(char(cp));
        } else if (cp < 0x800) {
            s.push_back(char(0xC0 | (cp >> 6)));
            s.push_back(char(0x80 | (cp & 0x3F)));
        } else if (cp < 0x10000) {
            s.push_back(char(0xE0 | (cp >> 12)));
            s.push_back(char(0x80 | ((cp >> 6) & 0x3F)));
            s.push_back(char(0x80 | (cp & 0x3F)));
        } else {
            s.push_back(char(0xF0 | (cp >> 18)));
            s.push_back(char(0x80 | ((cp >> 12) & 0x3F)));
            s.push_back(char(0x80 | ((cp >> 6) & 0x3F)));
            s.push_back(char(0x80 | (cp & 0x3F)));
        }
        return s;
    }

    static string removeAll(const string &s, const string &sub) {
        if (sub.empty()) return s;
        string out;
        out.reserve(s.size());
        size_t pos = 0;
        for (;;) {
            size_t found = s.find(sub, pos);
            if (found == string::npos) {
                out.append(s, pos, string::npos);
                break;
            }
            out.append(s, pos, found - pos);
            pos = found + sub.size();
        }
        return out;
    }

    struct Symbol {
        int id = -1;
        int prev = -1;
        int next = -1;
        bool alive = true;
    };

    struct HeapEntry {
        int rank;
        int left;
        int right;
        int mergedId;
        bool operator>(const HeapEntry &o) const {
            if (rank != o.rank) return rank > o.rank;
            return left > o.left;
        }
    };

    void encodePlainSegment(const string &seg, std::vector<int> &out) const {
        if (seg.empty()) return;
        // Normalizer: Prepend("▁"), Replace(" ", "▁")
        static const string kSp = "\xE2\x96\x81";
        string norm;
        norm.reserve(seg.size() + 32);
        norm.append(kSp);
        for (char c : seg) {
            if (c == ' ') norm.append(kSp);
            else norm.push_back(c);
        }

        // Convert UTF-8 codepoints to initial symbols (with byte_fallback)
        std::vector<Symbol> syms;
        syms.reserve(norm.size());
        size_t i = 0;
        const size_t n = norm.size();
        while (i < n) {
            unsigned char c = static_cast<unsigned char>(norm[i]);
            size_t len = 1;
            if ((c & 0x80) == 0) len = 1;
            else if ((c & 0xE0) == 0xC0 && i + 1 < n) len = 2;
            else if ((c & 0xF0) == 0xE0 && i + 2 < n) len = 3;
            else if ((c & 0xF8) == 0xF0 && i + 3 < n) len = 4;
            string piece = norm.substr(i, len);
            auto it = vocab_.find(piece);
            if (it != vocab_.end()) {
                int idx = int(syms.size());
                syms.push_back({it->second, idx - 1, idx + 1, true});
            } else if (byteFallback_) {
                for (size_t b = 0; b < len; ++b) {
                    int idx = int(syms.size());
                    unsigned char bv = static_cast<unsigned char>(piece[b]);
                    syms.push_back({byteTokenIds_[bv], idx - 1, idx + 1, true});
                }
            } else {
                int idx = int(syms.size());
                syms.push_back({unkId_, idx - 1, idx + 1, true});
            }
            i += len;
        }
        if (syms.empty()) return;
        syms.back().next = -1;

        // Priority-queue BPE merge (O(N log N), identical tie-breaking to HF tokenizers)
        std::priority_queue<HeapEntry, std::vector<HeapEntry>, std::greater<HeapEntry>> pq;
        auto pushPair = [&](int left, int right) {
            if (left < 0 || right < 0) return;
            auto it = merges_.find(pairKey(syms[left].id, syms[right].id));
            if (it != merges_.end()) {
                pq.push({it->second.rank, left, right, it->second.mergedId});
            }
        };
        for (int idx = 0; idx + 1 < int(syms.size()); ++idx) {
            pushPair(idx, idx + 1);
        }

        while (!pq.empty()) {
            HeapEntry top = pq.top();
            pq.pop();
            if (!syms[top.left].alive || !syms[top.right].alive) continue;
            if (syms[top.left].next != top.right) continue;
            auto it = merges_.find(pairKey(syms[top.left].id, syms[top.right].id));
            if (it == merges_.end() || it->second.rank != top.rank) continue;

            // Merge right into left
            syms[top.left].id = top.mergedId;
            int nextIdx = syms[top.right].next;
            syms[top.left].next = nextIdx;
            syms[top.right].alive = false;
            if (nextIdx >= 0) syms[nextIdx].prev = top.left;

            if (syms[top.left].prev >= 0) pushPair(syms[top.left].prev, top.left);
            if (nextIdx >= 0) pushPair(top.left, nextIdx);
        }

        for (int cur = 0; cur >= 0; cur = syms[cur].next) {
            if (syms[cur].alive) out.push_back(syms[cur].id);
        }
    }

    std::unordered_map<string, int> vocab_;
    std::vector<string> idToToken_;
    std::unordered_map<uint64_t, MergeInfo> merges_;
    std::vector<std::pair<string, int>> addedTokens_;
    std::unordered_set<string> multicharCjkTokens_;
    int byteTokenIds_[256]{};
    int unkId_ = 0;
    bool byteFallback_ = true;
};

} // namespace voxcpm
