// Minimal Windows-native WIC image decoder (PNG/JPEG/WebP/GIF/BMP/AVIF -> 32bpp RGBA)
// and winmm async WAV player for Huiyu Endgame B native UI.
// Zero third-party DLLs: links only ole32, windowscodecs, winmm.

#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincodec.h>
#include <mmsystem.h>
#include <commdlg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static uint8_t *g_active_wav_buf = NULL;

int32_t huiyu_media_decode_rgba(
    const uint8_t *src,
    uint64_t src_len,
    uint32_t max_w,
    uint32_t max_h,
    uint8_t *dst_rgba,
    uint64_t dst_cap,
    uint32_t *out_w,
    uint32_t *out_h
) {
    if (!src || src_len == 0 || !dst_rgba || !out_w || !out_h) {
        return -1;
    }
    *out_w = 0;
    *out_h = 0;

    HRESULT hr_com = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    int com_inited = SUCCEEDED(hr_com) ? 1 : 0;

    IWICImagingFactory *factory = NULL;
    IWICStream *stream = NULL;
    IWICBitmapDecoder *decoder = NULL;
    IWICBitmapFrameDecode *frame = NULL;
    IWICBitmapScaler *scaler = NULL;
    IWICFormatConverter *conv = NULL;
    int32_t rc = -2;

    HRESULT hr = CoCreateInstance(
        &CLSID_WICImagingFactory,
        NULL,
        CLSCTX_INPROC_SERVER,
        &IID_IWICImagingFactory,
        (void **)&factory
    );
    if (FAILED(hr) || !factory) goto cleanup;

    hr = IWICImagingFactory_CreateStream(factory, &stream);
    if (FAILED(hr) || !stream) goto cleanup;

    hr = IWICStream_InitializeFromMemory(stream, (WICInProcPointer)src, (DWORD)src_len);
    if (FAILED(hr)) goto cleanup;

    hr = IWICImagingFactory_CreateDecoderFromStream(
        factory,
        (IStream *)stream,
        NULL,
        WICDecodeMetadataCacheOnDemand,
        &decoder
    );
    if (FAILED(hr) || !decoder) {
        rc = -3;
        goto cleanup;
    }

    hr = IWICBitmapDecoder_GetFrame(decoder, 0, &frame);
    if (FAILED(hr) || !frame) {
        rc = -4;
        goto cleanup;
    }

    UINT src_w = 0, src_h = 0;
    hr = IWICBitmapFrameDecode_GetSize(frame, &src_w, &src_h);
    if (FAILED(hr) || src_w == 0 || src_h == 0) {
        rc = -5;
        goto cleanup;
    }

    UINT tgt_w = src_w;
    UINT tgt_h = src_h;
    if (max_w > 0 && max_h > 0 && (src_w > max_w || src_h > max_h)) {
        double sx = (double)max_w / (double)src_w;
        double sy = (double)max_h / (double)src_h;
        double s = sx < sy ? sx : sy;
        tgt_w = (UINT)(src_w * s);
        tgt_h = (UINT)(src_h * s);
        if (tgt_w == 0) tgt_w = 1;
        if (tgt_h == 0) tgt_h = 1;
    }

    uint64_t need_bytes = (uint64_t)tgt_w * (uint64_t)tgt_h * 4ULL;
    if (need_bytes > dst_cap) {
        *out_w = (uint32_t)tgt_w;
        *out_h = (uint32_t)tgt_h;
        rc = -6;
        goto cleanup;
    }

    IWICBitmapSource *source = (IWICBitmapSource *)frame;
    if (tgt_w != src_w || tgt_h != src_h) {
        hr = IWICImagingFactory_CreateBitmapScaler(factory, &scaler);
        if (FAILED(hr) || !scaler) {
            rc = -7;
            goto cleanup;
        }
        hr = IWICBitmapScaler_Initialize(scaler, source, tgt_w, tgt_h, WICBitmapInterpolationModeFant);
        if (FAILED(hr)) {
            rc = -7;
            goto cleanup;
        }
        source = (IWICBitmapSource *)scaler;
    }

    hr = IWICImagingFactory_CreateFormatConverter(factory, &conv);
    if (FAILED(hr) || !conv) {
        rc = -8;
        goto cleanup;
    }
    hr = IWICFormatConverter_Initialize(
        conv,
        source,
        &GUID_WICPixelFormat32bppRGBA,
        WICBitmapDitherTypeNone,
        NULL,
        0.0,
        WICBitmapPaletteTypeCustom
    );
    if (FAILED(hr)) {
        rc = -9;
        goto cleanup;
    }

    UINT stride = tgt_w * 4U;
    hr = IWICFormatConverter_CopyPixels(conv, NULL, stride, (UINT)need_bytes, dst_rgba);
    if (FAILED(hr)) {
        rc = -10;
        goto cleanup;
    }

    *out_w = (uint32_t)tgt_w;
    *out_h = (uint32_t)tgt_h;
    rc = 0;

cleanup:
    if (conv) IWICFormatConverter_Release(conv);
    if (scaler) IWICBitmapScaler_Release(scaler);
    if (frame) IWICBitmapFrameDecode_Release(frame);
    if (decoder) IWICBitmapDecoder_Release(decoder);
    if (stream) IWICStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (com_inited) CoUninitialize();
    return rc;
}

int32_t huiyu_media_decode_file_rgba(
    const uint8_t *path_utf8,
    uint64_t path_len,
    uint32_t max_w,
    uint32_t max_h,
    uint8_t *dst_rgba,
    uint64_t dst_cap,
    uint32_t *out_w,
    uint32_t *out_h
) {
    if (!path_utf8 || path_len == 0 || !dst_rgba || !out_w || !out_h) return -1;
    wchar_t path_w[4096];
    int n = MultiByteToWideChar(CP_UTF8, 0, (const char *)path_utf8, (int)path_len, path_w, 4095);
    if (n <= 0) return -2;
    path_w[n] = L'\0';

    HANDLE h = CreateFileW(path_w, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return -3;
    LARGE_INTEGER sz;
    if (!GetFileSizeEx(h, &sz) || sz.QuadPart <= 0 || sz.QuadPart > (32LL * 1024LL * 1024LL)) {
        CloseHandle(h);
        return -4;
    }
    uint64_t len = (uint64_t)sz.QuadPart;
    uint8_t *buf = (uint8_t *)malloc((size_t)len);
    if (!buf) {
        CloseHandle(h);
        return -5;
    }
    DWORD got = 0;
    BOOL ok = ReadFile(h, buf, (DWORD)len, &got, NULL);
    CloseHandle(h);
    if (!ok || (uint64_t)got != len) {
        free(buf);
        return -6;
    }
    int32_t rc = huiyu_media_decode_rgba(buf, len, max_w, max_h, dst_rgba, dst_cap, out_w, out_h);
    free(buf);
    return rc;
}

int32_t huiyu_media_play_wav(const uint8_t *wav, uint64_t len) {
    if (!wav || len < 44ULL || len > (64ULL * 1024ULL * 1024ULL)) {
        return -1;
    }
    PlaySoundW(NULL, NULL, 0);
    if (g_active_wav_buf) {
        free(g_active_wav_buf);
        g_active_wav_buf = NULL;
    }
    uint8_t *copy = (uint8_t *)malloc((size_t)len);
    if (!copy) return -2;
    memcpy(copy, wav, (size_t)len);
    g_active_wav_buf = copy;
    BOOL ok = PlaySoundW((LPCWSTR)g_active_wav_buf, NULL, SND_MEMORY | SND_ASYNC | SND_NODEFAULT);
    return ok ? 0 : -3;
}

void huiyu_media_stop_wav(void) {
    PlaySoundW(NULL, NULL, 0);
    if (g_active_wav_buf) {
        free(g_active_wav_buf);
        g_active_wav_buf = NULL;
    }
}

static int32_t huiyu_utf8_to_wide(const uint8_t *src, uint64_t len, wchar_t *dst, int dst_cap) {
    if (!dst || dst_cap <= 0) return 0;
    dst[0] = L'\0';
    if (!src || len == 0) return 0;
    int written = MultiByteToWideChar(CP_UTF8, 0, (const char *)src, (int)len, dst, dst_cap - 1);
    if (written < 0) written = 0;
    dst[written] = L'\0';
    return (int32_t)written;
}

int32_t huiyu_media_open_file_dialog(
    const uint8_t *title_utf8,
    uint64_t title_len,
    uint8_t *out_path_utf8,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (!out_path_utf8 || out_cap == 0 || !out_len) return -1;
    *out_len = 0;
    wchar_t title_w[256];
    huiyu_utf8_to_wide(title_utf8, title_len, title_w, 256);

    wchar_t file_buf[4096];
    file_buf[0] = L'\0';

    OPENFILENAMEW ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = sizeof(ofn);
    ofn.lpstrFilter = L"Images & PSD\0*.png;*.jpg;*.jpeg;*.webp;*.psd\0All Files\0*.*\0";
    ofn.lpstrFile = file_buf;
    ofn.nMaxFile = 4096;
    ofn.lpstrTitle = title_w[0] ? title_w : NULL;
    ofn.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_HIDEREADONLY;

    if (!GetOpenFileNameW(&ofn)) {
        return 1; // Cancelled
    }
    int need = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, NULL, 0, NULL, NULL);
    if (need <= 1 || (uint64_t)(need - 1) > out_cap) return -2;
    int written = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, (char *)out_path_utf8, (int)out_cap, NULL, NULL);
    if (written <= 1) return -3;
    *out_len = (uint64_t)(written - 1);
    return 0;
}

int32_t huiyu_media_save_file_dialog(
    const uint8_t *title_utf8,
    uint64_t title_len,
    const uint8_t *default_name_utf8,
    uint64_t default_name_len,
    uint8_t *out_path_utf8,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (!out_path_utf8 || out_cap == 0 || !out_len) return -1;
    *out_len = 0;
    wchar_t title_w[256];
    huiyu_utf8_to_wide(title_utf8, title_len, title_w, 256);

    wchar_t file_buf[4096];
    huiyu_utf8_to_wide(default_name_utf8, default_name_len, file_buf, 4096);

    OPENFILENAMEW ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = sizeof(ofn);
    ofn.lpstrFilter = L"PSD / PNG\0*.psd;*.png\0All Files\0*.*\0";
    ofn.lpstrFile = file_buf;
    ofn.nMaxFile = 4096;
    ofn.lpstrTitle = title_w[0] ? title_w : NULL;
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;

    if (!GetSaveFileNameW(&ofn)) {
        return 1; // Cancelled
    }
    int need = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, NULL, 0, NULL, NULL);
    if (need <= 1 || (uint64_t)(need - 1) > out_cap) return -2;
    int written = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, (char *)out_path_utf8, (int)out_cap, NULL, NULL);
    if (written <= 1) return -3;
    *out_len = (uint64_t)(written - 1);
    return 0;
}
