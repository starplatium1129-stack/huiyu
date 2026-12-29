cmake_minimum_required(VERSION 3.20)
project(huiyu_live2d_renderer LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

# Locate Cubism SDK for Native 5-r.5
if(DEFINED ENV{LIVE2D_CUBISM_SDK_DIR} AND EXISTS "$ENV{LIVE2D_CUBISM_SDK_DIR}/Core/include/Live2DCubismCore.h")
    set(CUBISM_SDK_DIR "$ENV{LIVE2D_CUBISM_SDK_DIR}")
elseif(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../../runtime/desktop-build-sdk/CubismSdkForNative-5-r.5/Core/include/Live2DCubismCore.h")
    set(CUBISM_SDK_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../runtime/desktop-build-sdk/CubismSdkForNative-5-r.5")
elseif(EXISTS "E:/code/CubismSdkForNative-5-r.5/CubismSdkForNative-5-r.5/Core/include/Live2DCubismCore.h")
    set(CUBISM_SDK_DIR "E:/code/CubismSdkForNative-5-r.5/CubismSdkForNative-5-r.5")
else()
    message(FATAL_ERROR "Live2D Cubism SDK 5-r.5 not found. Set LIVE2D_CUBISM_SDK_DIR.")
endif()

message(STATUS "Using Live2D Cubism SDK: ${CUBISM_SDK_DIR}")

file(GLOB_RECURSE CUBISM_FRAMEWORK_ALL "${CUBISM_SDK_DIR}/Framework/src/*.cpp")
set(CUBISM_FRAMEWORK_SOURCES "")
foreach(f ${CUBISM_FRAMEWORK_ALL})
    if(NOT f MATCHES "/Rendering/")
        list(APPEND CUBISM_FRAMEWORK_SOURCES "${f}")
    endif()
endforeach()
list(APPEND CUBISM_FRAMEWORK_SOURCES
    "${CUBISM_SDK_DIR}/Framework/src/Rendering/csmBlendMode.cpp"
    "${CUBISM_SDK_DIR}/Framework/src/Rendering/CubismRenderer.cpp"
)

add_executable(huiyu-live2d-renderer
    src/cubism_framework.cpp
    src/live2d_model.cpp
    src/d3d11_renderer.cpp
    src/main.cpp
    ${CUBISM_FRAMEWORK_SOURCES}
)

target_include_directories(huiyu-live2d-renderer PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${CUBISM_SDK_DIR}/Core/include"
    "${CUBISM_SDK_DIR}/Framework/src"
)

target_compile_definitions(huiyu-live2d-renderer PRIVATE
    UNICODE
    _UNICODE
    NOMINMAX
    WIN32_LEAN_AND_MEAN
    _CRT_SECURE_NO_WARNINGS
)

if(MSVC)
    target_compile_options(huiyu-live2d-renderer PRIVATE /O2 /MD /EHsc /W3 /wd4100 /wd4244 /wd4267)
endif()

set(CUBISM_CORE_LIB "${CUBISM_SDK_DIR}/Core/lib/windows/x86_64/143/Live2DCubismCore_MD.lib")
target_link_libraries(huiyu-live2d-renderer PRIVATE
    "${CUBISM_CORE_LIB}"
    d3d11
    dxgi
    dcomp
    d3dcompiler
    windowscodecs
    ole32
    user32
    gdi32
    dwmapi
    bcrypt
)
