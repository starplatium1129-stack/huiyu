#pragma once
#include <algorithm>
#include <cstring>
#include <memory>
#include <utility>
namespace h3 {
struct Part {
    size_t offset;
    Blob blob;
    bool qkvCompact = false;
};
struct Layout {
    size_t size = 0;
    std::vector<Part> parts;
    size_t add(Blob blob, bool qkvCompact = false) {
        size_t offset = (size+255) & ~size_t(255);
        parts.push_back({offset,blob,qkvCompact});
        size = offset+(qkvCompact ? blob.bytes/3 : blob.bytes);
        return offset;
    }
};
struct Projection {
    int in, out, rank;
    size_t matrix, scales, down, up;
    bool compact = false;
    float scale = 1.f / 16;
};
struct Layer : Layout {
    bool main;
    Projection qkv, attn, expand, contract;
    size_t q, k, normA, normF, mod, bias;

    Layer(const Source &base, const Source &turbo, bool quant, int index) : main(quant) {
        string key = (quant ? "blocks." : "token_refiner.blocks.") + std::to_string(index) + ".";
        auto linear = [&](string suffix, int in, int out, int rank = 128, bool compact = false) {
            string path = key+suffix, lora = "diffusion_model."+path;
            Projection p{in,out,rank,0,0,0,0,compact};
            p.matrix = add(base.tensor(path+".weight",quant ? "I8" : "BF16",{out,in}));
            if (quant) p.scales = add(base.tensor(path+".weight_scale","F32",{out,1}));
            p.down = add(turbo.tensor(lora+".lora_A.weight","BF16",{rank,in}));
            p.up = add(turbo.tensor(lora+".lora_B.weight","BF16",{out,rank}), compact);
            float alpha;
            std::memcpy(&alpha,turbo.tensor(lora+".alpha","F32",{}).data,4);
            require(alpha == rank/16.f || alpha == float(rank), "unexpected Turbo strength");
            p.scale = alpha / float(rank);
            return p;
        };
        qkv = linear("attn.qkv_proj",H,3*A,384,true);
        attn = linear("attn.out_proj",A,H);
        expand = linear("mlp.fc1",H,2*F);
        contract = linear("mlp.fc2",F,H);
        q = add(base.tensor(key+"attn.q_norm.weight","BF16",{D}));
        k = add(base.tensor(key+"attn.k_norm.weight","BF16",{D}));
        normA = add(base.tensor(key+"norm1.weight","BF16",{H}));
        normF = add(base.tensor(key+"norm2.weight","BF16",{H}));
        if (quant) {
            mod = add(base.tensor(key+"adaln_proj.linear.weight","F16",{18*H,8}));
            bias = add(base.tensor(key+"adaln_proj.linear.bias","F16",{18*H}));
        }
    }
};

struct Device {
    size_t used = 0;
    template<class T> T *get(size_t n) {
        T *p;
        check(cudaMalloc(&p,n*sizeof(T)));
        owned.push_back(p);
        used += n*sizeof(T);
        return p;
    }
    template<class T> T *copy(const std::vector<T> &values) {
        auto p = get<T>(values.size());
        check(cudaMemcpy(p,values.data(),values.size()*sizeof(T),cudaMemcpyHostToDevice));
        return p;
    }
    template<class T> T *weight(Blob blob) {
        auto p = get<T>(blob.bytes/sizeof(T));
        check(cudaMemcpy(p,blob.data,blob.bytes,cudaMemcpyHostToDevice));
        return p;
    }
    ~Device() { for (void *p : owned) cudaFree(p); }
private:
    std::vector<void *> owned;
};
struct Event {
    cudaEvent_t value{};
    Event() { check(cudaEventCreateWithFlags(&value,cudaEventDisableTiming)); }
    ~Event() { cudaEventDestroy(value); }
    void record(cudaStream_t stream) { check(cudaEventRecord(value,stream)); }
    void wait(cudaStream_t stream) { check(cudaStreamWaitEvent(stream,value,0)); }
};
struct Slot {
    char *data = nullptr;
    Event ready, consumed;
    const Layer *tag = nullptr;
    template<class T> const T *at(size_t offset) const {
        return reinterpret_cast<const T *>(data+offset);
    }
};

// Host writes may only reuse a page after DMA. Device writes must also
// wait for the last GEMM reading the destination slot on the compute stream.
class Upload {
    static constexpr size_t page = 16ull<<20;
    char *host = nullptr;
    std::vector<char> scratch;
    int next = 0;
    Event copied[2];
    cudaStream_t stream{};
    static bool isZero(const char *p, size_t n) {
        const auto *w = reinterpret_cast<const uint64_t *>(p);
        for (size_t i = 0; i < n/8; ++i) if (w[i]) return false;
        return true;
    }
public:
    size_t bytes = 0;
    Upload() : scratch(size_t(A)*384*2) {
        check(cudaStreamCreateWithFlags(&stream,cudaStreamNonBlocking));
        check(cudaMallocHost(&host,2*page));
    }
    ~Upload() {
        cudaStreamSynchronize(stream);
        cudaFreeHost(host);
        cudaStreamDestroy(stream);
    }
    void stage(Slot &slot, const Layer &layer, bool mapped = false) {
        if (slot.tag != &layer) {
            slot.consumed.wait(stream);
            for (const auto &part : layer.parts) {
                const auto &blob = part.blob;
                if (part.qkvCompact) {
                    // Comfy fuses Q/K/V rank-128 LoRA B into a [3*A, 384] block-diagonal matrix.
                    // Verify off-diagonal blocks are exact bit-zero and pack the 3 [A, 128] blocks.
                    constexpr size_t rowBytes = 384*2, diagBytes = 128*2, groupBytes = size_t(A)*rowBytes;
                    constexpr size_t packedBytes = size_t(3)*A*diagBytes;
                    require(blob.bytes == 3*groupBytes && packedBytes <= page, "unexpected QKV LoRA B");
                    char *dest = host+next*page;
                    check(cudaEventSynchronize(copied[next].value));
                    for (int g = 0; g < 3; ++g) {
                        const char *src = nullptr;
                        if (mapped) {
                            src = static_cast<const char *>(blob.data)+size_t(g)*groupBytes;
                        } else {
                            blob.reader->read(scratch.data(),blob.offset+size_t(g)*groupBytes,groupBytes);
                            src = scratch.data();
                        }
                        for (int r = 0; r < A; ++r) {
                            const char *row = src+size_t(r)*rowBytes;
                            if (g > 0) require(isZero(row,size_t(g)*diagBytes),"non-diagonal QKV LoRA");
                            if (g < 2) require(isZero(row+size_t(g+1)*diagBytes,size_t(2-g)*diagBytes),"non-diagonal QKV LoRA");
                            std::memcpy(dest+(size_t(g)*A+r)*diagBytes,row+size_t(g)*diagBytes,diagBytes);
                        }
                    }
                    check(cudaMemcpyAsync(slot.data+part.offset,dest,packedBytes,cudaMemcpyHostToDevice,stream));
                    copied[next].record(stream);
                    next ^= 1;
                    bytes += packedBytes;
                    continue;
                }
                for (size_t start = 0; start < blob.bytes; start += page) {
                    size_t count = std::min(page,blob.bytes-start);
                    char *dest = host+next*page;
                    check(cudaEventSynchronize(copied[next].value));
                    if (mapped) std::memcpy(dest,static_cast<const char *>(blob.data)+start,count);
                    else blob.reader->read(dest,blob.offset+start,count);
                    check(cudaMemcpyAsync(slot.data+part.offset+start,dest,count,cudaMemcpyHostToDevice,stream));
                    copied[next].record(stream);
                    next ^= 1;
                    bytes += count;
                }
            }
            slot.ready.record(stream);
            slot.tag = &layer;
        }
        slot.ready.wait(nullptr);
    }
};
} // namespace h3
