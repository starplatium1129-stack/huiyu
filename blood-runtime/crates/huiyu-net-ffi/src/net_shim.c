// Native Windows outbound HTTPS/SSE + single-pass verified download shim for `huiyu-net-ffi`.
// - TLS 1.2 / 1.3 via OS-maintained WinHTTP + Schannel (Windows Certificate Store, zero unaudited crypto)
// - Hardware-accelerated SHA-256 via Windows CNG (`bcrypt.dll`)
// - DNS resolution via `ws2_32` for SSRF public-IP filtering
// - Lock-free atomic cancellation (`InterlockedExchange` + `WinHttpCloseHandle`)
// - Zero automatic retry on timeout (`ERROR_WINHTTP_TIMEOUT` -> immediate 504)
// - Resumable `.part` download with `FILE_SHARE_READ | FILE_SHARE_DELETE`, single-link anti-hardlink check,
//   in-flight single-pass SHA-256, HTML rejection, exact size guard, and non-clobbering atomic publish.

#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <dpapi.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifndef WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3
#define WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3 0x00002000
#endif

#ifndef WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY
#define WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY 4
#endif

// ---------------------------------------------------------------------------
// Helpers: UTF-8 <-> UTF-16, hex encoding, QPC timing
// ---------------------------------------------------------------------------

static wchar_t *utf8_to_wide_alloc(const char *s, size_t len) {
    if (!s) return NULL;
    int needed = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
    if (needed < 0) return NULL;
    wchar_t *w = (wchar_t *)malloc(((size_t)needed + 1) * sizeof(wchar_t));
    if (!w) return NULL;
    if (needed > 0) {
        MultiByteToWideChar(CP_UTF8, 0, s, (int)len, w, needed);
    }
    w[needed] = L'\0';
    return w;
}

static void bytes_to_hex_lower(const uint8_t *in, size_t len, char *out) {
    static const char HEX[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        out[i * 2] = HEX[(in[i] >> 4) & 0x0F];
        out[i * 2 + 1] = HEX[in[i] & 0x0F];
    }
    out[len * 2] = '\0';
}

static uint64_t qpc_now(void) {
    LARGE_INTEGER li;
    QueryPerformanceCounter(&li);
    return (uint64_t)li.QuadPart;
}

static uint64_t qpc_diff_us(uint64_t start, uint64_t end) {
    if (end <= start) return 0;
    LARGE_INTEGER freq;
    QueryPerformanceFrequency(&freq);
    if (freq.QuadPart <= 0) return 0;
    return ((end - start) * 1000000ULL) / (uint64_t)freq.QuadPart;
}

// ---------------------------------------------------------------------------
// 1. Hardware-accelerated Windows CNG SHA-256 (`bcrypt.dll`)
// ---------------------------------------------------------------------------

static INIT_ONCE g_sha256_once = INIT_ONCE_STATIC_INIT;
static BCRYPT_ALG_HANDLE g_sha256_alg = NULL;
static DWORD g_sha256_obj_len = 0;

static BOOL CALLBACK init_sha256_alg(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    if (BCryptOpenAlgorithmProvider(&g_sha256_alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) {
        g_sha256_alg = NULL;
        return FALSE;
    }
    DWORD cb = 0;
    if (BCryptGetProperty(g_sha256_alg, BCRYPT_OBJECT_LENGTH, (PUCHAR)&g_sha256_obj_len, sizeof(DWORD), &cb, 0) != 0) {
        BCryptCloseAlgorithmProvider(g_sha256_alg, 0);
        g_sha256_alg = NULL;
        return FALSE;
    }
    return TRUE;
}

typedef struct Sha256Ctx {
    BCRYPT_HASH_HANDLE hash;
    uint8_t *obj_buf;
} Sha256Ctx;

static int sha256_init(Sha256Ctx *ctx) {
    memset(ctx, 0, sizeof(*ctx));
    InitOnceExecuteOnce(&g_sha256_once, init_sha256_alg, NULL, NULL);
    if (!g_sha256_alg || g_sha256_obj_len == 0) return -1;
    ctx->obj_buf = (uint8_t *)malloc(g_sha256_obj_len);
    if (!ctx->obj_buf) return -2;
    if (BCryptCreateHash(g_sha256_alg, &ctx->hash, ctx->obj_buf, g_sha256_obj_len, NULL, 0, 0) != 0) {
        free(ctx->obj_buf);
        ctx->obj_buf = NULL;
        return -3;
    }
    return 0;
}

static int sha256_update(Sha256Ctx *ctx, const uint8_t *data, size_t len) {
    if (!ctx->hash) return -1;
    if (len == 0) return 0;
    size_t off = 0;
    while (off < len) {
        size_t chunk = len - off;
        if (chunk > 0x40000000ULL) chunk = 0x40000000ULL;
        if (BCryptHashData(ctx->hash, (PUCHAR)(data + off), (ULONG)chunk, 0) != 0) {
            return -2;
        }
        off += chunk;
    }
    return 0;
}

static int sha256_finish_hex(Sha256Ctx *ctx, char out_hex[65]) {
    uint8_t digest[32];
    int rc = -1;
    if (ctx->hash) {
        if (BCryptFinishHash(ctx->hash, digest, 32, 0) == 0) {
            bytes_to_hex_lower(digest, 32, out_hex);
            rc = 0;
        }
        BCryptDestroyHash(ctx->hash);
        ctx->hash = NULL;
    }
    if (ctx->obj_buf) {
        free(ctx->obj_buf);
        ctx->obj_buf = NULL;
    }
    return rc;
}

static void sha256_abort(Sha256Ctx *ctx) {
    if (ctx->hash) {
        BCryptDestroyHash(ctx->hash);
        ctx->hash = NULL;
    }
    if (ctx->obj_buf) {
        free(ctx->obj_buf);
        ctx->obj_buf = NULL;
    }
}

int32_t huiyu_net_sha256_bytes(const uint8_t *data, uint64_t len, uint8_t *out_hex64) {
    if (!out_hex64) return -1;
    Sha256Ctx ctx;
    if (sha256_init(&ctx) != 0) return -2;
    if (len > 0 && data != NULL) {
        if (sha256_update(&ctx, data, (size_t)len) != 0) {
            sha256_abort(&ctx);
            return -3;
        }
    }
    char hex[65];
    if (sha256_finish_hex(&ctx, hex) != 0) return -4;
    memcpy(out_hex64, hex, 64);
    return 0;
}

// ---------------------------------------------------------------------------
// 2. DNS resolution for SSRF public-IP filtering (`ws2_32`)
// ---------------------------------------------------------------------------

static INIT_ONCE g_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK init_wsa(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    WSADATA wsa;
    return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
}

// Resolves `host` and writes newline-separated IPv4/IPv6 strings into `dst`.
// Returns byte count written (>= 0), or negative on DNS error.
int32_t huiyu_net_resolve_host(const uint8_t *host_ptr, int32_t host_len, uint8_t *dst, int32_t cap) {
    if (!host_ptr || host_len <= 0 || host_len > 512 || !dst || cap <= 0) return -1;
    InitOnceExecuteOnce(&g_wsa_once, init_wsa, NULL, NULL);
    char host[520];
    memcpy(host, host_ptr, (size_t)host_len);
    host[host_len] = '\0';
    // Strip brackets around IPv6 literal if present
    char *lookup = host;
    if (host_len >= 2 && host[0] == '[' && host[host_len - 1] == ']') {
        host[host_len - 1] = '\0';
        lookup = host + 1;
    }

    struct addrinfo hints;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *res = NULL;
    if (getaddrinfo(lookup, NULL, &hints, &res) != 0 || !res) {
        return -2;
    }
    int32_t written = 0;
    for (struct addrinfo *p = res; p != NULL; p = p->ai_next) {
        char ip[INET6_ADDRSTRLEN];
        ip[0] = '\0';
        if (p->ai_family == AF_INET) {
            struct sockaddr_in *s4 = (struct sockaddr_in *)p->ai_addr;
            inet_ntop(AF_INET, &s4->sin_addr, ip, sizeof(ip));
        } else if (p->ai_family == AF_INET6) {
            struct sockaddr_in6 *s6 = (struct sockaddr_in6 *)p->ai_addr;
            inet_ntop(AF_INET6, &s6->sin6_addr, ip, sizeof(ip));
        } else {
            continue;
        }
        int32_t ilen = (int32_t)strlen(ip);
        if (ilen <= 0) continue;
        if (written + ilen + 1 > cap) break;
        if (written > 0) {
            dst[written++] = '\n';
        }
        memcpy(dst + written, ip, (size_t)ilen);
        written += ilen;
    }
    freeaddrinfo(res);
    return written;
}

// ---------------------------------------------------------------------------
// 3. WinHTTP Schannel TLS Streaming Client (`HuiyuNetStream`)
// ---------------------------------------------------------------------------

typedef struct HuiyuNetStream {
    SRWLOCK lock;
    HINTERNET h_session;
    HINTERNET h_connect;
    HINTERNET h_request;
    volatile LONG cancelled;
    int32_t http_status;
    int32_t last_error;
    uint64_t content_length;
    char content_type[128];
} HuiyuNetStream;

static void close_winhttp_handles_locked(HuiyuNetStream *s) {
    if (s->h_request) { WinHttpCloseHandle(s->h_request); s->h_request = NULL; }
    if (s->h_connect) { WinHttpCloseHandle(s->h_connect); s->h_connect = NULL; }
    if (s->h_session) { WinHttpCloseHandle(s->h_session); s->h_session = NULL; }
}

static void configure_winhttp_session(HINTERNET h_session, int32_t connect_ms, int32_t recv_ms) {
    DWORD protos = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2 | WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3;
    WinHttpSetOption(h_session, WINHTTP_OPTION_SECURE_PROTOCOLS, &protos, sizeof(protos));
    // Fallback to TLS 1.2 if host OS predates TLS 1.3 flag support
    if (GetLastError() == ERROR_INVALID_PARAMETER) {
        protos = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2;
        WinHttpSetOption(h_session, WINHTTP_OPTION_SECURE_PROTOCOLS, &protos, sizeof(protos));
    }
    int c_ms = connect_ms > 0 ? connect_ms : 15000;
    int r_ms = recv_ms > 0 ? recv_ms : 60000;
    WinHttpSetTimeouts(h_session, c_ms, c_ms, c_ms, r_ms);
    DWORD resp_ms = (DWORD)r_ms;
    WinHttpSetOption(h_session, WINHTTP_OPTION_RECEIVE_RESPONSE_TIMEOUT, &resp_ms, sizeof(resp_ms));
}

static void configure_winhttp_request_timeouts(HINTERNET h_req, int32_t connect_ms, int32_t recv_ms) {
    int c_ms = connect_ms > 0 ? connect_ms : 15000;
    int r_ms = recv_ms > 0 ? recv_ms : 60000;
    WinHttpSetTimeouts(h_req, c_ms, c_ms, c_ms, r_ms);
    DWORD resp_ms = (DWORD)r_ms;
    WinHttpSetOption(h_req, WINHTTP_OPTION_RECEIVE_RESPONSE_TIMEOUT, &resp_ms, sizeof(resp_ms));
}

static HINTERNET open_winhttp_session(int32_t connect_ms, int32_t recv_ms) {
    HINTERNET h = WinHttpOpen(
        L"Huiyu-AI-CG-Studio/0.2.6 (Blood-WinHTTP)",
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (!h) {
        h = WinHttpOpen(
            L"Huiyu-AI-CG-Studio/0.2.6 (Blood-WinHTTP)",
            WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
            WINHTTP_NO_PROXY_NAME,
            WINHTTP_NO_PROXY_BYPASS,
            0
        );
    }
    if (h) {
        configure_winhttp_session(h, connect_ms, recv_ms);
    }
    return h;
}

// Opens a WinHTTP request, sends optional headers/body, and waits for response headers.
// `flags`: bit 0 = is_https, bit 1 = disallow_all_redirects (else disallow HTTPS->HTTP downgrade).
// Returns 0 on success (`out_handle` set, `out_meta[0]=http_status`, `out_meta[1]=content_length`),
// or negative WinHTTP error code (-12002 = timeout, -12017 = cancelled, etc.).
int32_t huiyu_net_stream_open(
    const uint8_t *method_ptr, int32_t method_len,
    const uint8_t *host_ptr, int32_t host_len,
    uint16_t port,
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *headers_ptr, int32_t headers_len,
    const uint8_t *body_ptr, int32_t body_len,
    int32_t connect_ms, int32_t recv_ms,
    uint32_t flags,
    uint64_t *out_handle,
    uint64_t *out_meta2
) {
    if (!out_handle || !out_meta2 || !method_ptr || !host_ptr || !path_ptr) return -1;
    *out_handle = 0;
    out_meta2[0] = 0;
    out_meta2[1] = 0;

    HuiyuNetStream *s = (HuiyuNetStream *)calloc(1, sizeof(HuiyuNetStream));
    if (!s) return -2;
    InitializeSRWLock(&s->lock);

    wchar_t *wmethod = utf8_to_wide_alloc((const char *)method_ptr, (size_t)method_len);
    wchar_t *whost = utf8_to_wide_alloc((const char *)host_ptr, (size_t)host_len);
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    wchar_t *wheaders = (headers_ptr && headers_len > 0)
        ? utf8_to_wide_alloc((const char *)headers_ptr, (size_t)headers_len)
        : NULL;

    if (!wmethod || !whost || !wpath) {
        free(wmethod); free(whost); free(wpath); free(wheaders);
        free(s);
        return -3;
    }

    int32_t rc = 0;
    s->h_session = open_winhttp_session(connect_ms, recv_ms);
    if (!s->h_session) {
        rc = -(int32_t)GetLastError();
        goto fail;
    }

    s->h_connect = WinHttpConnect(s->h_session, whost, (INTERNET_PORT)port, 0);
    if (!s->h_connect) {
        rc = -(int32_t)GetLastError();
        goto fail;
    }

    DWORD req_flags = (flags & 1u) ? WINHTTP_FLAG_SECURE : 0;
    s->h_request = WinHttpOpenRequest(
        s->h_connect,
        wmethod,
        wpath,
        NULL,
        WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES,
        req_flags
    );
    if (!s->h_request) {
        rc = -(int32_t)GetLastError();
        goto fail;
    }

    configure_winhttp_request_timeouts(s->h_request, connect_ms, recv_ms);

    DWORD redir = (flags & 2u)
        ? WINHTTP_OPTION_REDIRECT_POLICY_NEVER
        : WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
    WinHttpSetOption(s->h_request, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    if (wheaders && wcslen(wheaders) > 0) {
        if (!WinHttpAddRequestHeaders(s->h_request, wheaders, (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE)) {
            rc = -(int32_t)GetLastError();
            goto fail;
        }
    }

    BOOL sent = WinHttpSendRequest(
        s->h_request,
        WINHTTP_NO_ADDITIONAL_HEADERS,
        0,
        (body_ptr && body_len > 0) ? (LPVOID)body_ptr : WINHTTP_NO_REQUEST_DATA,
        (DWORD)(body_len > 0 ? body_len : 0),
        (DWORD)(body_len > 0 ? body_len : 0),
        0
    );
    if (!sent) {
        rc = -(int32_t)GetLastError();
        goto fail;
    }

    if (!WinHttpReceiveResponse(s->h_request, NULL)) {
        rc = -(int32_t)GetLastError();
        goto fail;
    }

    DWORD status_code = 0;
    DWORD status_sz = sizeof(status_code);
    if (WinHttpQueryHeaders(s->h_request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &status_sz, WINHTTP_NO_HEADER_INDEX)) {
        s->http_status = (int32_t)status_code;
    }

    wchar_t cl_buf[64];
    DWORD cl_sz = sizeof(cl_buf);
    if (WinHttpQueryHeaders(s->h_request, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_HEADER_NAME_BY_INDEX, cl_buf, &cl_sz, WINHTTP_NO_HEADER_INDEX)) {
        s->content_length = (uint64_t)_wcstoui64(cl_buf, NULL, 10);
    }

    wchar_t ct_buf[128];
    DWORD ct_sz = sizeof(ct_buf);
    if (WinHttpQueryHeaders(s->h_request, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, ct_buf, &ct_sz, WINHTTP_NO_HEADER_INDEX)) {
        WideCharToMultiByte(CP_UTF8, 0, ct_buf, -1, s->content_type, (int)sizeof(s->content_type), NULL, NULL);
    }

    free(wmethod); free(whost); free(wpath); free(wheaders);
    *out_handle = (uint64_t)(uintptr_t)s;
    out_meta2[0] = (uint64_t)s->http_status;
    out_meta2[1] = s->content_length;
    return 0;

fail:
    free(wmethod); free(whost); free(wpath); free(wheaders);
    close_winhttp_handles_locked(s);
    free(s);
    return rc != 0 ? rc : -4;
}

int32_t huiyu_net_stream_content_type(uint64_t handle, uint8_t *dst, int32_t cap) {
    if (!handle || !dst || cap <= 0) return 0;
    HuiyuNetStream *s = (HuiyuNetStream *)(uintptr_t)handle;
    size_t n = strlen(s->content_type);
    if (n > (size_t)cap) n = (size_t)cap;
    if (n > 0) memcpy(dst, s->content_type, n);
    return (int32_t)n;
}

// Reads up to `cap` bytes from an open WinHTTP stream.
// Returns: >0 bytes read, 0 = clean EOF, <0 = error (-12017 = cancelled, -12002 = timeout).
int32_t huiyu_net_stream_read(uint64_t handle, uint8_t *dst, int32_t cap) {
    if (!handle || !dst || cap <= 0) return -1;
    HuiyuNetStream *s = (HuiyuNetStream *)(uintptr_t)handle;
    if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
        return -(int32_t)ERROR_WINHTTP_OPERATION_CANCELLED;
    }
    AcquireSRWLockShared(&s->lock);
    HINTERNET hreq = s->h_request;
    ReleaseSRWLockShared(&s->lock);
    if (!hreq) {
        return -(int32_t)ERROR_WINHTTP_OPERATION_CANCELLED;
    }
    DWORD got = 0;
    BOOL ok = WinHttpReadData(hreq, dst, (DWORD)cap, &got);
    if (!ok) {
        DWORD err = GetLastError();
        if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
            return -(int32_t)ERROR_WINHTTP_OPERATION_CANCELLED;
        }
        return err != 0 ? -(int32_t)err : -5;
    }
    return (int32_t)got;
}

// Atomically cancels an active stream by closing the underlying WinHTTP request handle.
int32_t huiyu_net_stream_cancel(uint64_t handle) {
    if (!handle) return 0;
    HuiyuNetStream *s = (HuiyuNetStream *)(uintptr_t)handle;
    InterlockedExchange(&s->cancelled, 1);
    AcquireSRWLockExclusive(&s->lock);
    if (s->h_request) {
        WinHttpCloseHandle(s->h_request);
        s->h_request = NULL;
    }
    ReleaseSRWLockExclusive(&s->lock);
    return 1;
}

void huiyu_net_stream_close(uint64_t handle) {
    if (!handle) return;
    HuiyuNetStream *s = (HuiyuNetStream *)(uintptr_t)handle;
    AcquireSRWLockExclusive(&s->lock);
    close_winhttp_handles_locked(s);
    ReleaseSRWLockExclusive(&s->lock);
    free(s);
}

// ---------------------------------------------------------------------------
// 4. Async Single-Pass Verified Download Job (`HuiyuDownloadJob`)
// ---------------------------------------------------------------------------
// States: 0=pending, 1=connecting, 2=downloading, 3=verifying, 4=completed, 5=cancelled, 6=failed

typedef struct HuiyuDownloadJob {
    SRWLOCK lock;
    HANDLE thread;
    HINTERNET h_session;
    HINTERNET h_connect;
    HINTERNET h_request;

    char host[256];
    uint16_t port;
    char path[2048];
    char dest_path[1024];
    char part_path[1024];
    char expected_sha256[65];
    uint64_t expected_bytes;
    int32_t connect_ms;
    int32_t recv_ms;
    uint32_t flags; // bit 0 = is_https

    volatile LONG state;
    volatile LONG cancelled;
    volatile LONG http_status;
    volatile LONG error_code;
    volatile LONG64 bytes_read;
    volatile LONG64 start_qpc;
    volatile LONG64 finish_qpc;
    char actual_sha256[65];
    char error_msg[256];
} HuiyuDownloadJob;

static int is_html_content_type(const char *ct) {
    if (!ct || ct[0] == '\0') return 0;
    char lower[64];
    size_t i = 0;
    while (ct[i] && ct[i] != ';' && i + 1 < sizeof(lower)) {
        char c = ct[i];
        if (c >= 'A' && c <= 'Z') c = (char)(c - 'A' + 'a');
        lower[i++] = c;
    }
    lower[i] = '\0';
    // Trim trailing spaces
    while (i > 0 && (lower[i - 1] == ' ' || lower[i - 1] == '\t')) {
        lower[--i] = '\0';
    }
    return strcmp(lower, "text/html") == 0 || strcmp(lower, "application/xhtml+xml") == 0;
}

static void dl_fail(HuiyuDownloadJob *j, int32_t code, const char *msg) {
    AcquireSRWLockExclusive(&j->lock);
    if (j->error_msg[0] == '\0' && msg) {
        strncpy(j->error_msg, msg, sizeof(j->error_msg) - 1);
        j->error_msg[sizeof(j->error_msg) - 1] = '\0';
    }
    InterlockedExchange(&j->error_code, code);
    if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0) {
        InterlockedExchange(&j->state, 5);
    } else {
        InterlockedExchange(&j->state, 6);
    }
    InterlockedExchange64(&j->finish_qpc, (LONG64)qpc_now());
    ReleaseSRWLockExclusive(&j->lock);
}

static DWORD WINAPI download_worker_proc(LPVOID arg) {
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)arg;
    InterlockedExchange(&j->state, 1); // connecting

    wchar_t *wdest = utf8_to_wide_alloc(j->dest_path, strlen(j->dest_path));
    wchar_t *wpart = utf8_to_wide_alloc(j->part_path, strlen(j->part_path));
    wchar_t *whost = utf8_to_wide_alloc(j->host, strlen(j->host));
    wchar_t *wpath = utf8_to_wide_alloc(j->path, strlen(j->path));
    uint8_t *io_buf = (uint8_t *)malloc(262144); // 256 KiB streaming chunk buffer
    HANDLE hfile = INVALID_HANDLE_VALUE;
    Sha256Ctx sha;
    int sha_active = 0;

    if (!wdest || !wpart || !whost || !wpath || !io_buf) {
        dl_fail(j, 500, "out of memory");
        goto cleanup;
    }

    // Never clobber an existing destination file (matches Rust 409 MODEL_CONFLICT)
    if (GetFileAttributesW(wdest) != INVALID_FILE_ATTRIBUTES) {
        dl_fail(j, 409, "destination file already exists; refusing to overwrite");
        goto cleanup;
    }

    // Open resumable `.part` file exclusively for writes (`FILE_SHARE_READ | FILE_SHARE_DELETE`)
    hfile = CreateFileW(
        wpart,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (hfile == INVALID_HANDLE_VALUE) {
        dl_fail(j, 500, "failed to open partial download file");
        goto cleanup;
    }

    // Anti-hardlink & regular-file check (matches Rust download.rs:322)
    BY_HANDLE_FILE_INFORMATION fi;
    if (!GetFileInformationByHandle(hfile, &fi)
        || (fi.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) != 0
        || fi.nNumberOfLinks != 1) {
        dl_fail(j, 400, "partial download must be a single-link regular file");
        goto cleanup;
    }

    uint64_t existing_len = (((uint64_t)fi.nFileSizeHigh) << 32) | (uint64_t)fi.nFileSizeLow;
    if (j->expected_bytes > 0 && existing_len > j->expected_bytes) {
        LARGE_INTEGER zero; zero.QuadPart = 0;
        SetFilePointerEx(hfile, zero, NULL, FILE_BEGIN);
        SetEndOfFile(hfile);
        existing_len = 0;
    }

    if (sha256_init(&sha) != 0) {
        dl_fail(j, 500, "CNG SHA-256 initialization failed");
        goto cleanup;
    }
    sha_active = 1;

    // Hash retained prefix once for resumable downloads
    if (existing_len > 0) {
        LARGE_INTEGER zero; zero.QuadPart = 0;
        SetFilePointerEx(hfile, zero, NULL, FILE_BEGIN);
        uint64_t hashed = 0;
        while (hashed < existing_len) {
            if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0) {
                dl_fail(j, 409, "download cancelled");
                goto cleanup;
            }
            DWORD want = (DWORD)((existing_len - hashed) > 262144ULL ? 262144ULL : (existing_len - hashed));
            DWORD got = 0;
            if (!ReadFile(hfile, io_buf, want, &got, NULL) || got == 0) {
                dl_fail(j, 500, "failed reading retained partial file prefix");
                goto cleanup;
            }
            sha256_update(&sha, io_buf, (size_t)got);
            hashed += (uint64_t)got;
        }
    }
    InterlockedExchange64(&j->bytes_read, (LONG64)existing_len);

    // If `.part` is already full size, jump straight to verify + atomic publish
    if (j->expected_bytes > 0 && existing_len == j->expected_bytes) {
        goto verify_and_publish;
    }

    // Open WinHTTP Schannel request
    HINTERNET h_sess = open_winhttp_session(j->connect_ms, j->recv_ms);
    if (!h_sess) {
        dl_fail(j, 502, "WinHttpOpen failed");
        goto cleanup;
    }
    AcquireSRWLockExclusive(&j->lock);
    j->h_session = h_sess;
    ReleaseSRWLockExclusive(&j->lock);

    HINTERNET h_conn = WinHttpConnect(h_sess, whost, (INTERNET_PORT)j->port, 0);
    if (!h_conn) {
        dl_fail(j, 502, "WinHttpConnect failed");
        goto cleanup;
    }
    AcquireSRWLockExclusive(&j->lock);
    j->h_connect = h_conn;
    ReleaseSRWLockExclusive(&j->lock);

    DWORD req_flags = (j->flags & 1u) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET h_req = WinHttpOpenRequest(h_conn, L"GET", wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, req_flags);
    if (!h_req) {
        dl_fail(j, 502, "WinHttpOpenRequest failed");
        goto cleanup;
    }
    configure_winhttp_request_timeouts(h_req, j->connect_ms, j->recv_ms);
    DWORD redir = WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
    WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    AcquireSRWLockExclusive(&j->lock);
    j->h_request = h_req;
    int already_cancelled = InterlockedCompareExchange(&j->cancelled, 0, 0) != 0;
    ReleaseSRWLockExclusive(&j->lock);
    if (already_cancelled) {
        dl_fail(j, 409, "download cancelled");
        goto cleanup;
    }

    if (existing_len > 0) {
        wchar_t range_hdr[96];
        swprintf(range_hdr, 96, L"Range: bytes=%llu-\r\n", (unsigned long long)existing_len);
        WinHttpAddRequestHeaders(h_req, range_hdr, (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
    }

    if (!WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0)
        || !WinHttpReceiveResponse(h_req, NULL)) {
        DWORD err = GetLastError();
        if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0 || err == ERROR_WINHTTP_OPERATION_CANCELLED) {
            dl_fail(j, 409, "download cancelled");
        } else if (err == ERROR_WINHTTP_TIMEOUT) {
            dl_fail(j, 504, "download timed out (no auto-retry)");
        } else {
            dl_fail(j, 502, "upstream connection or TLS handshake failed");
        }
        goto cleanup;
    }

    DWORD status = 0;
    DWORD status_sz = sizeof(status);
    WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &status_sz, WINHTTP_NO_HEADER_INDEX);
    InterlockedExchange(&j->http_status, (LONG)status);

    if (status == 401 || status == 403) {
        dl_fail(j, 403, "download source denied access (401/403)");
        goto cleanup;
    }
    if (existing_len == 0 && status != 200) {
        dl_fail(j, 502, "unexpected HTTP status for full download");
        goto cleanup;
    }
    if (existing_len > 0 && status != 206 && status != 200) {
        dl_fail(j, 502, "unexpected HTTP status for resumed download");
        goto cleanup;
    }

    // Reject HTML error/login pages masquerading as 200 OK
    wchar_t ct_w[128];
    DWORD ct_sz = sizeof(ct_w);
    if (WinHttpQueryHeaders(h_req, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, ct_w, &ct_sz, WINHTTP_NO_HEADER_INDEX)) {
        char ct_utf8[128];
        WideCharToMultiByte(CP_UTF8, 0, ct_w, -1, ct_utf8, (int)sizeof(ct_utf8), NULL, NULL);
        if (is_html_content_type(ct_utf8)) {
            dl_fail(j, 502, "download source returned HTML instead of binary artifact");
            goto cleanup;
        }
    }

    // If server ignored Range and returned 200 OK, restart cleanly from 0 and reset SHA-256
    uint64_t total_written = existing_len;
    if (existing_len > 0 && status == 200) {
        LARGE_INTEGER zero; zero.QuadPart = 0;
        SetFilePointerEx(hfile, zero, NULL, FILE_BEGIN);
        SetEndOfFile(hfile);
        sha256_abort(&sha);
        if (sha256_init(&sha) != 0) {
            dl_fail(j, 500, "CNG SHA-256 re-init failed");
            goto cleanup;
        }
        total_written = 0;
        InterlockedExchange64(&j->bytes_read, 0);
    }

    InterlockedExchange(&j->state, 2); // downloading

    for (;;) {
        if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0) {
            dl_fail(j, 409, "download cancelled");
            goto cleanup;
        }
        DWORD got = 0;
        if (!WinHttpReadData(h_req, io_buf, 262144, &got)) {
            DWORD err = GetLastError();
            if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0 || err == ERROR_WINHTTP_OPERATION_CANCELLED) {
                dl_fail(j, 409, "download cancelled");
            } else if (err == ERROR_WINHTTP_TIMEOUT) {
                dl_fail(j, 504, "download read timed out (no auto-retry)");
            } else {
                dl_fail(j, 502, "download stream read failed");
            }
            goto cleanup;
        }
        if (got == 0) {
            break;
        }
        if (j->expected_bytes > 0 && total_written + (uint64_t)got > j->expected_bytes) {
            dl_fail(j, 502, "upstream payload exceeded expectedBytes");
            goto cleanup;
        }
        DWORD written = 0;
        if (!WriteFile(hfile, io_buf, got, &written, NULL) || written != got) {
            dl_fail(j, 500, "disk write failed");
            goto cleanup;
        }
        sha256_update(&sha, io_buf, (size_t)got);
        total_written += (uint64_t)got;
        InterlockedExchange64(&j->bytes_read, (LONG64)total_written);
    }

    if (j->expected_bytes > 0 && total_written != j->expected_bytes) {
        dl_fail(j, 502, "incomplete download: byte count mismatch");
        goto cleanup;
    }

verify_and_publish:
    InterlockedExchange(&j->state, 3); // verifying
    FlushFileBuffers(hfile);
    CloseHandle(hfile);
    hfile = INVALID_HANDLE_VALUE;

    char hex[65];
    if (sha256_finish_hex(&sha, hex) != 0) {
        sha_active = 0;
        dl_fail(j, 500, "CNG SHA-256 finalize failed");
        goto cleanup;
    }
    sha_active = 0;
    AcquireSRWLockExclusive(&j->lock);
    memcpy(j->actual_sha256, hex, 65);
    ReleaseSRWLockExclusive(&j->lock);

    if (j->expected_sha256[0] != '\0' && _stricmp(hex, j->expected_sha256) != 0) {
        DeleteFileW(wpart);
        dl_fail(j, 502, "SHA-256 verification mismatch; partial file removed");
        goto cleanup;
    }

    // Atomic publish without overwriting existing destination
    if (!MoveFileExW(wpart, wdest, 0)) {
        DWORD err = GetLastError();
        if (err == ERROR_ALREADY_EXISTS || err == ERROR_FILE_EXISTS) {
            dl_fail(j, 409, "destination file appeared during download; refusing to overwrite");
        } else {
            dl_fail(j, 500, "atomic publish rename failed");
        }
        goto cleanup;
    }

    InterlockedExchange64(&j->finish_qpc, (LONG64)qpc_now());
    InterlockedExchange(&j->state, 4); // completed

cleanup:
    if (sha_active) sha256_abort(&sha);
    if (hfile != INVALID_HANDLE_VALUE) {
        FlushFileBuffers(hfile);
        CloseHandle(hfile);
    }
    AcquireSRWLockExclusive(&j->lock);
    if (j->h_request) { WinHttpCloseHandle(j->h_request); j->h_request = NULL; }
    if (j->h_connect) { WinHttpCloseHandle(j->h_connect); j->h_connect = NULL; }
    if (j->h_session) { WinHttpCloseHandle(j->h_session); j->h_session = NULL; }
    ReleaseSRWLockExclusive(&j->lock);
    free(io_buf);
    free(wdest);
    free(wpart);
    free(whost);
    free(wpath);
    return 0;
}

int32_t huiyu_net_download_start(
    const uint8_t *host_ptr, int32_t host_len,
    uint16_t port,
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *dest_ptr, int32_t dest_len,
    const uint8_t *part_ptr, int32_t part_len,
    const uint8_t *sha_ptr, int32_t sha_len,
    uint64_t expected_bytes,
    int32_t connect_ms, int32_t recv_ms,
    uint32_t flags,
    uint64_t *out_handle
) {
    if (!out_handle || !host_ptr || !path_ptr || !dest_ptr || !part_ptr) return -1;
    if (host_len <= 0 || host_len >= 256 || path_len <= 0 || path_len >= 2048
        || dest_len <= 0 || dest_len >= 1024 || part_len <= 0 || part_len >= 1024) {
        return -2;
    }
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)calloc(1, sizeof(HuiyuDownloadJob));
    if (!j) return -3;
    InitializeSRWLock(&j->lock);
    memcpy(j->host, host_ptr, (size_t)host_len);
    j->port = port;
    memcpy(j->path, path_ptr, (size_t)path_len);
    memcpy(j->dest_path, dest_ptr, (size_t)dest_len);
    memcpy(j->part_path, part_ptr, (size_t)part_len);
    if (sha_ptr && sha_len == 64) {
        memcpy(j->expected_sha256, sha_ptr, 64);
    }
    j->expected_bytes = expected_bytes;
    j->connect_ms = connect_ms;
    j->recv_ms = recv_ms;
    j->flags = flags;
    j->start_qpc = (LONG64)qpc_now();

    j->thread = CreateThread(NULL, 0, download_worker_proc, j, 0, NULL);
    if (!j->thread) {
        free(j);
        return -4;
    }
    *out_handle = (uint64_t)(uintptr_t)j;
    return 0;
}

int32_t huiyu_net_download_poll(
    uint64_t handle,
    uint64_t *out_u64_7,
    uint8_t *out_sha64,
    uint8_t *out_err, int32_t err_cap
) {
    if (!handle || !out_u64_7) return -1;
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)(uintptr_t)handle;
    LONG st = InterlockedCompareExchange(&j->state, 0, 0);
    LONG64 fin = InterlockedCompareExchange64(&j->finish_qpc, 0, 0);
    uint64_t end_qpc = fin > 0 ? (uint64_t)fin : qpc_now();
    out_u64_7[0] = (uint64_t)st;
    out_u64_7[1] = (uint64_t)InterlockedCompareExchange(&j->http_status, 0, 0);
    out_u64_7[2] = (uint64_t)InterlockedCompareExchange64(&j->bytes_read, 0, 0);
    out_u64_7[3] = j->expected_bytes;
    out_u64_7[4] = (uint64_t)InterlockedCompareExchange(&j->cancelled, 0, 0);
    out_u64_7[5] = (uint64_t)InterlockedCompareExchange(&j->error_code, 0, 0);
    out_u64_7[6] = qpc_diff_us((uint64_t)j->start_qpc, end_qpc);

    int32_t err_len = 0;
    AcquireSRWLockShared(&j->lock);
    if (out_sha64) {
        memcpy(out_sha64, j->actual_sha256, 64);
    }
    if (out_err && err_cap > 0 && j->error_msg[0] != '\0') {
        size_t n = strlen(j->error_msg);
        if (n > (size_t)err_cap) n = (size_t)err_cap;
        memcpy(out_err, j->error_msg, n);
        err_len = (int32_t)n;
    }
    ReleaseSRWLockShared(&j->lock);
    return err_len;
}

int32_t huiyu_net_download_cancel(uint64_t handle) {
    if (!handle) return 0;
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)(uintptr_t)handle;
    InterlockedExchange(&j->cancelled, 1);
    AcquireSRWLockExclusive(&j->lock);
    if (j->h_request) {
        WinHttpCloseHandle(j->h_request);
        j->h_request = NULL;
    }
    ReleaseSRWLockExclusive(&j->lock);
    return 1;
}

int32_t huiyu_net_download_wait(uint64_t handle, uint32_t timeout_ms) {
    if (!handle) return 1;
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)(uintptr_t)handle;
    if (!j->thread) return 1;
    DWORD r = WaitForSingleObject(j->thread, timeout_ms);
    return r == WAIT_OBJECT_0 ? 1 : 0;
}

void huiyu_net_download_close(uint64_t handle) {
    if (!handle) return;
    HuiyuDownloadJob *j = (HuiyuDownloadJob *)(uintptr_t)handle;
    huiyu_net_download_cancel(handle);
    if (j->thread) {
        WaitForSingleObject(j->thread, 10000);
        CloseHandle(j->thread);
        j->thread = NULL;
    }
    free(j);
}

// ---------------------------------------------------------------------------
// 5. Windows DPAPI user-scoped credential encryption (`crypt32.dll`)
// ---------------------------------------------------------------------------

static int hex_nibble(uint8_t c) {
    if (c >= '0' && c <= '9') return (int)(c - '0');
    if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
    if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
    return -1;
}

int32_t huiyu_net_dpapi_protect(
    const uint8_t *plain, int32_t plain_len,
    uint8_t *out_hex, int32_t out_cap
) {
    if (!out_hex || out_cap <= 0 || plain_len < 0) return -1;
    if (plain_len == 0) return 0;
    if (!plain) return -1;
    DATA_BLOB in_blob;
    in_blob.pbData = (BYTE *)plain;
    in_blob.cbData = (DWORD)plain_len;
    DATA_BLOB out_blob;
    memset(&out_blob, 0, sizeof(out_blob));
    if (!CryptProtectData(&in_blob, L"huiyu-api-key", NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &out_blob)) {
        return -2;
    }
    int32_t needed = (int32_t)(out_blob.cbData * 2u);
    if (needed >= out_cap) {
        SecureZeroMemory(out_blob.pbData, out_blob.cbData);
        LocalFree(out_blob.pbData);
        return -3;
    }
    bytes_to_hex_lower(out_blob.pbData, (size_t)out_blob.cbData, (char *)out_hex);
    SecureZeroMemory(out_blob.pbData, out_blob.cbData);
    LocalFree(out_blob.pbData);
    return needed;
}

int32_t huiyu_net_dpapi_unprotect(
    const uint8_t *hex_in, int32_t hex_len,
    uint8_t *out_plain, int32_t out_cap
) {
    if (!out_plain || out_cap <= 0 || hex_len < 0 || (hex_len & 1) != 0) return -1;
    if (hex_len == 0) return 0;
    if (!hex_in) return -1;
    size_t bin_len = (size_t)(hex_len / 2);
    uint8_t *bin = (uint8_t *)malloc(bin_len);
    if (!bin) return -2;
    for (size_t i = 0; i < bin_len; ++i) {
        int hi = hex_nibble(hex_in[i * 2]);
        int lo = hex_nibble(hex_in[i * 2 + 1]);
        if (hi < 0 || lo < 0) {
            free(bin);
            return -3;
        }
        bin[i] = (uint8_t)((hi << 4) | lo);
    }
    DATA_BLOB in_blob;
    in_blob.pbData = (BYTE *)bin;
    in_blob.cbData = (DWORD)bin_len;
    DATA_BLOB out_blob;
    memset(&out_blob, 0, sizeof(out_blob));
    BOOL ok = CryptUnprotectData(&in_blob, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &out_blob);
    free(bin);
    if (!ok) return -4;
    if ((int32_t)out_blob.cbData > out_cap) {
        SecureZeroMemory(out_blob.pbData, out_blob.cbData);
        LocalFree(out_blob.pbData);
        return -5;
    }
    int32_t written = (int32_t)out_blob.cbData;
    if (written > 0) {
        memcpy(out_plain, out_blob.pbData, (size_t)written);
    }
    SecureZeroMemory(out_blob.pbData, out_blob.cbData);
    LocalFree(out_blob.pbData);
    return written;
}
