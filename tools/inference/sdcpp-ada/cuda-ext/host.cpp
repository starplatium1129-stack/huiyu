#include "bridge.h"

extern "C" __declspec(dllimport) bool huiyu_register_cuda_v1(ggml_backend_dev_t, const HuiyuHostV1*);

void sd_cuda::register_extensions(ggml_backend_dev_t device) {
    static const HuiyuHostV1 host;
    GGML_ASSERT(huiyu_register_cuda_v1(device, &host));
}
