#include "bridge.h"
#include <mutex>

namespace {
    // The GGML registry retains kernel callbacks for the process lifetime.
    // Bind to exactly one host before publishing any of those callbacks.
    const HuiyuHostV1* host = nullptr;
    std::once_flag bound;
}

extern "C" __declspec(dllexport) bool huiyu_register_cuda_v1(ggml_backend_dev_t device, const HuiyuHostV1* api) {
    if (!device || !api || api->size != sizeof(HuiyuHostV1) || api->ggml_abi != GGML_EXT_ABI_VERSION)
        return false;
    std::call_once(bound, [api] { host = api; });
    if (host != api)
        return false;
    sd_cuda::register_extensions(device);
    return true;
}

#define HUIYU_OP(name) ggml_ext_op_t sd_ggml_##name##_op() { return host->name##_op(); }
#define HUIYU_PAIR(name, type) \
    HUIYU_OP(name) \
    bool sd_ggml_##name##_describe(const ggml_tensor* node, type* params) { \
        return host->name##_describe(node, params); \
    }
HUIYU_OPS(HUIYU_PAIR)
HUIYU_OP(modulate)
HUIYU_OP(requantize_i8)
HUIYU_OP(rope)

bool sd_ggml_modulate_describe(const ggml_tensor* node) {
    return host->modulate_describe(node);
}

size_t sd_ggml_modulate_workspace_size(const ggml_tensor* node) {
    return host->modulate_workspace_size(node);
}
