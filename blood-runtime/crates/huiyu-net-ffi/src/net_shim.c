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

    HANDLE cancel_event;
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
    uint64_t total_written = existing_len;
    const int k_max_transient_retries = 2;
    const int k_backoff_ms[2] = { 500, 1500 };

    for (int attempt = 0; attempt <= k_max_transient_retries; ++attempt) {
        if (attempt > 0) {
            if (j->cancel_event) {
                WaitForSingleObject(j->cancel_event, (DWORD)k_backoff_ms[attempt - 1]);
            }
            if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0) {
                dl_fail(j, 409, "download cancelled");
                goto cleanup;
            }
        }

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

        if (total_written > 0) {
            wchar_t range_hdr[96];
            swprintf(range_hdr, 96, L"Range: bytes=%llu-\r\n", (unsigned long long)total_written);
            WinHttpAddRequestHeaders(h_req, range_hdr, (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
        }

        if (!WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0)
            || !WinHttpReceiveResponse(h_req, NULL)) {
            DWORD err = GetLastError();
            if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0 || err == ERROR_WINHTTP_OPERATION_CANCELLED) {
                dl_fail(j, 409, "download cancelled");
                goto cleanup;
            }
            if (err == ERROR_WINHTTP_TIMEOUT) {
                dl_fail(j, 504, "download timed out (no auto-retry)");
                goto cleanup;
            }
            if (attempt < k_max_transient_retries) {
                AcquireSRWLockExclusive(&j->lock);
                if (j->h_request) { WinHttpCloseHandle(j->h_request); j->h_request = NULL; }
                ReleaseSRWLockExclusive(&j->lock);
                continue;
            }
            dl_fail(j, 502, "upstream connection or TLS handshake failed");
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
        if ((status == 429 || status == 502 || status == 503 || status == 504) && attempt < k_max_transient_retries) {
            AcquireSRWLockExclusive(&j->lock);
            if (j->h_request) { WinHttpCloseHandle(j->h_request); j->h_request = NULL; }
            ReleaseSRWLockExclusive(&j->lock);
            continue;
        }
        if (total_written == 0 && status != 200) {
            dl_fail(j, 502, "unexpected HTTP status for full download");
            goto cleanup;
        }
        if (total_written > 0 && status != 206 && status != 200) {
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
        if (total_written > 0 && status == 200) {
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

        int transient_drop = 0;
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
                    goto cleanup;
                }
                if (err == ERROR_WINHTTP_TIMEOUT) {
                    dl_fail(j, 504, "download read timed out (no auto-retry)");
                    goto cleanup;
                }
                if (attempt < k_max_transient_retries) {
                    transient_drop = 1;
                    break;
                }
                dl_fail(j, 502, "download stream read failed");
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

        if (transient_drop) {
            FlushFileBuffers(hfile);
            AcquireSRWLockExclusive(&j->lock);
            if (j->h_request) { WinHttpCloseHandle(j->h_request); j->h_request = NULL; }
            ReleaseSRWLockExclusive(&j->lock);
            continue;
        }
        break;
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
    j->cancel_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!j->cancel_event) {
        free(j);
        return -4;
    }

    j->thread = CreateThread(NULL, 0, download_worker_proc, j, 0, NULL);
    if (!j->thread) {
        CloseHandle(j->cancel_event);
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
    if (j->cancel_event) SetEvent(j->cancel_event);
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
    if (j->cancel_event) {
        CloseHandle(j->cancel_event);
        j->cancel_event = NULL;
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

// ---------------------------------------------------------------------------
// 6. Streaming File SHA-256 & Bounded Header Reader (Zero-OOM on Multi-GB Weights)
// ---------------------------------------------------------------------------

int32_t huiyu_net_sha256_file(
    const uint8_t *path_ptr, int32_t path_len,
    uint8_t *out_hex64,
    uint64_t *out_bytes
) {
    if (!path_ptr || path_len <= 0 || !out_hex64) return -1;
    if (out_bytes) *out_bytes = 0;
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;

    DWORD attrs = GetFileAttributesW(wpath);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        free(wpath);
        return -3; // NOT_FOUND
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        free(wpath);
        return -4; // IS_DIRECTORY
    }

    HANDLE h = CreateFileW(
        wpath,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_SEQUENTIAL_SCAN,
        NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) {
        return -5;
    }

    Sha256Ctx ctx;
    if (sha256_init(&ctx) != 0) {
        CloseHandle(h);
        return -6;
    }

    const size_t BUF_SZ = 1024 * 1024; // 1 MiB constant memory footprint
    uint8_t *buf = (uint8_t *)malloc(BUF_SZ);
    if (!buf) {
        sha256_abort(&ctx);
        CloseHandle(h);
        return -7;
    }

    uint64_t total = 0;
    DWORD got = 0;
    int32_t rc = 0;
    for (;;) {
        if (!ReadFile(h, buf, (DWORD)BUF_SZ, &got, NULL)) {
            rc = -8;
            break;
        }
        if (got == 0) break;
        if (sha256_update(&ctx, buf, (size_t)got) != 0) {
            rc = -8;
            break;
        }
        total += (uint64_t)got;
    }
    free(buf);
    CloseHandle(h);

    if (rc != 0) {
        sha256_abort(&ctx);
        return rc;
    }

    char hex[65];
    if (sha256_finish_hex(&ctx, hex) != 0) return -9;
    memcpy(out_hex64, hex, 64);
    if (out_bytes) *out_bytes = total;
    return 0;
}

int32_t huiyu_net_read_file_head(
    const uint8_t *path_ptr, int32_t path_len,
    uint8_t *out_buf, int32_t cap,
    uint64_t *out_total_bytes
) {
    if (!path_ptr || path_len <= 0 || !out_buf || cap <= 0) return -1;
    if (out_total_bytes) *out_total_bytes = 0;
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;

    DWORD attrs = GetFileAttributesW(wpath);
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        free(wpath);
        return -3; // NOT_FOUND
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        free(wpath);
        return -4; // IS_DIRECTORY
    }

    HANDLE h = CreateFileW(
        wpath,
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) {
        return -5;
    }

    LARGE_INTEGER fsz;
    if (GetFileSizeEx(h, &fsz) && fsz.QuadPart >= 0) {
        if (out_total_bytes) *out_total_bytes = (uint64_t)fsz.QuadPart;
    }

    int32_t total_read = 0;
    while (total_read < cap) {
        DWORD want = (DWORD)(cap - total_read);
        DWORD got = 0;
        if (!ReadFile(h, out_buf + total_read, want, &got, NULL)) {
            CloseHandle(h);
            return -6;
        }
        if (got == 0) break;
        total_read += (int32_t)got;
    }
    CloseHandle(h);
    return total_read;
}

// ---------------------------------------------------------------------------
// 7. Non-Blocking Background Subprocess Runner (Kill-On-Close Job, Zero Reactor Block)
// ---------------------------------------------------------------------------

typedef struct HuiyuExecJob {
    SRWLOCK lock;
    HANDLE thread;
    HANDLE cancel_event;
    HANDLE h_job;
    HANDLE h_proc;
    HANDLE h_pipe_read;
    wchar_t *cmd_line;
    wchar_t *work_dir;
    uint32_t timeout_ms;
    uint64_t start_qpc;
    volatile LONG64 end_qpc;
    volatile LONG state;      // 0=running, 1=completed(rc==0), 2=failed, 3=cancelled, 4=timeout
    volatile LONG exit_code;
    volatile LONG cancelled;
    char output_buf[16384];
    size_t output_len;
} HuiyuExecJob;

static void exec_append_output(HuiyuExecJob *j, const char *data, size_t len) {
    if (!data || len == 0) return;
    AcquireSRWLockExclusive(&j->lock);
    size_t cap = sizeof(j->output_buf) - 1;
    if (j->output_len < cap) {
        size_t avail = cap - j->output_len;
        size_t take = len < avail ? len : avail;
        memcpy(j->output_buf + j->output_len, data, take);
        j->output_len += take;
        j->output_buf[j->output_len] = '\0';
    }
    ReleaseSRWLockExclusive(&j->lock);
}

typedef struct ExecPipeDrainCtx {
    HuiyuExecJob *job;
    HANDLE r_pipe;
} ExecPipeDrainCtx;

static DWORD WINAPI exec_pipe_drain_proc(LPVOID param) {
    ExecPipeDrainCtx *ctx = (ExecPipeDrainCtx *)param;
    char rbuf[4096];
    for (;;) {
        DWORD got = 0;
        if (!ReadFile(ctx->r_pipe, rbuf, (DWORD)sizeof(rbuf), &got, NULL) || got == 0) {
            break;
        }
        exec_append_output(ctx->job, rbuf, (size_t)got);
    }
    return 0;
}

static DWORD WINAPI exec_worker_proc(LPVOID param) {
    HuiyuExecJob *j = (HuiyuExecJob *)param;

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE r_pipe = NULL;
    HANDLE w_pipe = NULL;
    if (!CreatePipe(&r_pipe, &w_pipe, &sa, 0)) {
        exec_append_output(j, "CreatePipe failed", 17);
        InterlockedExchange(&j->exit_code, -1);
        InterlockedExchange(&j->state, 2);
        InterlockedExchange64(&j->end_qpc, (LONG64)qpc_now());
        return 0;
    }
    SetHandleInformation(r_pipe, HANDLE_FLAG_INHERIT, 0);

    HANDLE h_job = CreateJobObjectW(NULL, NULL);
    if (h_job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(h_job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = w_pipe;
    si.hStdError = w_pipe;

    BOOL created = CreateProcessW(
        NULL,
        j->cmd_line,
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW | CREATE_SUSPENDED | BELOW_NORMAL_PRIORITY_CLASS,
        NULL,
        (j->work_dir && j->work_dir[0] != L'\0') ? j->work_dir : NULL,
        &si,
        &pi
    );
    CloseHandle(w_pipe);

    if (!created) {
        CloseHandle(r_pipe);
        if (h_job) CloseHandle(h_job);
        char msg[128];
        int n = snprintf(msg, sizeof(msg), "CreateProcessW failed (err=%lu)", (unsigned long)GetLastError());
        exec_append_output(j, msg, n > 0 ? (size_t)n : 0);
        InterlockedExchange(&j->exit_code, -2);
        InterlockedExchange(&j->state, 2);
        InterlockedExchange64(&j->end_qpc, (LONG64)qpc_now());
        return 0;
    }

    if (h_job) {
        AssignProcessToJobObject(h_job, pi.hProcess);
    }

    AcquireSRWLockExclusive(&j->lock);
    j->h_job = h_job;
    j->h_proc = pi.hProcess;
    j->h_pipe_read = r_pipe;
    ReleaseSRWLockExclusive(&j->lock);

    // Blocking pipe drain thread prevents child stdout/stderr pipe-full deadlock with zero polling
    ExecPipeDrainCtx drain_ctx;
    drain_ctx.job = j;
    drain_ctx.r_pipe = r_pipe;
    HANDLE drain_thread = CreateThread(NULL, 0, exec_pipe_drain_proc, &drain_ctx, 0, NULL);

    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    int timed_out = 0;
    HANDLE waits[2] = { pi.hProcess, j->cancel_event };
    DWORD wait_cnt = j->cancel_event ? 2u : 1u;
    DWORD wait_ms = (j->timeout_ms > 0u) ? (DWORD)j->timeout_ms : INFINITE;
    DWORD wr = WaitForMultipleObjects(wait_cnt, waits, FALSE, wait_ms);
    if (wr == WAIT_TIMEOUT) {
        timed_out = 1;
        if (h_job) TerminateJobObject(h_job, 1);
        else TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 2000);
    } else if (wr == WAIT_OBJECT_0 + 1) {
        if (h_job) TerminateJobObject(h_job, 1);
        else TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 2000);
    }

    if (drain_thread) {
        if (WaitForSingleObject(drain_thread, 2000) != WAIT_OBJECT_0) {
            CancelSynchronousIo(drain_thread);
            WaitForSingleObject(drain_thread, 1000);
        }
        CloseHandle(drain_thread);
    } else {
        char rbuf[4096];
        for (;;) {
            DWORD avail = 0;
            if (!PeekNamedPipe(r_pipe, NULL, 0, NULL, &avail, NULL) || avail == 0) break;
            DWORD want = avail < sizeof(rbuf) ? avail : (DWORD)sizeof(rbuf);
            DWORD got = 0;
            if (!ReadFile(r_pipe, rbuf, want, &got, NULL) || got == 0) break;
            exec_append_output(j, rbuf, (size_t)got);
        }
    }

    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    InterlockedExchange(&j->exit_code, (LONG)code);

    AcquireSRWLockExclusive(&j->lock);
    j->h_proc = NULL;
    j->h_job = NULL;
    j->h_pipe_read = NULL;
    ReleaseSRWLockExclusive(&j->lock);

    CloseHandle(r_pipe);
    CloseHandle(pi.hProcess);
    if (h_job) CloseHandle(h_job);

    if (InterlockedCompareExchange(&j->cancelled, 0, 0) != 0) {
        InterlockedExchange(&j->state, 3);
    } else if (timed_out) {
        exec_append_output(j, "\n[timeout]", 10);
        InterlockedExchange(&j->state, 4);
    } else if (code == 0) {
        InterlockedExchange(&j->state, 1);
    } else {
        InterlockedExchange(&j->state, 2);
    }
    InterlockedExchange64(&j->end_qpc, (LONG64)qpc_now());
    return 0;
}

int32_t huiyu_net_exec_start(
    const uint8_t *cmd_ptr, int32_t cmd_len,
    const uint8_t *dir_ptr, int32_t dir_len,
    uint32_t timeout_ms,
    uint64_t *out_handle
) {
    if (!cmd_ptr || cmd_len <= 0 || !out_handle) return -1;
    *out_handle = 0;

    HuiyuExecJob *j = (HuiyuExecJob *)calloc(1, sizeof(HuiyuExecJob));
    if (!j) return -2;
    InitializeSRWLock(&j->lock);
    j->cmd_line = utf8_to_wide_alloc((const char *)cmd_ptr, (size_t)cmd_len);
    j->work_dir = (dir_ptr && dir_len > 0) ? utf8_to_wide_alloc((const char *)dir_ptr, (size_t)dir_len) : NULL;
    if (!j->cmd_line) {
        free(j->work_dir);
        free(j);
        return -3;
    }
    j->cancel_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!j->cancel_event) {
        free(j->cmd_line);
        free(j->work_dir);
        free(j);
        return -4;
    }
    j->timeout_ms = timeout_ms;
    j->start_qpc = qpc_now();
    j->state = 0;

    j->thread = CreateThread(NULL, 0, exec_worker_proc, j, 0, NULL);
    if (!j->thread) {
        CloseHandle(j->cancel_event);
        free(j->cmd_line);
        free(j->work_dir);
        free(j);
        return -4;
    }
    *out_handle = (uint64_t)(uintptr_t)j;
    return 0;
}

int32_t huiyu_net_exec_poll(
    uint64_t handle,
    uint64_t *out_u64_3,
    uint8_t *out_text, int32_t text_cap
) {
    if (!handle || !out_u64_3) return -1;
    HuiyuExecJob *j = (HuiyuExecJob *)(uintptr_t)handle;
    LONG st = InterlockedCompareExchange(&j->state, 0, 0);
    LONG code = InterlockedCompareExchange(&j->exit_code, 0, 0);
    LONG64 eq = InterlockedCompareExchange64(&j->end_qpc, 0, 0);
    uint64_t end_qpc = eq > 0 ? (uint64_t)eq : qpc_now();

    out_u64_3[0] = (uint64_t)st;
    out_u64_3[1] = (uint64_t)(uint32_t)code;
    out_u64_3[2] = qpc_diff_us(j->start_qpc, end_qpc) / 1000ULL;

    int32_t written = 0;
    if (out_text && text_cap > 0) {
        AcquireSRWLockShared(&j->lock);
        size_t n = j->output_len;
        if (n > (size_t)text_cap) n = (size_t)text_cap;
        if (n > 0) memcpy(out_text, j->output_buf, n);
        written = (int32_t)n;
        ReleaseSRWLockShared(&j->lock);
    }
    return written;
}

int32_t huiyu_net_exec_cancel(uint64_t handle) {
    if (!handle) return 0;
    HuiyuExecJob *j = (HuiyuExecJob *)(uintptr_t)handle;
    InterlockedExchange(&j->cancelled, 1);
    if (j->cancel_event) SetEvent(j->cancel_event);
    AcquireSRWLockShared(&j->lock);
    if (j->h_job) {
        TerminateJobObject(j->h_job, 1);
    } else if (j->h_proc) {
        TerminateProcess(j->h_proc, 1);
    }
    ReleaseSRWLockShared(&j->lock);
    return 1;
}

int32_t huiyu_net_exec_wait(uint64_t handle, uint32_t timeout_ms) {
    if (!handle) return 1;
    HuiyuExecJob *j = (HuiyuExecJob *)(uintptr_t)handle;
    if (!j->thread) return 1;
    DWORD r = WaitForSingleObject(j->thread, timeout_ms);
    return r == WAIT_OBJECT_0 ? 1 : 0;
}

void huiyu_net_exec_close(uint64_t handle) {
    if (!handle) return;
    HuiyuExecJob *j = (HuiyuExecJob *)(uintptr_t)handle;
    huiyu_net_exec_cancel(handle);
    if (j->thread) {
        WaitForSingleObject(j->thread, 5000);
        CloseHandle(j->thread);
        j->thread = NULL;
    }
    if (j->cancel_event) {
        CloseHandle(j->cancel_event);
        j->cancel_event = NULL;
    }
    free(j->cmd_line);
    free(j->work_dir);
    free(j);
}

// ---------------------------------------------------------------------------
// 8. Non-Blocking Async WinHTTP Chunk Streamer (for `http.Outcome.Pull` SSE)
// ---------------------------------------------------------------------------

#define ASYNC_STREAM_RING_CAP (512 * 1024)

typedef struct HuiyuAsyncStream {
    SRWLOCK lock;
    CONDITION_VARIABLE space_cv;
    volatile LONG refcount;
    HANDLE thread;
    HINTERNET h_session;
    HINTERNET h_connect;
    HINTERNET h_request;
    wchar_t *wmethod;
    wchar_t *whost;
    wchar_t *wpath;
    wchar_t *wheaders;
    uint8_t *body;
    int32_t body_len;
    uint16_t port;
    int32_t connect_ms;
    int32_t recv_ms;
    uint32_t flags;
    volatile LONG state;      // 0=running, 1=done, 2=failed, 3=cancelled
    volatile LONG http_status;
    volatile LONG cancelled;
    uint8_t *ring;
    size_t head;
    size_t tail;
    size_t count;
    char content_type[128];
    char err_msg[256];
} HuiyuAsyncStream;

static void async_stream_release(HuiyuAsyncStream *s) {
    if (!s) return;
    if (InterlockedDecrement(&s->refcount) != 0) return;
    free(s->ring);
    free(s->wmethod);
    free(s->whost);
    free(s->wpath);
    free(s->wheaders);
    free(s->body);
    free(s);
}

static void async_stream_set_err(HuiyuAsyncStream *s, const char *msg) {
    AcquireSRWLockExclusive(&s->lock);
    snprintf(s->err_msg, sizeof(s->err_msg), "%s", msg ? msg : "stream error");
    ReleaseSRWLockExclusive(&s->lock);
}

static int async_stream_ring_push(HuiyuAsyncStream *s, const uint8_t *data, size_t len) {
    size_t off = 0;
    while (off < len) {
        if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) return 0;
        AcquireSRWLockExclusive(&s->lock);
        while (s->count == ASYNC_STREAM_RING_CAP && InterlockedCompareExchange(&s->cancelled, 0, 0) == 0) {
            SleepConditionVariableSRW(&s->space_cv, &s->lock, 100, 0);
        }
        if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
            ReleaseSRWLockExclusive(&s->lock);
            return 0;
        }
        size_t free_sp = ASYNC_STREAM_RING_CAP - s->count;
        if (free_sp > 0) {
            size_t take = (len - off) < free_sp ? (len - off) : free_sp;
            size_t first = ASYNC_STREAM_RING_CAP - s->tail;
            if (first > take) first = take;
            memcpy(s->ring + s->tail, data + off, first);
            if (take > first) {
                memcpy(s->ring, data + off + first, take - first);
            }
            s->tail = (s->tail + take) % ASYNC_STREAM_RING_CAP;
            s->count += take;
            off += take;
        }
        ReleaseSRWLockExclusive(&s->lock);
    }
    return 1;
}

static DWORD WINAPI async_stream_worker(LPVOID param) {
    HuiyuAsyncStream *s = (HuiyuAsyncStream *)param;
    if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
        InterlockedExchange(&s->state, 3);
        async_stream_release(s);
        return 0;
    }
    HINTERNET h_sess = open_winhttp_session(s->connect_ms, s->recv_ms);
    if (!h_sess) {
        async_stream_set_err(s, "WinHttpOpen failed");
        InterlockedExchange(&s->state, 2);
        async_stream_release(s);
        return 0;
    }
    HINTERNET h_conn = WinHttpConnect(h_sess, s->whost, (INTERNET_PORT)s->port, 0);
    if (!h_conn) {
        WinHttpCloseHandle(h_sess);
        async_stream_set_err(s, "WinHttpConnect failed");
        InterlockedExchange(&s->state, 2);
        async_stream_release(s);
        return 0;
    }
    DWORD open_flags = (s->flags & 1u) ? WINHTTP_FLAG_SECURE : 0u;
    HINTERNET h_req = WinHttpOpenRequest(h_conn, s->wmethod, s->wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, open_flags);
    if (!h_req) {
        WinHttpCloseHandle(h_conn);
        WinHttpCloseHandle(h_sess);
        async_stream_set_err(s, "WinHttpOpenRequest failed");
        InterlockedExchange(&s->state, 2);
        async_stream_release(s);
        return 0;
    }
    configure_winhttp_request_timeouts(h_req, s->connect_ms, s->recv_ms);
    DWORD redir = (s->flags & 2u) ? WINHTTP_OPTION_REDIRECT_POLICY_NEVER : WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
    WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    AcquireSRWLockExclusive(&s->lock);
    if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
        ReleaseSRWLockExclusive(&s->lock);
        WinHttpCloseHandle(h_req);
        WinHttpCloseHandle(h_conn);
        WinHttpCloseHandle(h_sess);
        InterlockedExchange(&s->state, 3);
        async_stream_release(s);
        return 0;
    }
    s->h_session = h_sess;
    s->h_connect = h_conn;
    s->h_request = h_req;
    ReleaseSRWLockExclusive(&s->lock);

    BOOL ok = WinHttpSendRequest(
        h_req,
        s->wheaders ? s->wheaders : WINHTTP_NO_ADDITIONAL_HEADERS,
        s->wheaders ? (DWORD)-1L : 0,
        (s->body && s->body_len > 0) ? (LPVOID)s->body : WINHTTP_NO_REQUEST_DATA,
        (DWORD)(s->body_len > 0 ? s->body_len : 0),
        (DWORD)(s->body_len > 0 ? s->body_len : 0),
        0
    );
    if (ok) {
        ok = WinHttpReceiveResponse(h_req, NULL);
    }
    if (!ok) {
        DWORD err = GetLastError();
        char emsg[128];
        snprintf(emsg, sizeof(emsg), "WinHTTP request failed (err=%lu)", (unsigned long)err);
        async_stream_set_err(s, emsg);
        HINTERNET close_req = NULL;
        AcquireSRWLockExclusive(&s->lock);
        close_req = s->h_request;
        s->h_request = NULL;
        s->h_connect = NULL;
        s->h_session = NULL;
        ReleaseSRWLockExclusive(&s->lock);
        if (close_req) WinHttpCloseHandle(close_req);
        WinHttpCloseHandle(h_conn);
        WinHttpCloseHandle(h_sess);
        InterlockedExchange(&s->state, InterlockedCompareExchange(&s->cancelled, 0, 0) ? 3 : 2);
        async_stream_release(s);
        return 0;
    }

    DWORD status_code = 0;
    DWORD sc_sz = sizeof(status_code);
    WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status_code, &sc_sz, WINHTTP_NO_HEADER_INDEX);
    InterlockedExchange(&s->http_status, (LONG)status_code);

    wchar_t wct[128];
    DWORD wct_sz = sizeof(wct);
    if (WinHttpQueryHeaders(h_req, WINHTTP_QUERY_CONTENT_TYPE, WINHTTP_HEADER_NAME_BY_INDEX, wct, &wct_sz, WINHTTP_NO_HEADER_INDEX)) {
        AcquireSRWLockExclusive(&s->lock);
        WideCharToMultiByte(CP_UTF8, 0, wct, -1, s->content_type, (int)sizeof(s->content_type), NULL, NULL);
        ReleaseSRWLockExclusive(&s->lock);
    }

    uint8_t buf[8192];
    int failed = 0;
    for (;;) {
        if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) break;
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(h_req, &avail)) {
            if (InterlockedCompareExchange(&s->cancelled, 0, 0) == 0) {
                DWORD err = GetLastError();
                char emsg[128];
                snprintf(emsg, sizeof(emsg), "WinHttpQueryDataAvailable failed (err=%lu)", (unsigned long)err);
                async_stream_set_err(s, emsg);
                failed = 1;
            }
            break;
        }
        if (avail == 0) break;
        DWORD to_read = avail < (DWORD)sizeof(buf) ? avail : (DWORD)sizeof(buf);
        DWORD got = 0;
        if (!WinHttpReadData(h_req, buf, to_read, &got)) {
            if (InterlockedCompareExchange(&s->cancelled, 0, 0) == 0) {
                DWORD err = GetLastError();
                char emsg[128];
                snprintf(emsg, sizeof(emsg), "WinHttpReadData failed (err=%lu)", (unsigned long)err);
                async_stream_set_err(s, emsg);
                failed = 1;
            }
            break;
        }
        if (got == 0) break;
        if (!async_stream_ring_push(s, buf, (size_t)got)) break;
    }

    HINTERNET close_req = NULL;
    AcquireSRWLockExclusive(&s->lock);
    close_req = s->h_request;
    s->h_request = NULL;
    s->h_connect = NULL;
    s->h_session = NULL;
    ReleaseSRWLockExclusive(&s->lock);
    if (close_req) WinHttpCloseHandle(close_req);
    WinHttpCloseHandle(h_conn);
    WinHttpCloseHandle(h_sess);

    if (InterlockedCompareExchange(&s->cancelled, 0, 0) != 0) {
        InterlockedExchange(&s->state, 3);
    } else if (failed) {
        InterlockedExchange(&s->state, 2);
    } else {
        InterlockedExchange(&s->state, 1);
    }
    async_stream_release(s);
    return 0;
}

int32_t huiyu_net_async_stream_start(
    const uint8_t *method_ptr, int32_t method_len,
    const uint8_t *host_ptr, int32_t host_len,
    uint16_t port,
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *headers_ptr, int32_t headers_len,
    const uint8_t *body_ptr, int32_t body_len,
    int32_t connect_ms, int32_t recv_ms,
    uint32_t flags,
    uint64_t *out_handle
) {
    if (!out_handle || !method_ptr || !host_ptr || !path_ptr) return -1;
    *out_handle = 0;
    HuiyuAsyncStream *s = (HuiyuAsyncStream *)calloc(1, sizeof(HuiyuAsyncStream));
    if (!s) return -2;
    InitializeSRWLock(&s->lock);
    InitializeConditionVariable(&s->space_cv);
    s->refcount = 1;
    s->ring = (uint8_t *)malloc(ASYNC_STREAM_RING_CAP);
    s->wmethod = utf8_to_wide_alloc((const char *)method_ptr, (size_t)method_len);
    s->whost = utf8_to_wide_alloc((const char *)host_ptr, (size_t)host_len);
    s->wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    s->wheaders = (headers_ptr && headers_len > 0) ? utf8_to_wide_alloc((const char *)headers_ptr, (size_t)headers_len) : NULL;
    if (body_ptr && body_len > 0) {
        s->body = (uint8_t *)malloc((size_t)body_len);
        if (s->body) {
            memcpy(s->body, body_ptr, (size_t)body_len);
            s->body_len = body_len;
        }
    }
    if (!s->ring || !s->wmethod || !s->whost || !s->wpath) {
        async_stream_release(s);
        return -3;
    }
    s->port = port;
    s->connect_ms = connect_ms;
    s->recv_ms = recv_ms;
    s->flags = flags;
    InterlockedIncrement(&s->refcount); // worker thread's reference
    s->thread = CreateThread(NULL, 0, async_stream_worker, s, 0, NULL);
    if (!s->thread) {
        InterlockedDecrement(&s->refcount);
        async_stream_release(s);
        return -4;
    }
    *out_handle = (uint64_t)(uintptr_t)s;
    return 0;
}

int32_t huiyu_net_async_stream_pull(
    uint64_t handle,
    uint8_t *dst, int32_t cap,
    uint64_t *out_u64_2
) {
    if (!handle || !out_u64_2) return -1;
    HuiyuAsyncStream *s = (HuiyuAsyncStream *)(uintptr_t)handle;
    int32_t taken = 0;
    int was_full = 0;
    AcquireSRWLockExclusive(&s->lock);
    if (dst && cap > 0 && s->count > 0) {
        was_full = (s->count == ASYNC_STREAM_RING_CAP);
        size_t want = (size_t)cap < s->count ? (size_t)cap : s->count;
        size_t first = ASYNC_STREAM_RING_CAP - s->head;
        if (first > want) first = want;
        memcpy(dst, s->ring + s->head, first);
        if (want > first) {
            memcpy(dst + first, s->ring, want - first);
        }
        s->head = (s->head + want) % ASYNC_STREAM_RING_CAP;
        s->count -= want;
        taken = (int32_t)want;
    }
    size_t rem = s->count;
    ReleaseSRWLockExclusive(&s->lock);
    if (was_full && taken > 0) {
        WakeConditionVariable(&s->space_cv);
    }
    LONG st = InterlockedCompareExchange(&s->state, 0, 0);
    // Keep reporting state=0 (running) while buffered ring bytes remain unread
    out_u64_2[0] = (rem > 0 && st == 1) ? 0ULL : (uint64_t)st;
    out_u64_2[1] = (uint64_t)(uint32_t)InterlockedCompareExchange(&s->http_status, 0, 0);
    return taken;
}

int32_t huiyu_net_async_stream_cancel(uint64_t handle) {
    if (!handle) return 0;
    HuiyuAsyncStream *s = (HuiyuAsyncStream *)(uintptr_t)handle;
    InterlockedExchange(&s->cancelled, 1);
    HINTERNET h_req = NULL;
    AcquireSRWLockExclusive(&s->lock);
    h_req = s->h_request;
    s->h_request = NULL;
    ReleaseSRWLockExclusive(&s->lock);
    WakeAllConditionVariable(&s->space_cv);
    if (h_req) WinHttpCloseHandle(h_req);
    return 1;
}

void huiyu_net_async_stream_close(uint64_t handle) {
    if (!handle) return;
    HuiyuAsyncStream *s = (HuiyuAsyncStream *)(uintptr_t)handle;
    huiyu_net_async_stream_cancel(handle);
    if (s->thread) {
        WaitForSingleObject(s->thread, 5000);
        CloseHandle(s->thread);
        s->thread = NULL;
    }
    // Release caller's reference; if worker timed out in WinHTTP, worker safely frees struct on exit.
    async_stream_release(s);
}

// ---------------------------------------------------------------------------
// 9. CNG CSPRNG Random Bytes & Streaming File Append (Chunked Uploads)
// ---------------------------------------------------------------------------

int32_t huiyu_net_random_bytes(uint8_t *out, int32_t len) {
    if (!out || len <= 0) return -1;
    if (BCryptGenRandom(NULL, out, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        return -2;
    }
    return 0;
}

int32_t huiyu_net_append_file(
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *data, int32_t data_len,
    uint64_t *out_new_size
) {
    if (!path_ptr || path_len <= 0 || data_len < 0) return -1;
    if (out_new_size) *out_new_size = 0;
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;
    HANDLE h = CreateFileW(
        wpath,
        FILE_APPEND_DATA | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) return -3;

    int32_t rc = 0;
    if (data && data_len > 0) {
        DWORD off = 0;
        while (off < (DWORD)data_len) {
            DWORD wrote = 0;
            if (!WriteFile(h, data + off, (DWORD)data_len - off, &wrote, NULL)) {
                rc = -4;
                break;
            }
            if (wrote == 0) { rc = -5; break; }
            off += wrote;
        }
    }
    if (rc == 0 && out_new_size) {
        LARGE_INTEGER fsz;
        if (GetFileSizeEx(h, &fsz) && fsz.QuadPart >= 0) {
            *out_new_size = (uint64_t)fsz.QuadPart;
        }
    }
    CloseHandle(h);
    return rc;
}

int32_t huiyu_net_file_stat_mtime(
    const uint8_t *path_ptr, int32_t path_len,
    uint64_t *out_size, uint64_t *out_mtime
) {
    if (!path_ptr || path_len <= 0) return -1;
    if (out_size) *out_size = 0;
    if (out_mtime) *out_mtime = 0;
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;
    WIN32_FILE_ATTRIBUTE_DATA fad;
    BOOL ok = GetFileAttributesExW(wpath, GetFileExInfoStandard, &fad);
    free(wpath);
    if (!ok || (fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) return -3;
    if (out_size) {
        *out_size = ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
    }
    if (out_mtime) {
        *out_mtime = ((uint64_t)fad.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)fad.ftLastWriteTime.dwLowDateTime;
    }
    return 0;
}

int32_t huiyu_net_read_file_range(
    const uint8_t *path_ptr, int32_t path_len,
    uint64_t offset, uint64_t req_len,
    uint8_t *out_buf, int32_t out_cap,
    uint64_t *out_total_size
) {
    if (!path_ptr || path_len <= 0 || !out_buf || out_cap <= 0) return -1;
    if (out_total_size) *out_total_size = 0;
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;
    HANDLE h = CreateFileW(
        wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) return -3;

    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(h, &fsz) || fsz.QuadPart < 0) {
        CloseHandle(h);
        return -4;
    }
    uint64_t total = (uint64_t)fsz.QuadPart;
    if (out_total_size) *out_total_size = total;
    if (offset >= total || req_len == 0) {
        CloseHandle(h);
        return 0;
    }
    LARGE_INTEGER seek_pos;
    seek_pos.QuadPart = (LONGLONG)offset;
    if (!SetFilePointerEx(h, seek_pos, NULL, FILE_BEGIN)) {
        CloseHandle(h);
        return -5;
    }
    uint64_t remain = total - offset;
    uint64_t want = req_len < remain ? req_len : remain;
    if (want > (uint64_t)out_cap) want = (uint64_t)out_cap;
    DWORD total_read = 0;
    while (total_read < (DWORD)want) {
        DWORD got = 0;
        if (!ReadFile(h, out_buf + total_read, (DWORD)want - total_read, &got, NULL) || got == 0) break;
        total_read += got;
    }
    CloseHandle(h);
    return (int32_t)total_read;
}

// ---------------------------------------------------------------------------
// 9. PowerShell Export-Clixml DPAPI SecureString (UTF-16LE) Decryptor
// ---------------------------------------------------------------------------

int32_t huiyu_net_dpapi_unprotect_utf16(
    const uint8_t *hex_in, int32_t hex_len,
    uint8_t *out_utf8, int32_t out_cap
) {
    if (!out_utf8 || out_cap <= 0 || hex_len <= 0 || (hex_len & 1) != 0 || !hex_in) return -1;
    size_t bin_len = (size_t)(hex_len / 2);
    uint8_t *bin = (uint8_t *)malloc(bin_len);
    if (!bin) return -2;
    for (size_t i = 0; i < bin_len; ++i) {
        int hi = hex_nibble(hex_in[i * 2]);
        int lo = hex_nibble(hex_in[i * 2 + 1]);
        if (hi < 0 || lo < 0) { free(bin); return -3; }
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
    if ((out_blob.cbData & 1u) != 0u) {
        SecureZeroMemory(out_blob.pbData, out_blob.cbData);
        LocalFree(out_blob.pbData);
        return -5;
    }
    int wchars = (int)(out_blob.cbData / 2u);
    int written = WideCharToMultiByte(CP_UTF8, 0, (const wchar_t *)out_blob.pbData, wchars, (char *)out_utf8, out_cap, NULL, NULL);
    SecureZeroMemory(out_blob.pbData, out_blob.cbData);
    LocalFree(out_blob.pbData);
    if (written <= 0) return -6;
    return written;
}

// ---------------------------------------------------------------------------
// 10. Outbound-Only Muse Cloudflare Worker Relay Bridge (Rust relay/client.rs parity)
// ---------------------------------------------------------------------------

#define MUSE_RELAY_PART_BYTES (128u * 1024u)
#define MUSE_RELAY_UPLOAD_WINDOW_PARTS 4u
#define MUSE_RELAY_PARALLEL_LANES 4u
#define MUSE_RELAY_MAX_CMD_BYTES (12u * 1024u * 1024u)
#define MUSE_RELAY_MAX_UPSTREAM_BYTES (32u * 1024u * 1024u)
#define MUSE_RELAY_MAX_INFLIGHT 12

#ifndef WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL
#define WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL 133
#endif
#ifndef WINHTTP_PROTOCOL_FLAG_HTTP2
#define WINHTTP_PROTOCOL_FLAG_HTTP2 0x1
#endif

typedef struct HuiyuMuseRelay {
    SRWLOCK lock;
    CONDITION_VARIABLE inflight_cv;
    HANDLE stop_event;
    volatile LONG refcount;
    wchar_t *relay_host;
    uint16_t relay_port;
    int relay_https;
    char *agent_token;
    uint16_t local_port;
    char *local_token;
    HINTERNET relay_sess;
    HINTERNET relay_conn;
    HINTERNET poll_sess;
    HINTERNET poll_conn;
    HINTERNET local_sess;
    HINTERNET local_conn;
    volatile LONG stop_flag;
    volatile LONG inflight_cmds;
    HINTERNET active_poll_sess;
    HINTERNET active_poll_req;
    HANDLE poll_thread;
} HuiyuMuseRelay;

static void muse_relay_release(HuiyuMuseRelay *r) {
    if (!r) return;
    if (InterlockedDecrement(&r->refcount) != 0) return;
    if (r->stop_event) CloseHandle(r->stop_event);
    if (r->relay_conn) WinHttpCloseHandle(r->relay_conn);
    if (r->relay_sess) WinHttpCloseHandle(r->relay_sess);
    if (r->poll_conn) WinHttpCloseHandle(r->poll_conn);
    if (r->poll_sess) WinHttpCloseHandle(r->poll_sess);
    if (r->local_conn) WinHttpCloseHandle(r->local_conn);
    if (r->local_sess) WinHttpCloseHandle(r->local_sess);
    free(r->relay_host);
    if (r->agent_token) { SecureZeroMemory(r->agent_token, strlen(r->agent_token)); free(r->agent_token); }
    if (r->local_token) { SecureZeroMemory(r->local_token, strlen(r->local_token)); free(r->local_token); }
    free(r);
}

static void muse_sleep_interruptible(HuiyuMuseRelay *r, int total_ms) {
    if (total_ms <= 0 || InterlockedCompareExchange(&r->stop_flag, 0, 0) != 0) return;
    if (r->stop_event) {
        WaitForSingleObject(r->stop_event, (DWORD)total_ms);
    }
}

static void muse_inflight_dec(HuiyuMuseRelay *r) {
    AcquireSRWLockExclusive(&r->lock);
    InterlockedDecrement(&r->inflight_cmds);
    ReleaseSRWLockExclusive(&r->lock);
    WakeAllConditionVariable(&r->inflight_cv);
}

typedef struct MuseSharedUploadBody {
    volatile LONG refcount;
    HuiyuMuseRelay *relay;
    uint8_t *data;
    size_t len;
    size_t win_bytes;
    uint64_t first_part;
    LONG total_chunks;
    volatile LONG next_chunk;
    volatile LONG failed;
    char fam[32];
    char jid[64];
    char res_sha[80];
} MuseSharedUploadBody;

static void muse_shared_upload_body_release(MuseSharedUploadBody *b) {
    if (!b) return;
    if (InterlockedDecrement(&b->refcount) != 0) return;
    free(b->data);
    muse_relay_release(b->relay);
    free(b);
}

typedef struct MuseRelayCmdTask {
    HuiyuMuseRelay *relay;
    char ticket[96];
    char method[16];
    char *path;
    uint8_t *body;
    size_t body_len;
    int parallel;
} MuseRelayCmdTask;

static int muse_parse_origin_url(const char *url, wchar_t **out_host, uint16_t *out_port, int *out_https) {
    if (!url || !out_host || !out_port || !out_https) return -1;
    int is_https = 0;
    const char *p = NULL;
    if (strncmp(url, "https://", 8) == 0) {
        is_https = 1;
        p = url + 8;
    } else if (strncmp(url, "http://", 7) == 0) {
        is_https = 0;
        p = url + 7;
    } else {
        return -2;
    }
    const char *end = p;
    while (*end && *end != '/' && *end != '?' && *end != '#') ++end;
    const char *colon = NULL;
    for (const char *c = p; c < end; ++c) {
        if (*c == ':') colon = c;
    }
    size_t hlen = colon ? (size_t)(colon - p) : (size_t)(end - p);
    if (hlen == 0 || hlen > 255) return -3;
    uint16_t port = is_https ? 443 : 80;
    if (colon && colon + 1 < end) {
        unsigned long pv = strtoul(colon + 1, NULL, 10);
        if (pv == 0 || pv > 65535) return -4;
        port = (uint16_t)pv;
    }
    *out_host = utf8_to_wide_alloc(p, hlen);
    if (!*out_host) return -5;
    *out_port = port;
    *out_https = is_https;
    return 0;
}

static int muse_http_exchange_conn(
    HINTERNET pooled_conn,
    const wchar_t *host,
    uint16_t port,
    int is_https,
    const char *method,
    const char *path,
    const char *headers_utf8,
    const uint8_t *body,
    size_t body_len,
    int connect_ms,
    int recv_ms,
    size_t max_resp_bytes,
    HuiyuMuseRelay *track_poll,
    uint16_t *out_status,
    uint8_t **out_body,
    size_t *out_body_len,
    char *out_fwd_headers,
    size_t fwd_hdr_cap,
    char *out_result_sha,
    size_t result_sha_cap
) {
    if (out_status) *out_status = 0;
    if (out_body) *out_body = NULL;
    if (out_body_len) *out_body_len = 0;
    if (out_fwd_headers && fwd_hdr_cap > 0) out_fwd_headers[0] = '\0';
    if (out_result_sha && result_sha_cap > 0) out_result_sha[0] = '\0';

    HINTERNET h_sess = NULL;
    HINTERNET h_conn = pooled_conn;
    int own_conn = 0;
    if (!h_conn) {
        h_sess = open_winhttp_session(connect_ms, recv_ms);
        if (!h_sess) return -1;
        h_conn = WinHttpConnect(h_sess, host, port, 0);
        if (!h_conn) { WinHttpCloseHandle(h_sess); return -2; }
        own_conn = 1;
    }

    wchar_t *wmethod = utf8_to_wide_alloc(method, strlen(method));
    wchar_t *wpath = utf8_to_wide_alloc(path, strlen(path));
    if (!wmethod || !wpath) {
        free(wmethod); free(wpath);
        if (own_conn) { WinHttpCloseHandle(h_conn); WinHttpCloseHandle(h_sess); }
        return -3;
    }

    DWORD req_flags = is_https ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET h_req = WinHttpOpenRequest(h_conn, wmethod, wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, req_flags);
    free(wmethod); free(wpath);
    if (!h_req) {
        if (own_conn) { WinHttpCloseHandle(h_conn); WinHttpCloseHandle(h_sess); }
        return -4;
    }

    WinHttpSetTimeouts(h_req, 0, connect_ms > 0 ? connect_ms : 10000, 15000, recv_ms > 0 ? recv_ms : 30000);
    DWORD redir_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir_policy, sizeof(redir_policy));

    if (headers_utf8 && headers_utf8[0] != '\0') {
        wchar_t *whdrs = utf8_to_wide_alloc(headers_utf8, strlen(headers_utf8));
        if (whdrs) {
            WinHttpAddRequestHeaders(h_req, whdrs, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
            free(whdrs);
        }
    }

    int close_req = 1;
    int close_sess = own_conn;
    if (track_poll) {
        AcquireSRWLockExclusive(&track_poll->lock);
        if (InterlockedCompareExchange(&track_poll->stop_flag, 0, 0) != 0) {
            ReleaseSRWLockExclusive(&track_poll->lock);
            WinHttpCloseHandle(h_req);
            if (own_conn) {
                WinHttpCloseHandle(h_conn);
                WinHttpCloseHandle(h_sess);
            }
            return -5;
        }
        track_poll->active_poll_sess = own_conn ? h_sess : NULL;
        track_poll->active_poll_req = h_req;
        ReleaseSRWLockExclusive(&track_poll->lock);
    }

    BOOL ok = WinHttpSendRequest(
        h_req,
        WINHTTP_NO_ADDITIONAL_HEADERS, 0,
        body && body_len > 0 ? (LPVOID)body : WINHTTP_NO_REQUEST_DATA,
        (DWORD)body_len,
        (DWORD)body_len,
        0
    );
    if (ok) ok = WinHttpReceiveResponse(h_req, NULL);

    int rc = 0;
    if (!ok) {
        rc = -5;
    } else {
        DWORD st = 0, st_sz = sizeof(st);
        WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &st, &st_sz, WINHTTP_NO_HEADER_INDEX);
        if (out_status) *out_status = (uint16_t)st;

        // Extract whitelisted upstream headers if requested
        if (out_fwd_headers && fwd_hdr_cap > 32) {
            static const wchar_t *kFwdNames[] = {
                L"Content-Type",
                L"X-Result-Mime",
                L"X-Result-Offset",
                L"X-Result-Bytes",
                L"X-Result-Sha256",
                L"X-Part-Sha256",
                L"X-Part-Bytes",
                L"ETag",
                L"Accept-Ranges",
                L"Retry-After",
                L"Content-Length"
            };
            static const char *kOutNames[] = {
                "Content-Type",
                "X-Result-Mime",
                "X-Result-Offset",
                "X-Result-Bytes",
                "X-Result-Sha256",
                "X-Part-Sha256",
                "X-Part-Bytes",
                "ETag",
                "Accept-Ranges",
                "Retry-After",
                "X-Upstream-Content-Length"
            };
            size_t pos = 0;
            for (size_t i = 0; i < sizeof(kFwdNames) / sizeof(kFwdNames[0]); ++i) {
                wchar_t wval[512];
                DWORD vlen = sizeof(wval);
                if (WinHttpQueryHeaders(h_req, WINHTTP_QUERY_CUSTOM, kFwdNames[i], wval, &vlen, WINHTTP_NO_HEADER_INDEX)) {
                    char val_utf8[512];
                    int vn = WideCharToMultiByte(CP_UTF8, 0, wval, -1, val_utf8, (int)sizeof(val_utf8), NULL, NULL);
                    if (vn > 1) {
                        if (i == 4 && out_result_sha && result_sha_cap > 0) {
                            snprintf(out_result_sha, result_sha_cap, "%s", val_utf8);
                        }
                        int n = snprintf(out_fwd_headers + pos, fwd_hdr_cap - pos, "%s: %s\r\n", kOutNames[i], val_utf8);
                        if (n > 0 && pos + (size_t)n < fwd_hdr_cap) pos += (size_t)n;
                    }
                }
            }
        }

        if (out_body && out_body_len && max_resp_bytes > 0) {
            size_t cap = 4096;
            size_t len = 0;
            uint8_t *buf = (uint8_t *)malloc(cap);
            if (!buf) {
                rc = -6;
            } else {
                for (;;) {
                    DWORD avail = 0;
                    if (!WinHttpQueryDataAvailable(h_req, &avail)) { rc = -7; break; }
                    if (avail == 0) break;
                    if (len + (size_t)avail > max_resp_bytes) { rc = -8; break; }
                    if (len + (size_t)avail + 1 > cap) {
                        size_t ncap = cap * 2;
                        while (ncap < len + (size_t)avail + 1) ncap *= 2;
                        if (ncap > max_resp_bytes + 1) ncap = max_resp_bytes + 1;
                        uint8_t *nbuf = (uint8_t *)realloc(buf, ncap);
                        if (!nbuf) { rc = -6; break; }
                        buf = nbuf;
                        cap = ncap;
                    }
                    DWORD got = 0;
                    if (!WinHttpReadData(h_req, buf + len, avail, &got)) { rc = -7; break; }
                    if (got == 0) break;
                    len += (size_t)got;
                }
                if (rc == 0) {
                    buf[len] = '\0';
                    *out_body = buf;
                    *out_body_len = len;
                } else {
                    free(buf);
                }
            }
        }
    }

    if (track_poll) {
        AcquireSRWLockExclusive(&track_poll->lock);
        if (track_poll->active_poll_req == h_req) {
            track_poll->active_poll_req = NULL;
        } else {
            close_req = 0;
        }
        if (own_conn) {
            if (track_poll->active_poll_sess == h_sess) {
                track_poll->active_poll_sess = NULL;
            } else {
                close_sess = 0;
            }
        }
        ReleaseSRWLockExclusive(&track_poll->lock);
    }

    if (close_req) WinHttpCloseHandle(h_req);
    if (own_conn) {
        WinHttpCloseHandle(h_conn);
        if (close_sess) WinHttpCloseHandle(h_sess);
    }
    return rc;
}

static int muse_http_exchange(
    const wchar_t *host,
    uint16_t port,
    int is_https,
    const char *method,
    const char *path,
    const char *headers_utf8,
    const uint8_t *body,
    size_t body_len,
    int connect_ms,
    int recv_ms,
    size_t max_resp_bytes,
    HuiyuMuseRelay *track_poll,
    uint16_t *out_status,
    uint8_t **out_body,
    size_t *out_body_len,
    char *out_fwd_headers,
    size_t fwd_hdr_cap,
    char *out_result_sha,
    size_t result_sha_cap
) {
    return muse_http_exchange_conn(
        NULL, host, port, is_https, method, path, headers_utf8, body, body_len,
        connect_ms, recv_ms, max_resp_bytes, track_poll,
        out_status, out_body, out_body_len,
        out_fwd_headers, fwd_hdr_cap, out_result_sha, result_sha_cap
    );
}

static DWORD WINAPI muse_parallel_upload_worker_thread(LPVOID param) {
    MuseSharedUploadBody *shared = (MuseSharedUploadBody *)param;
    HuiyuMuseRelay *r = shared->relay;
    for (;;) {
        if (InterlockedCompareExchange(&r->stop_flag, 0, 0) != 0 ||
            InterlockedCompareExchange(&shared->failed, 0, 0) != 0) {
            break;
        }
        LONG idx = InterlockedIncrement(&shared->next_chunk) - 1;
        if (idx >= shared->total_chunks) break;

        size_t off = (size_t)idx * shared->win_bytes;
        if (off >= shared->len) break;
        size_t chunk_len = shared->len - off;
        if (chunk_len > shared->win_bytes) chunk_len = shared->win_bytes;

        uint8_t part_hex[65];
        memset(part_hex, 0, sizeof(part_hex));
        if (huiyu_net_sha256_bytes(shared->data + off, (uint64_t)chunk_len, part_hex) != 0) {
            InterlockedExchange(&shared->failed, 1);
            break;
        }

        uint64_t pnum = shared->first_part + (uint64_t)(off / (size_t)MUSE_RELAY_PART_BYTES);
        char path[160];
        char hdrs[1024];
        snprintf(path, sizeof(path), "/_agent/parts/%s/%s/%llu",
            shared->fam, shared->jid, (unsigned long long)pnum);
        snprintf(hdrs, sizeof(hdrs),
            "Authorization: Bearer %s\r\nUser-Agent: Huiyu-Muse/1.0\r\nContent-Type: application/octet-stream\r\nX-Result-Sha256: %s\r\nX-Part-Sha256: %s\r\n",
            r->agent_token, shared->res_sha, (const char *)part_hex);

        int ok = 0;
        for (int attempt = 0; attempt < 2; ++attempt) {
            if (InterlockedCompareExchange(&r->stop_flag, 0, 0) != 0 ||
                InterlockedCompareExchange(&shared->failed, 0, 0) != 0) {
                break;
            }
            uint16_t u_st = 0;
            int urc = muse_http_exchange_conn(
                r->relay_conn, r->relay_host, r->relay_port, r->relay_https,
                "POST", path, hdrs,
                shared->data + off, chunk_len,
                10000, 30000, 4096,
                NULL, &u_st, NULL, NULL, NULL, 0, NULL, 0
            );
            if (urc == 0 && u_st >= 200 && u_st < 300) {
                ok = 1;
                break;
            }
            if (attempt == 0) muse_sleep_interruptible(r, 200);
        }
        if (!ok) {
            InterlockedExchange(&shared->failed, 1);
            break;
        }
    }
    muse_shared_upload_body_release(shared);
    return 0;
}

static const char *muse_skip_ws(const char *p, const char *end) {
    while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) ++p;
    return p;
}

static const char *muse_skip_json_value(const char *p, const char *end) {
    p = muse_skip_ws(p, end);
    if (p >= end) return end;
    if (*p == '"') {
        ++p;
        while (p < end) {
            if (*p == '\\' && p + 1 < end) { p += 2; continue; }
            if (*p == '"') return p + 1;
            ++p;
        }
        return end;
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        int in_str = 0;
        while (p < end) {
            char c = *p++;
            if (in_str) {
                if (c == '\\' && p < end) { ++p; continue; }
                if (c == '"') in_str = 0;
            } else {
                if (c == '"') in_str = 1;
                else if (c == '{' || c == '[') depth++;
                else if (c == '}' || c == ']') {
                    depth--;
                    if (depth == 0) return p;
                }
            }
        }
        return end;
    }
    while (p < end && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') ++p;
    return p;
}

static int muse_json_unescape_str(const char *s, const char *e, char *out, size_t cap) {
    if (!out || cap == 0 || s >= e || *s != '"') return -1;
    ++s;
    size_t pos = 0;
    while (s < e && *s != '"') {
        char c = *s++;
        if (c == '\\' && s < e) {
            char esc = *s++;
            if (esc == 'n') c = '\n';
            else if (esc == 'r') c = '\r';
            else if (esc == 't') c = '\t';
            else c = esc;
        }
        if (pos + 1 < cap) out[pos++] = c;
    }
    out[pos] = '\0';
    return (int)pos;
}

static int muse_parse_command_json(const uint8_t *json, size_t len, MuseRelayCmdTask *task) {
    const char *p = (const char *)json;
    const char *end = p + len;
    p = muse_skip_ws(p, end);
    if (p >= end || *p != '{') return -1;
    ++p;
    while (p < end) {
        p = muse_skip_ws(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { ++p; continue; }
        if (*p != '"') return -2;
        const char *k_end = muse_skip_json_value(p, end);
        char key[64];
        muse_json_unescape_str(p, k_end, key, sizeof(key));
        p = muse_skip_ws(k_end, end);
        if (p >= end || *p != ':') return -3;
        ++p;
        const char *v_start = muse_skip_ws(p, end);
        const char *v_end = muse_skip_json_value(v_start, end);
        if (strcmp(key, "ticket") == 0 && v_start < v_end && *v_start == '"') {
            muse_json_unescape_str(v_start, v_end, task->ticket, sizeof(task->ticket));
        } else if (strcmp(key, "method") == 0 && v_start < v_end && *v_start == '"') {
            muse_json_unescape_str(v_start, v_end, task->method, sizeof(task->method));
        } else if (strcmp(key, "path") == 0 && v_start < v_end && *v_start == '"') {
            size_t plen = (size_t)(v_end - v_start) + 4;
            task->path = (char *)malloc(plen);
            if (task->path) muse_json_unescape_str(v_start, v_end, task->path, plen);
        } else if (strcmp(key, "parallel") == 0) {
            if ((size_t)(v_end - v_start) >= 4 && strncmp(v_start, "true", 4) == 0) task->parallel = 1;
        } else if (strcmp(key, "body") == 0 && v_start < v_end) {
            if (!((size_t)(v_end - v_start) == 4 && strncmp(v_start, "null", 4) == 0)) {
                size_t blen = (size_t)(v_end - v_start);
                task->body = (uint8_t *)malloc(blen + 1);
                if (task->body) {
                    memcpy(task->body, v_start, blen);
                    task->body[blen] = '\0';
                    task->body_len = blen;
                }
            }
        }
        p = v_end;
    }
    if (task->ticket[0] == '\0' || task->method[0] == '\0' || !task->path || task->path[0] != '/') return -4;
    if (strcmp(task->method, "GET") != 0
        && strcmp(task->method, "POST") != 0
        && strcmp(task->method, "DELETE") != 0
        && strcmp(task->method, "HEAD") != 0) {
        return -5;
    }
    for (const char *t = task->ticket; *t; ++t) {
        unsigned char c = (unsigned char)*t;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_')) {
            return -5;
        }
    }
    for (const char *q = task->path; *q; ++q) {
        unsigned char c = (unsigned char)*q;
        if (c < 0x20 || c == 0x7f || c == '\\' || c == '#') return -6;
        if (c == '%' && q[1] && q[2]) {
            char h1 = q[1], h2 = q[2];
            if ((h1 == '0' && (h2 == '0' || h2 == 'a' || h2 == 'A' || h2 == 'd' || h2 == 'D'))
                || (h1 == '5' && (h2 == 'c' || h2 == 'C'))
                || (h1 == '2' && (h2 == 'e' || h2 == 'E'))) {
                return -6;
            }
        }
    }
    if (strstr(task->path, "..") != NULL) return -6;

    // Extract bare path before '?' for strict remote data-plane allowlist matching.
    const char *qmark = strchr(task->path, '?');
    size_t bare_len = qmark ? (size_t)(qmark - task->path) : strlen(task->path);
    int allowed = 0;
    if ((bare_len == 9 && strncmp(task->path, "/api/muse", 9) == 0)
        || (bare_len > 10 && strncmp(task->path, "/api/muse/", 10) == 0)) {
        allowed = 1;
    } else {
        static const char *kModelPrefixes[] = {
            "/api/anima/",
            "/api/moss/",
            "/api/qwen/",
            "/api/creative/",
            "/api/keyframe/",
            "/api/manga/"
        };
        for (size_t i = 0; i < sizeof(kModelPrefixes) / sizeof(kModelPrefixes[0]); ++i) {
            size_t plen = strlen(kModelPrefixes[i]);
            if (bare_len > plen && strncmp(task->path, kModelPrefixes[i], plen) == 0) {
                const char *rest = task->path + plen;
                size_t rlen = bare_len - plen;
                if ((rlen == 6 && strncmp(rest, "status", 6) == 0)
                    || (rlen > 5 && strncmp(rest, "jobs/", 5) == 0)
                    || (rlen > 9 && strncmp(rest, "requests/", 9) == 0)) {
                    allowed = 1;
                }
                break;
            }
        }
    }
    if (!allowed) return -7;
    return 0;
}

static int muse_parse_parallel_result_path(const char *path, char *out_fam, size_t fam_cap, char *out_id, size_t id_cap, uint64_t *out_first_part) {
    // Expected: /api/<family>/jobs/<32-hex>/result?part=<N>...
    if (!path || strncmp(path, "/api/", 5) != 0) return -1;
    const char *f0 = path + 5;
    const char *f1 = strchr(f0, '/');
    if (!f1 || (size_t)(f1 - f0) >= fam_cap) return -2;
    memcpy(out_fam, f0, (size_t)(f1 - f0));
    out_fam[f1 - f0] = '\0';
    if (strncmp(f1, "/jobs/", 6) != 0) return -3;
    const char *i0 = f1 + 6;
    const char *i1 = strchr(i0, '/');
    if (!i1 || (size_t)(i1 - i0) >= id_cap) return -4;
    memcpy(out_id, i0, (size_t)(i1 - i0));
    out_id[i1 - i0] = '\0';
    const char *pq = strstr(i1, "part=");
    *out_first_part = pq ? strtoull(pq + 5, NULL, 10) : 0ULL;
    return 0;
}

static DWORD WINAPI muse_relay_cmd_worker(LPVOID param) {
    MuseRelayCmdTask *task = (MuseRelayCmdTask *)param;
    HuiyuMuseRelay *r = task->relay;

    char local_hdrs[1024];
    if (task->body && task->body_len > 0) {
        snprintf(local_hdrs, sizeof(local_hdrs),
            "X-Token: %s\r\nAuthorization: Bearer %s\r\nX-Forwarded-For: 127.0.0.1\r\nX-Forwarded-Proto: https\r\nX-Huiyu-Remote-Relay: muse\r\nAccept-Encoding: identity\r\nContent-Type: application/json\r\n",
            r->local_token, r->local_token);
    } else {
        snprintf(local_hdrs, sizeof(local_hdrs),
            "X-Token: %s\r\nAuthorization: Bearer %s\r\nX-Forwarded-For: 127.0.0.1\r\nX-Forwarded-Proto: https\r\nX-Huiyu-Remote-Relay: muse\r\nAccept-Encoding: identity\r\n",
            r->local_token, r->local_token);
    }

    int recv_ms = 60000;
    if (strstr(task->path, "/concat") || strstr(task->path, "/interrogate") || strstr(task->path, "/upscale")) {
        recv_ms = 120000;
    }

    uint16_t up_status = 503;
    uint8_t *up_body = NULL;
    size_t up_body_len = 0;
    char fwd_hdrs[2048];
    char res_sha[80];
    int up_rc = muse_http_exchange_conn(
        r->local_conn, L"127.0.0.1", r->local_port, 0,
        task->method, task->path, local_hdrs,
        task->body, task->body_len,
        5000, recv_ms, MUSE_RELAY_MAX_UPSTREAM_BYTES,
        NULL,
        &up_status, &up_body, &up_body_len,
        fwd_hdrs, sizeof(fwd_hdrs),
        res_sha, sizeof(res_sha)
    );

    char reply_path[160];
    snprintf(reply_path, sizeof(reply_path), "/_agent/reply/%s", task->ticket);

    if (up_rc == 0 && task->parallel && up_status == 200 && up_body && up_body_len > 0 && res_sha[0] != '\0') {
        char fam[32], jid[64];
        uint64_t first_part = 0;
        int upload_ok = 0;
        if (muse_parse_parallel_result_path(task->path, fam, sizeof(fam), jid, sizeof(jid), &first_part) == 0) {
            MuseSharedUploadBody *shared = (MuseSharedUploadBody *)calloc(1, sizeof(MuseSharedUploadBody));
            if (shared) {
                shared->refcount = 1;
                InterlockedIncrement(&r->refcount);
                shared->relay = r;
                shared->data = up_body;
                shared->len = up_body_len;
                up_body = NULL; // ownership transferred to refcounted shared body
                shared->win_bytes = (size_t)MUSE_RELAY_UPLOAD_WINDOW_PARTS * (size_t)MUSE_RELAY_PART_BYTES;
                shared->first_part = first_part;
                shared->total_chunks = (LONG)((shared->len + shared->win_bytes - 1) / shared->win_bytes);
                shared->next_chunk = 0;
                shared->failed = 0;
                snprintf(shared->fam, sizeof(shared->fam), "%s", fam);
                snprintf(shared->jid, sizeof(shared->jid), "%s", jid);
                snprintf(shared->res_sha, sizeof(shared->res_sha), "%s", res_sha);

                // Work-stealing pool of up to MUSE_RELAY_PARALLEL_LANES (4) concurrent HTTP/2 streams.
                // Zero per-chunk thread churn, zero batch barriers, parallel CNG SHA-256 across cores.
                DWORD n_workers = (DWORD)shared->total_chunks;
                if (n_workers > MUSE_RELAY_PARALLEL_LANES) n_workers = MUSE_RELAY_PARALLEL_LANES;
                HANDLE ths[MUSE_RELAY_PARALLEL_LANES];
                DWORD spawned = 0;
                for (DWORD wi = 0; wi < n_workers; ++wi) {
                    InterlockedIncrement(&shared->refcount);
                    HANDLE th = CreateThread(NULL, 0, muse_parallel_upload_worker_thread, shared, 0, NULL);
                    if (th) {
                        ths[spawned++] = th;
                    } else {
                        // Inline fallback when thread creation fails
                        muse_parallel_upload_worker_thread(shared);
                        break;
                    }
                }
                if (spawned > 0) {
                    DWORD wr = WaitForMultipleObjects(spawned, ths, TRUE, 120000);
                    for (DWORD wi = 0; wi < spawned; ++wi) CloseHandle(ths[wi]);
                    if (wr < WAIT_OBJECT_0 || wr >= WAIT_OBJECT_0 + spawned) {
                        InterlockedExchange(&shared->failed, 1);
                    }
                }
                upload_ok = (InterlockedCompareExchange(&shared->failed, 0, 0) == 0) ? 1 : 0;
                muse_shared_upload_body_release(shared);
            }
        }
        char r_hdrs[512];
        snprintf(r_hdrs, sizeof(r_hdrs),
            "Authorization: Bearer %s\r\nUser-Agent: Huiyu-Muse/1.0\r\nX-Upstream-Status: %u\r\n",
            r->agent_token, upload_ok ? 204u : 503u);
        muse_http_exchange_conn(
            r->relay_conn, r->relay_host, r->relay_port, r->relay_https,
            "POST", reply_path, r_hdrs, NULL, 0,
            10000, 20000, 4096,
            NULL, NULL, NULL, NULL, NULL, 0, NULL, 0
        );
    } else {
        static const char *kFallbackErr = "{\"ok\":false,\"code\":\"MUSE_LOCAL_UNAVAILABLE\",\"message\":\"Local Blood gateway unavailable\"}";
        const uint8_t *send_body = (up_rc == 0 && up_body) ? up_body : (const uint8_t *)kFallbackErr;
        size_t send_len = (up_rc == 0 && up_body) ? up_body_len : strlen(kFallbackErr);
        uint16_t send_st = (up_rc == 0) ? up_status : 503u;
        char r_hdrs[3072];
        snprintf(r_hdrs, sizeof(r_hdrs),
            "Authorization: Bearer %s\r\nUser-Agent: Huiyu-Muse/1.0\r\nX-Upstream-Status: %u\r\n%s",
            r->agent_token, (unsigned)send_st, (up_rc == 0) ? fwd_hdrs : "Content-Type: application/json\r\n");
        muse_http_exchange_conn(
            r->relay_conn, r->relay_host, r->relay_port, r->relay_https,
            "POST", reply_path, r_hdrs,
            (strcmp(task->method, "HEAD") == 0) ? NULL : send_body,
            (strcmp(task->method, "HEAD") == 0) ? 0 : send_len,
            10000, 30000, 4096,
            NULL, NULL, NULL, NULL, NULL, 0, NULL, 0
        );
    }

    free(up_body);
    free(task->path);
    free(task->body);
    free(task);
    muse_inflight_dec(r);
    muse_relay_release(r);
    return 0;
}

static DWORD WINAPI muse_relay_poll_thread(LPVOID param) {
    HuiyuMuseRelay *r = (HuiyuMuseRelay *)param;
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);

    char poll_hdrs[1024];
    snprintf(poll_hdrs, sizeof(poll_hdrs),
        "Authorization: Bearer %s\r\n"
        "User-Agent: Huiyu-Muse/1.0\r\n"
        "X-Muse-Part-Count: 16\r\n"
        "X-Muse-Max-Parts: 256\r\n"
        "X-Muse-Parallel: 1\r\n"
        "X-Muse-Voice: 1\r\n"
        "X-Muse-Options: 1\r\n"
        "X-Muse-Capabilities: interrogate,upscale,video,gallery,health,keyframe,manga,cast,preview\r\n",
        r->agent_token);

    int backoff_ms = 500;
    muse_sleep_interruptible(r, 200);
    while (InterlockedCompareExchange(&r->stop_flag, 0, 0) == 0) {
        uint16_t status = 0;
        uint8_t *cmd_body = NULL;
        size_t cmd_len = 0;
        int rc = muse_http_exchange_conn(
            r->poll_conn, r->relay_host, r->relay_port, r->relay_https,
            "POST", "/_agent/next", poll_hdrs,
            NULL, 0,
            10000, 22000, MUSE_RELAY_MAX_CMD_BYTES,
            r,
            &status, &cmd_body, &cmd_len,
            NULL, 0, NULL, 0
        );
        if (InterlockedCompareExchange(&r->stop_flag, 0, 0) != 0) {
            free(cmd_body);
            break;
        }
        if (rc != 0) {
            free(cmd_body);
            // Recreate persistent poll connection on transport error so stale HTTP/2 sockets recover fast
            if (r->poll_sess && InterlockedCompareExchange(&r->stop_flag, 0, 0) == 0) {
                if (r->poll_conn) {
                    WinHttpCloseHandle(r->poll_conn);
                    r->poll_conn = NULL;
                }
                r->poll_conn = WinHttpConnect(r->poll_sess, r->relay_host, r->relay_port, 0);
            }
            muse_sleep_interruptible(r, backoff_ms);
            if (backoff_ms < 8000) backoff_ms *= 2;
            continue;
        }
        backoff_ms = 500;
        if (status == 204 || !cmd_body || cmd_len == 0) {
            free(cmd_body);
            continue;
        }
        if (status != 200) {
            free(cmd_body);
            muse_sleep_interruptible(r, 3000);
            continue;
        }

        MuseRelayCmdTask *task = (MuseRelayCmdTask *)calloc(1, sizeof(MuseRelayCmdTask));
        if (task) {
            task->relay = r;
            if (muse_parse_command_json(cmd_body, cmd_len, task) == 0) {
                AcquireSRWLockExclusive(&r->lock);
                while (InterlockedCompareExchange(&r->inflight_cmds, 0, 0) >= MUSE_RELAY_MAX_INFLIGHT
                    && InterlockedCompareExchange(&r->stop_flag, 0, 0) == 0) {
                    SleepConditionVariableSRW(&r->inflight_cv, &r->lock, INFINITE, 0);
                }
                ReleaseSRWLockExclusive(&r->lock);
                if (InterlockedCompareExchange(&r->stop_flag, 0, 0) == 0) {
                    InterlockedIncrement(&r->refcount);
                    InterlockedIncrement(&r->inflight_cmds);
                    HANDLE th = CreateThread(NULL, 0, muse_relay_cmd_worker, task, 0, NULL);
                    if (th) {
                        CloseHandle(th);
                        task = NULL;
                    } else {
                        muse_inflight_dec(r);
                        muse_relay_release(r);
                    }
                }
            }
            if (task) {
                free(task->path);
                free(task->body);
                free(task);
            }
        }
        free(cmd_body);
    }
    muse_relay_release(r);
    return 0;
}

int32_t huiyu_net_muse_relay_start(
    const uint8_t *url_ptr, int32_t url_len,
    const uint8_t *agent_ptr, int32_t agent_len,
    uint16_t local_port,
    const uint8_t *local_tok_ptr, int32_t local_tok_len,
    uint64_t *out_handle
) {
    if (!url_ptr || url_len <= 0 || !agent_ptr || agent_len <= 0 || !local_tok_ptr || local_tok_len <= 0 || !out_handle) {
        return -1;
    }
    *out_handle = 0;
    char *url_s = (char *)malloc((size_t)url_len + 1);
    if (!url_s) return -2;
    memcpy(url_s, url_ptr, (size_t)url_len);
    url_s[url_len] = '\0';

    HuiyuMuseRelay *r = (HuiyuMuseRelay *)calloc(1, sizeof(HuiyuMuseRelay));
    if (!r) { free(url_s); return -2; }
    InitializeSRWLock(&r->lock);
    InitializeConditionVariable(&r->inflight_cv);
    r->stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    r->refcount = 1;
    if (!r->stop_event) { free(url_s); free(r); return -2; }

    int prc = muse_parse_origin_url(url_s, &r->relay_host, &r->relay_port, &r->relay_https);
    free(url_s);
    if (prc != 0) { CloseHandle(r->stop_event); free(r); return -3; }

    r->agent_token = (char *)malloc((size_t)agent_len + 1);
    r->local_token = (char *)malloc((size_t)local_tok_len + 1);
    if (!r->agent_token || !r->local_token) {
        CloseHandle(r->stop_event);
        free(r->relay_host); free(r->agent_token); free(r->local_token); free(r);
        return -2;
    }
    memcpy(r->agent_token, agent_ptr, (size_t)agent_len);
    r->agent_token[agent_len] = '\0';
    memcpy(r->local_token, local_tok_ptr, (size_t)local_tok_len);
    r->local_token[local_tok_len] = '\0';
    r->local_port = local_port;

    // Persistent pooled HTTP/2 + Keep-Alive sessions for zero-handshake parallel uploads, long-polls, and local replies
    r->relay_sess = open_winhttp_session(10000, 30000);
    if (r->relay_sess) {
        DWORD http2_flag = WINHTTP_PROTOCOL_FLAG_HTTP2;
        WinHttpSetOption(r->relay_sess, WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL, &http2_flag, sizeof(http2_flag));
        DWORD max_conns = 16;
        WinHttpSetOption(r->relay_sess, WINHTTP_OPTION_MAX_CONNS_PER_SERVER, &max_conns, sizeof(max_conns));
        r->relay_conn = WinHttpConnect(r->relay_sess, r->relay_host, r->relay_port, 0);
    }
    r->poll_sess = open_winhttp_session(10000, 25000);
    if (r->poll_sess) {
        DWORD http2_flag = WINHTTP_PROTOCOL_FLAG_HTTP2;
        WinHttpSetOption(r->poll_sess, WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL, &http2_flag, sizeof(http2_flag));
        r->poll_conn = WinHttpConnect(r->poll_sess, r->relay_host, r->relay_port, 0);
    }
    r->local_sess = open_winhttp_session(5000, 60000);
    if (r->local_sess) {
        DWORD max_local = 16;
        WinHttpSetOption(r->local_sess, WINHTTP_OPTION_MAX_CONNS_PER_SERVER, &max_local, sizeof(max_local));
        r->local_conn = WinHttpConnect(r->local_sess, L"127.0.0.1", r->local_port, 0);
    }

    InterlockedIncrement(&r->refcount);
    r->poll_thread = CreateThread(NULL, 0, muse_relay_poll_thread, r, 0, NULL);
    if (!r->poll_thread) {
        InterlockedDecrement(&r->refcount);
        muse_relay_release(r);
        return -4;
    }
    *out_handle = (uint64_t)(uintptr_t)r;
    return 0;
}

static DWORD WINAPI muse_notify_finished_thread(LPVOID param) {
    HuiyuMuseRelay *r = (HuiyuMuseRelay *)param;
    char hdrs[512];
    snprintf(hdrs, sizeof(hdrs), "Authorization: Bearer %s\r\nUser-Agent: Huiyu-Muse/1.0\r\n", r->agent_token);
    muse_http_exchange_conn(
        r->relay_conn, r->relay_host, r->relay_port, r->relay_https,
        "POST", "/_agent/finished", hdrs, NULL, 0,
        5000, 5000, 512,
        NULL, NULL, NULL, NULL, NULL, 0, NULL, 0
    );
    muse_inflight_dec(r);
    muse_relay_release(r);
    return 0;
}

void huiyu_net_muse_relay_notify_finished(uint64_t handle) {
    if (!handle) return;
    HuiyuMuseRelay *r = (HuiyuMuseRelay *)(uintptr_t)handle;
    if (InterlockedCompareExchange(&r->stop_flag, 0, 0) != 0) return;
    InterlockedIncrement(&r->refcount);
    InterlockedIncrement(&r->inflight_cmds);
    HANDLE th = CreateThread(NULL, 0, muse_notify_finished_thread, r, 0, NULL);
    if (th) {
        CloseHandle(th);
    } else {
        muse_inflight_dec(r);
        muse_relay_release(r);
    }
}

void huiyu_net_muse_relay_stop(uint64_t handle) {
    if (!handle) return;
    HuiyuMuseRelay *r = (HuiyuMuseRelay *)(uintptr_t)handle;
    AcquireSRWLockExclusive(&r->lock);
    InterlockedExchange(&r->stop_flag, 1);
    HINTERNET hreq = r->active_poll_req;
    HINTERNET hsess = r->active_poll_sess;
    r->active_poll_req = NULL;
    r->active_poll_sess = NULL;
    ReleaseSRWLockExclusive(&r->lock);
    if (r->stop_event) SetEvent(r->stop_event);
    WakeAllConditionVariable(&r->inflight_cv);
    if (hreq) WinHttpCloseHandle(hreq);
    if (hsess) WinHttpCloseHandle(hsess);
    if (r->poll_thread) {
        WaitForSingleObject(r->poll_thread, 4000);
        CloseHandle(r->poll_thread);
        r->poll_thread = NULL;
    }
    ULONGLONG deadline = GetTickCount64() + 2000ULL;
    AcquireSRWLockExclusive(&r->lock);
    while (InterlockedCompareExchange(&r->inflight_cmds, 0, 0) > 0) {
        ULONGLONG now_ms = GetTickCount64();
        if (now_ms >= deadline) break;
        SleepConditionVariableSRW(&r->inflight_cv, &r->lock, (DWORD)(deadline - now_ms), 0);
    }
    ReleaseSRWLockExclusive(&r->lock);
    // Release caller's reference; final exiting worker frees WinHTTP handles, tokens, and struct safely.
    muse_relay_release(r);
}

int32_t huiyu_net_current_exe_path(uint8_t *out_utf8, int32_t out_cap) {
    if (!out_utf8 || out_cap <= 1) return -1;
    wchar_t wbuf[1024];
    DWORD wn = GetModuleFileNameW(NULL, wbuf, (DWORD)(sizeof(wbuf) / sizeof(wbuf[0])));
    if (wn == 0 || wn >= (DWORD)(sizeof(wbuf) / sizeof(wbuf[0]))) return -2;
    int n = WideCharToMultiByte(CP_UTF8, 0, wbuf, (int)wn, (char *)out_utf8, out_cap, NULL, NULL);
    if (n <= 0 || n >= out_cap) return -3;
    out_utf8[n] = '\0';
    return (int32_t)n;
}

// ---------------------------------------------------------------------------
// 11. Parallel HTTP/2 Verified Binary Downloader (for huiyu-cli / huiyu-mcp)
// ---------------------------------------------------------------------------

#define PARALLEL_DL_LANES 4u
#define PARALLEL_DL_MIN_BYTES (1024u * 1024u)
#define PARALLEL_DL_MAX_BYTES (32u * 1024u * 1024u)

typedef struct ParallelRangeTask {
    HINTERNET h_conn;
    const wchar_t *wpath;
    const wchar_t *wbase_hdrs;
    const char *if_range_etag;
    DWORD req_flags;
    int32_t connect_ms;
    int32_t recv_ms;
    uint8_t *dst;
    uint64_t offset;
    uint64_t len;
    uint64_t total_size;
    volatile LONG *abort_flag;
    volatile LONG *fallback_200;
    uint16_t status;
    int ok;
} ParallelRangeTask;

static DWORD WINAPI parallel_range_lane_thread(LPVOID param) {
    ParallelRangeTask *t = (ParallelRangeTask *)param;
    t->ok = 0;
    t->status = 0;
    if (InterlockedCompareExchange(t->abort_flag, 0, 0) != 0) return 0;

    HINTERNET h_req = WinHttpOpenRequest(
        t->h_conn, L"GET", t->wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, t->req_flags
    );
    if (!h_req) {
        InterlockedExchange(t->abort_flag, 1);
        return 0;
    }
    WinHttpSetTimeouts(h_req, 0, t->connect_ms > 0 ? t->connect_ms : 10000, 15000, t->recv_ms > 0 ? t->recv_ms : 60000);
    DWORD redir_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir_policy, sizeof(redir_policy));

    if (t->wbase_hdrs && t->wbase_hdrs[0] != L'\0') {
        WinHttpAddRequestHeaders(h_req, t->wbase_hdrs, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
    }
    char range_hdr[256];
    if (t->if_range_etag && t->if_range_etag[0] != '\0') {
        snprintf(range_hdr, sizeof(range_hdr), "Range: bytes=%llu-%llu\r\nIf-Range: \"%s\"\r\n",
            (unsigned long long)t->offset, (unsigned long long)(t->offset + t->len - 1ULL), t->if_range_etag);
    } else {
        snprintf(range_hdr, sizeof(range_hdr), "Range: bytes=%llu-%llu\r\n",
            (unsigned long long)t->offset, (unsigned long long)(t->offset + t->len - 1ULL));
    }
    wchar_t *wrange = utf8_to_wide_alloc(range_hdr, strlen(range_hdr));
    if (wrange) {
        WinHttpAddRequestHeaders(h_req, wrange, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
        free(wrange);
    }

    BOOL sent = WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
    if (sent) sent = WinHttpReceiveResponse(h_req, NULL);
    if (!sent) {
        WinHttpCloseHandle(h_req);
        InterlockedExchange(t->abort_flag, 1);
        return 0;
    }

    DWORD st = 0, st_sz = sizeof(st);
    WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &st, &st_sz, WINHTTP_NO_HEADER_INDEX);
    t->status = (uint16_t)st;
    if (st == 200) {
        // Server does not support 206 Partial Content; signal clean single-stream fallback
        InterlockedExchange(t->fallback_200, 1);
        InterlockedExchange(t->abort_flag, 1);
        WinHttpCloseHandle(h_req);
        return 0;
    }
    if (st != 206) {
        WinHttpCloseHandle(h_req);
        InterlockedExchange(t->abort_flag, 1);
        return 0;
    }

    uint64_t got_total = 0;
    while (got_total < t->len) {
        if (InterlockedCompareExchange(t->abort_flag, 0, 0) != 0) break;
        DWORD want = (DWORD)((t->len - got_total) > 262144ULL ? 262144ULL : (t->len - got_total));
        DWORD got = 0;
        if (!WinHttpReadData(h_req, t->dst + got_total, want, &got)) {
            InterlockedExchange(t->abort_flag, 1);
            break;
        }
        if (got == 0) break;
        got_total += (uint64_t)got;
    }
    WinHttpCloseHandle(h_req);
    if (got_total == t->len && InterlockedCompareExchange(t->abort_flag, 0, 0) == 0) {
        t->ok = 1;
    } else {
        InterlockedExchange(t->abort_flag, 1);
    }
    return 0;
}

static int write_file_atomic_utf8(const char *out_path_utf8, const uint8_t *data, size_t len) {
    wchar_t *wdst = utf8_to_wide_alloc(out_path_utf8, strlen(out_path_utf8));
    if (!wdst) return -1;
    // Create parent directory if missing (best-effort single level)
    wchar_t *last_sep = wcsrchr(wdst, L'\\');
    wchar_t *last_slash = wcsrchr(wdst, L'/');
    if (last_slash && (!last_sep || last_slash > last_sep)) last_sep = last_slash;
    if (last_sep && last_sep > wdst) {
        wchar_t saved = *last_sep;
        *last_sep = L'\0';
        CreateDirectoryW(wdst, NULL);
        *last_sep = saved;
    }

    size_t tmp_cap = wcslen(wdst) + 64;
    wchar_t *wtmp = (wchar_t *)malloc(tmp_cap * sizeof(wchar_t));
    if (!wtmp) { free(wdst); return -2; }
    swprintf(wtmp, tmp_cap, L"%ls.%lu.%llu.tmp", wdst, (unsigned long)GetCurrentProcessId(), (unsigned long long)GetTickCount64());

    HANDLE hf = CreateFileW(wtmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf == INVALID_HANDLE_VALUE) {
        free(wtmp); free(wdst);
        return -3;
    }
    size_t written_total = 0;
    int w_ok = 1;
    while (written_total < len) {
        DWORD chunk = (DWORD)((len - written_total) > (4u * 1024u * 1024u) ? (4u * 1024u * 1024u) : (len - written_total));
        DWORD wrote = 0;
        if (!WriteFile(hf, data + written_total, chunk, &wrote, NULL) || wrote == 0) {
            w_ok = 0;
            break;
        }
        written_total += (size_t)wrote;
    }
    CloseHandle(hf);
    if (!w_ok) {
        DeleteFileW(wtmp);
        free(wtmp); free(wdst);
        return -4;
    }
    if (!MoveFileExW(wtmp, wdst, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(wtmp);
        free(wtmp); free(wdst);
        return -5;
    }
    free(wtmp);
    free(wdst);
    return 0;
}

// High-speed WinHTTP HTTP/2 verified binary downloader with automatic 4-way parallel Range
// acceleration (>= 1 MiB) and hardware CNG SHA-256 + PNG magic verification + atomic file write.
// `flags`: bit 0 = is_https, bit 1 = require_png, bit 2 = single_conn.
// `out_meta2`: [0] = http_status, [1] = downloaded_bytes.
int32_t huiyu_net_http_download_verified(
    const uint8_t *host_ptr, int32_t host_len,
    uint16_t port,
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *hdrs_ptr, int32_t hdrs_len,
    const uint8_t *out_path_ptr, int32_t out_path_len,
    const uint8_t *exp_sha_ptr, int32_t exp_sha_len,
    uint64_t expected_bytes,
    int32_t timeout_ms,
    uint32_t flags,
    uint64_t *out_meta2,
    uint8_t *out_sha64
) {
    if (!host_ptr || host_len <= 0 || !path_ptr || path_len <= 0 || !out_path_ptr || out_path_len <= 0 || !out_meta2 || !out_sha64) {
        return -1;
    }
    out_meta2[0] = 0;
    out_meta2[1] = 0;
    memset(out_sha64, 0, 64);

    if (expected_bytes > PARALLEL_DL_MAX_BYTES) return -2;

    int is_https = (flags & 1u) != 0;
    int require_png = (flags & 2u) != 0;
    int single_conn = (flags & 4u) != 0;

    wchar_t *whost = utf8_to_wide_alloc((const char *)host_ptr, (size_t)host_len);
    wchar_t *wpath = utf8_to_wide_alloc((const char *)path_ptr, (size_t)path_len);
    wchar_t *whdrs = (hdrs_ptr && hdrs_len > 0) ? utf8_to_wide_alloc((const char *)hdrs_ptr, (size_t)hdrs_len) : NULL;
    char *out_path = (char *)malloc((size_t)out_path_len + 1);
    if (!whost || !wpath || !out_path) {
        free(whost); free(wpath); free(whdrs); free(out_path);
        return -3;
    }
    memcpy(out_path, out_path_ptr, (size_t)out_path_len);
    out_path[out_path_len] = '\0';

    char exp_sha[65];
    exp_sha[0] = '\0';
    if (exp_sha_ptr && exp_sha_len == 64) {
        memcpy(exp_sha, exp_sha_ptr, 64);
        exp_sha[64] = '\0';
    }

    int eff_timeout = timeout_ms > 0 ? timeout_ms : 60000;
    HINTERNET h_sess = open_winhttp_session(10000, eff_timeout);
    if (!h_sess) {
        free(whost); free(wpath); free(whdrs); free(out_path);
        return -4;
    }
    DWORD http2_flag = WINHTTP_PROTOCOL_FLAG_HTTP2;
    WinHttpSetOption(h_sess, WINHTTP_OPTION_ENABLE_HTTP_PROTOCOL, &http2_flag, sizeof(http2_flag));
    DWORD max_conns = 8;
    WinHttpSetOption(h_sess, WINHTTP_OPTION_MAX_CONNS_PER_SERVER, &max_conns, sizeof(max_conns));
    HINTERNET h_conn = WinHttpConnect(h_sess, whost, port, 0);
    if (!h_conn) {
        WinHttpCloseHandle(h_sess);
        free(whost); free(wpath); free(whdrs); free(out_path);
        return -5;
    }

    DWORD req_flags = is_https ? WINHTTP_FLAG_SECURE : 0;
    uint8_t *buf = NULL;
    size_t got_len = 0;
    uint16_t final_status = 0;
    int downloaded = 0;

    // Fast path: 4-way parallel HTTP/2 Range download when expected_bytes >= 1 MiB
    if (!single_conn && expected_bytes >= PARALLEL_DL_MIN_BYTES) {
        buf = (uint8_t *)malloc((size_t)expected_bytes);
        if (buf) {
            ParallelRangeTask tasks[PARALLEL_DL_LANES];
            HANDLE ths[PARALLEL_DL_LANES];
            volatile LONG abort_flag = 0;
            volatile LONG fallback_200 = 0;
            uint64_t step = (expected_bytes + PARALLEL_DL_LANES - 1ULL) / PARALLEL_DL_LANES;
            DWORD n_lanes = 0;
            for (DWORD i = 0; i < PARALLEL_DL_LANES; ++i) {
                uint64_t off = (uint64_t)i * step;
                if (off >= expected_bytes) break;
                uint64_t len = expected_bytes - off;
                if (len > step) len = step;
                memset(&tasks[n_lanes], 0, sizeof(tasks[n_lanes]));
                tasks[n_lanes].h_conn = h_conn;
                tasks[n_lanes].wpath = wpath;
                tasks[n_lanes].wbase_hdrs = whdrs;
                tasks[n_lanes].if_range_etag = exp_sha[0] ? exp_sha : NULL;
                tasks[n_lanes].req_flags = req_flags;
                tasks[n_lanes].connect_ms = 10000;
                tasks[n_lanes].recv_ms = eff_timeout;
                tasks[n_lanes].dst = buf + off;
                tasks[n_lanes].offset = off;
                tasks[n_lanes].len = len;
                tasks[n_lanes].total_size = expected_bytes;
                tasks[n_lanes].abort_flag = &abort_flag;
                tasks[n_lanes].fallback_200 = &fallback_200;
                ths[n_lanes] = CreateThread(NULL, 0, parallel_range_lane_thread, &tasks[n_lanes], 0, NULL);
                if (!ths[n_lanes]) {
                    parallel_range_lane_thread(&tasks[n_lanes]);
                }
                n_lanes++;
            }
            int all_ok = (n_lanes > 0) ? 1 : 0;
            for (DWORD i = 0; i < n_lanes; ++i) {
                if (ths[i]) {
                    WaitForSingleObject(ths[i], (DWORD)(eff_timeout + 5000));
                    CloseHandle(ths[i]);
                }
                if (!tasks[i].ok) all_ok = 0;
                if (tasks[i].status != 0 && final_status == 0) final_status = tasks[i].status;
            }
            if (all_ok) {
                downloaded = 1;
                got_len = (size_t)expected_bytes;
                final_status = 200;
            } else {
                free(buf);
                buf = NULL;
                if (!fallback_200 && final_status >= 400 && final_status < 500) {
                    // Hard client error (401/403/404/410) — don't retry single-stream
                    out_meta2[0] = final_status;
                    WinHttpCloseHandle(h_conn);
                    WinHttpCloseHandle(h_sess);
                    free(whost); free(wpath); free(whdrs); free(out_path);
                    return -10;
                }
            }
        }
    }

    // Single-stream wire-speed HTTP/2 fallback (or small < 1 MiB files): 256 KiB reads, zero Sleep()
    if (!downloaded) {
        HINTERNET h_req = WinHttpOpenRequest(h_conn, L"GET", wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, req_flags);
        if (h_req) {
            WinHttpSetTimeouts(h_req, 0, 10000, 15000, eff_timeout);
            DWORD redir_policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir_policy, sizeof(redir_policy));
            if (whdrs && whdrs[0] != L'\0') {
                WinHttpAddRequestHeaders(h_req, whdrs, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
            }
            BOOL ok = WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0);
            if (ok) ok = WinHttpReceiveResponse(h_req, NULL);
            if (ok) {
                DWORD st = 0, st_sz = sizeof(st);
                WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &st, &st_sz, WINHTTP_NO_HEADER_INDEX);
                final_status = (uint16_t)st;
                if (st == 200) {
                    size_t cap = expected_bytes > 0 ? (size_t)expected_bytes : (256u * 1024u);
                    buf = (uint8_t *)malloc(cap);
                    if (buf) {
                        int read_ok = 1;
                        for (;;) {
                            if (got_len + 262144u > cap) {
                                size_t ncap = cap * 2;
                                if (ncap < got_len + 262144u) ncap = got_len + 262144u;
                                if (ncap > PARALLEL_DL_MAX_BYTES) ncap = PARALLEL_DL_MAX_BYTES;
                                if (ncap <= got_len) { read_ok = 0; break; }
                                uint8_t *nbuf = (uint8_t *)realloc(buf, ncap);
                                if (!nbuf) { read_ok = 0; break; }
                                buf = nbuf;
                                cap = ncap;
                            }
                            DWORD want = (DWORD)((cap - got_len) > 262144u ? 262144u : (cap - got_len));
                            DWORD got = 0;
                            if (!WinHttpReadData(h_req, buf + got_len, want, &got)) { read_ok = 0; break; }
                            if (got == 0) break;
                            got_len += (size_t)got;
                        }
                        if (read_ok && got_len > 0) {
                            downloaded = 1;
                        } else {
                            free(buf);
                            buf = NULL;
                        }
                    }
                }
            }
            WinHttpCloseHandle(h_req);
        }
    }

    WinHttpCloseHandle(h_conn);
    WinHttpCloseHandle(h_sess);
    free(whost); free(wpath); free(whdrs);

    out_meta2[0] = final_status;
    if (!downloaded || !buf || got_len == 0) {
        free(buf);
        free(out_path);
        return -11;
    }
    if (expected_bytes > 0 && got_len != (size_t)expected_bytes) {
        free(buf);
        free(out_path);
        return -12;
    }
    if (require_png) {
        static const uint8_t kPngSig[8] = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        if (got_len < 8 || memcmp(buf, kPngSig, 8) != 0) {
            free(buf);
            free(out_path);
            return -13;
        }
    }

    uint8_t sha_hex[65];
    memset(sha_hex, 0, sizeof(sha_hex));
    if (huiyu_net_sha256_bytes(buf, (uint64_t)got_len, sha_hex) != 0) {
        free(buf);
        free(out_path);
        return -14;
    }
    if (exp_sha[0] != '\0' && memcmp(sha_hex, exp_sha, 64) != 0) {
        free(buf);
        free(out_path);
        return -15;
    }
    memcpy(out_sha64, sha_hex, 64);
    out_meta2[1] = (uint64_t)got_len;

    int wrc = write_file_atomic_utf8(out_path, buf, got_len);
    free(buf);
    free(out_path);
    if (wrc != 0) return -16;
    return 0;
}
