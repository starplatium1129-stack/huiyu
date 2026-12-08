#pragma once
#include "core/ggml_extensions.h"
#include "core/cuda/registration.h"

// The host owns all sd.cpp op identities. Re-registering them in the DLL
// would give the model graph and the CUDA kernels different identities.
// Bump the entry point version whenever this layout or a descriptor changes.
#define HUIYU_OPS(X) \
    X(convrot, int) \
    X(i8, SDI8Operation) \
    X(i8_lora_merge, SDI8LoRAMerge) \
    X(sage_attn, SDSageAttentionParams) \
    X(sage_attn_rope, SDSageAttentionRopeParams) \
    X(sol_attn, SDSolAttentionParams) \
    X(vae_frame_norm, SDVAEFrameNormParams) \
    X(vae_pad_3d, SDVAEPad3DParams) \
    X(w4, SDW4Operation) \
    X(wan_rms_norm, SDWanRMSNormParams) \
    X(window_attn, SDWindowAttentionParams)

struct HuiyuHostV1 {
    uint32_t size = sizeof(HuiyuHostV1);
    uint32_t ggml_abi = GGML_EXT_ABI_VERSION;
#define HUIYU_BIND(name) decltype(&sd_ggml_##name) name = &sd_ggml_##name;
#define HUIYU_PAIR(name, type) HUIYU_BIND(name##_op) HUIYU_BIND(name##_describe)
    HUIYU_OPS(HUIYU_PAIR)
    HUIYU_BIND(modulate_op)
    HUIYU_BIND(modulate_describe)
    HUIYU_BIND(modulate_workspace_size)
    HUIYU_BIND(requantize_i8_op)
    HUIYU_BIND(rope_op)
#undef HUIYU_PAIR
#undef HUIYU_BIND
};
