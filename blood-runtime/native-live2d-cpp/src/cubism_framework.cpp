#include "live2d_model.h"
#include "CubismFramework.hpp"
#include "ICubismAllocator.hpp"
#include "Rendering/CubismRenderer.hpp"
#include <cstdio>
#include <cstdlib>
#include <malloc.h>
#include <mutex>

using namespace Live2D::Cubism::Framework;

namespace Live2D { namespace Cubism { namespace Framework { namespace Rendering {
CubismRenderer* CubismRenderer::Create(csmUint32 maskBufferCount, csmUint32 maskBufferSize) {
    (void)maskBufferCount;
    (void)maskBufferSize;
    return nullptr;
}
void CubismRenderer::StaticRelease() {}
}}}} // namespace Live2D::Cubism::Framework::Rendering

class HuiyuCubismAllocator : public ICubismAllocator {
public:
    void* Allocate(const csmSizeType size) override { return std::malloc(size); }
    void Deallocate(void* memory) override { std::free(memory); }
    void* AllocateAligned(const csmSizeType size, const csmUint32 alignment) override {
        return _aligned_malloc(size, alignment);
    }
    void DeallocateAligned(void* alignedMemory) override {
        _aligned_free(alignedMemory);
    }
};

static HuiyuCubismAllocator s_allocator;
static CubismFramework::Option s_option;
static std::once_flag s_frameworkInitFlag;

static void sdkLog(const csmChar* message) {
    (void)message;
}

extern "C" int l2d_initialize(void) {
    int result = 0;
    std::call_once(s_frameworkInitFlag, [&result]() {
        s_option.LoggingLevel = CubismFramework::Option::LogLevel_Off;
        s_option.LogFunction = sdkLog;
        if (!CubismFramework::StartUp(&s_allocator, &s_option)) {
            result = 1;
            return;
        }
        CubismFramework::Initialize();
    });
    return result;
}
