// huiyu-desktop-shell: Ultra-thin Win32 + WebView2 COM C ABI shim for Blood.
// - Zero Rust, zero Tauri, zero C++ ATL/WIL, zero static WebView2 .lib dependency.
// - Dynamically loads `WebView2Loader.dll` via LoadLibraryW + GetProcAddress.
// - Per-Monitor-V2 HiDPI, optional single-instance mutex, Kill-On-Close Job Object
//   for child Blood HTTP gateway, bidirectional JSON WebMessage queue polled by Blood.
// - COM vtable layouts verified 1:1 against `webview2-com-sys 0.39.1`.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <psapi.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

// ---------------------------------------------------------------------------
// 1. Minimal Verified WebView2 COM VTable Declarations (x64 Windows ABI)
// ---------------------------------------------------------------------------

typedef struct IUnknownVtblMin {
    HRESULT (__stdcall *QueryInterface)(void *This, const GUID *riid, void **ppv);
    ULONG (__stdcall *AddRef)(void *This);
    ULONG (__stdcall *Release)(void *This);
} IUnknownVtblMin;

// ICoreWebView2Environment: slot 3 = CreateCoreWebView2Controller, slot 5 = BrowserVersionString
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *CreateCoreWebView2Controller)(void *This, HWND parent, void *handler);
    void *CreateWebResourceResponse;
    HRESULT (__stdcall *BrowserVersionString)(void *This, LPWSTR *out_ver);
} Wv2EnvVtbl;
typedef struct { const Wv2EnvVtbl *lpVtbl; } Wv2Env;

// ICoreWebView2Controller: slot 4 = SetIsVisible, slot 6 = SetBounds, slot 24 = Close, slot 25 = CoreWebView2
typedef struct {
    IUnknownVtblMin base;
    void *IsVisible;
    HRESULT (__stdcall *SetIsVisible)(void *This, BOOL visible);
    void *Bounds;
    HRESULT (__stdcall *SetBounds)(void *This, RECT bounds);
    void *ZoomFactor;
    void *SetZoomFactor;
    void *add_ZoomFactorChanged;
    void *remove_ZoomFactorChanged;
    void *SetBoundsAndZoomFactor;
    void *MoveFocus;
    void *add_MoveFocusRequested;
    void *remove_MoveFocusRequested;
    void *add_GotFocus;
    void *remove_GotFocus;
    void *add_LostFocus;
    void *remove_LostFocus;
    void *add_AcceleratorKeyPressed;
    void *remove_AcceleratorKeyPressed;
    void *ParentWindow;
    void *SetParentWindow;
    void *NotifyParentWindowPositionChanged;
    HRESULT (__stdcall *Close)(void *This);
    HRESULT (__stdcall *CoreWebView2)(void *This, void **out_wv);
} Wv2ControllerVtbl;
typedef struct { const Wv2ControllerVtbl *lpVtbl; } Wv2Controller;

// ICoreWebView2: slot 3=Settings, 5=Navigate, 15=add_NavigationCompleted,
// 27=AddScriptToExecuteOnDocumentCreated, 29=ExecuteScript, 32=PostWebMessageAsJson, 34=add_WebMessageReceived
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Settings)(void *This, void **out_settings); // 3
    void *Source; // 4
    HRESULT (__stdcall *Navigate)(void *This, LPCWSTR uri); // 5
    void *NavigateToString; // 6
    void *add_NavigationStarting; // 7
    void *remove_NavigationStarting; // 8
    void *add_ContentLoading; // 9
    void *remove_ContentLoading; // 10
    void *add_SourceChanged; // 11
    void *remove_SourceChanged; // 12
    void *add_HistoryChanged; // 13
    void *remove_HistoryChanged; // 14
    HRESULT (__stdcall *add_NavigationCompleted)(void *This, void *handler, int64_t *token); // 15
    void *remove_NavigationCompleted; // 16
    void *add_FrameNavigationStarting; // 17
    void *remove_FrameNavigationStarting; // 18
    void *add_FrameNavigationCompleted; // 19
    void *remove_FrameNavigationCompleted; // 20
    void *add_ScriptDialogOpening; // 21
    void *remove_ScriptDialogOpening; // 22
    void *add_PermissionRequested; // 23
    void *remove_PermissionRequested; // 24
    void *add_ProcessFailed; // 25
    void *remove_ProcessFailed; // 26
    HRESULT (__stdcall *AddScriptToExecuteOnDocumentCreated)(void *This, LPCWSTR js, void *handler); // 27
    void *RemoveScriptToExecuteOnDocumentCreated; // 28
    HRESULT (__stdcall *ExecuteScript)(void *This, LPCWSTR js, void *handler); // 29
    void *CapturePreview; // 30
    void *Reload; // 31
    HRESULT (__stdcall *PostWebMessageAsJson)(void *This, LPCWSTR json); // 32
    void *PostWebMessageAsString; // 33
    HRESULT (__stdcall *add_WebMessageReceived)(void *This, void *handler, int64_t *token); // 34
} Wv2CoreVtbl;
typedef struct { const Wv2CoreVtbl *lpVtbl; } Wv2Core;

typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Source)(void *This, LPWSTR *out_source); // 3
    HRESULT (__stdcall *WebMessageAsJson)(void *This, LPWSTR *out_json); // 4
    HRESULT (__stdcall *TryGetWebMessageAsString)(void *This, LPWSTR *out_str); // 5
} Wv2WebMsgArgsVtbl;
typedef struct { const Wv2WebMsgArgsVtbl *lpVtbl; } Wv2WebMsgArgs;

typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *IsSuccess)(void *This, BOOL *out_ok); // 3
    HRESULT (__stdcall *WebErrorStatus)(void *This, int32_t *out_err); // 4
} Wv2NavArgsVtbl;
typedef struct { const Wv2NavArgsVtbl *lpVtbl; } Wv2NavArgs;

typedef HRESULT (__stdcall *FnCreateWv2EnvWithOptions)(
    LPCWSTR browser_dir,
    LPCWSTR user_data_dir,
    void *env_opts,
    void *completed_handler
);

// ---------------------------------------------------------------------------
// 2. Shell Window State & Thread-Safe Inbound Event Queue
// ---------------------------------------------------------------------------

#define SHELL_QUEUE_CAP 64

typedef struct {
    int32_t kind; // 1=nav_ok, 2=nav_err, 3=web_message, 4=closed, 5=init_err
    char *source;
    char *payload;
} ShellEvent;

typedef struct ShellWindow ShellWindow;

typedef struct {
    const void *lpVtbl;
    volatile LONG ref_count;
    ShellWindow *owner;
} ComHandler;

struct ShellWindow {
    HWND hwnd;
    HMODULE h_loader;
    HANDLE single_instance_mutex;
    Wv2Env *env;
    Wv2Controller *controller;
    Wv2Core *webview;
    wchar_t *initial_url;
    wchar_t *init_script;
    char browser_version[64];
    char last_error[512];
    double qpc_freq;
    int64_t t_start;
    double t_window_ms;
    double t_env_ms;
    double t_controller_ms;
    double t_nav_ms;
    int closed;
    int nav_done;
    int init_failed;
    UINT dpi;
    // Ring queue of events consumed by Blood on the UI thread (no re-entrant Blood FFI callbacks)
    ShellEvent queue[SHELL_QUEUE_CAP];
    int q_head;
    int q_tail;
};

static double elapsed_ms(ShellWindow *w) {
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    return ((double)(now.QuadPart - w->t_start) * 1000.0) / w->qpc_freq;
}

static wchar_t *utf8_to_wide(const char *s, size_t len) {
    if (!s || len == 0) return (wchar_t *)calloc(1, sizeof(wchar_t));
    int need = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
    if (need <= 0) return NULL;
    wchar_t *out = (wchar_t *)calloc((size_t)need + 1, sizeof(wchar_t));
    if (!out) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, (int)len, out, need);
    return out;
}

static char *wide_to_utf8(LPCWSTR ws) {
    if (!ws) {
        char *empty = (char *)calloc(1, 1);
        return empty;
    }
    int need = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
    if (need <= 0) return (char *)calloc(1, 1);
    char *out = (char *)calloc((size_t)need, 1);
    if (!out) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, ws, -1, out, need, NULL, NULL);
    return out;
}

static void shell_set_err(ShellWindow *w, const char *msg) {
    if (!w || !msg) return;
    size_t n = strlen(msg);
    if (n >= sizeof(w->last_error)) n = sizeof(w->last_error) - 1;
    memcpy(w->last_error, msg, n);
    w->last_error[n] = '\0';
}

static void queue_push(ShellWindow *w, int32_t kind, char *source_owned, char *payload_owned) {
    int next_tail = (w->q_tail + 1) % SHELL_QUEUE_CAP;
    if (next_tail == w->q_head) {
        free(source_owned);
        free(payload_owned);
        return;
    }
    w->queue[w->q_tail].kind = kind;
    w->queue[w->q_tail].source = source_owned;
    w->queue[w->q_tail].payload = payload_owned;
    w->q_tail = next_tail;
}

static void sync_controller_bounds(ShellWindow *w) {
    if (!w || !w->controller || !w->hwnd) return;
    RECT rc;
    if (GetClientRect(w->hwnd, &rc)) {
        w->controller->lpVtbl->SetBounds(w->controller, rc);
    }
}

// ---------------------------------------------------------------------------
// 3. Manual C COM Callback Handlers (Zero C++/ATL/WIL)
// ---------------------------------------------------------------------------

static HRESULT __stdcall handler_qi(void *This, const GUID *riid, void **ppv) {
    (void)riid;
    if (!ppv) return E_POINTER;
    *ppv = This;
    InterlockedIncrement(&((ComHandler *)This)->ref_count);
    return S_OK;
}

static ULONG __stdcall handler_addref(void *This) {
    return (ULONG)InterlockedIncrement(&((ComHandler *)This)->ref_count);
}

static ULONG __stdcall handler_release(void *This) {
    LONG r = InterlockedDecrement(&((ComHandler *)This)->ref_count);
    if (r == 0) free(This);
    return (ULONG)r;
}

// 3a. WebMessageReceived handler
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Invoke)(void *This, Wv2Core *sender, Wv2WebMsgArgs *args);
} WebMsgHandlerVtbl;

static HRESULT __stdcall on_web_message_invoke(void *This, Wv2Core *sender, Wv2WebMsgArgs *args) {
    (void)sender;
    ComHandler *h = (ComHandler *)This;
    ShellWindow *w = h->owner;
    if (!w || !args) return S_OK;
    LPWSTR wsrc = NULL;
    LPWSTR wjson = NULL;
    args->lpVtbl->Source(args, &wsrc);
    args->lpVtbl->WebMessageAsJson(args, &wjson);
    char *src_u8 = wide_to_utf8(wsrc);
    char *json_u8 = wide_to_utf8(wjson);
    if (wsrc) CoTaskMemFree(wsrc);
    if (wjson) CoTaskMemFree(wjson);
    queue_push(w, 3, src_u8, json_u8);
    return S_OK;
}

static const WebMsgHandlerVtbl g_webmsg_vtbl = {
    { handler_qi, handler_addref, handler_release },
    on_web_message_invoke
};

// 3b. NavigationCompleted handler
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Invoke)(void *This, Wv2Core *sender, Wv2NavArgs *args);
} NavCompletedHandlerVtbl;

static HRESULT __stdcall on_nav_completed_invoke(void *This, Wv2Core *sender, Wv2NavArgs *args) {
    (void)sender;
    ComHandler *h = (ComHandler *)This;
    ShellWindow *w = h->owner;
    if (!w) return S_OK;
    BOOL ok = FALSE;
    int32_t err_status = 0;
    if (args) {
        args->lpVtbl->IsSuccess(args, &ok);
        args->lpVtbl->WebErrorStatus(args, &err_status);
    }
    if (!w->nav_done) {
        w->nav_done = 1;
        w->t_nav_ms = elapsed_ms(w);
    }
    char buf[96];
    snprintf(buf, sizeof(buf), "{\"success\":%s,\"webErrorStatus\":%d}", ok ? "true" : "false", (int)err_status);
    queue_push(w, ok ? 1 : 2, _strdup(""), _strdup(buf));
    return S_OK;
}

static const NavCompletedHandlerVtbl g_nav_vtbl = {
    { handler_qi, handler_addref, handler_release },
    on_nav_completed_invoke
};

// 3c. CreateControllerCompleted handler
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Invoke)(void *This, HRESULT hr, Wv2Controller *controller);
} CtrlCompletedHandlerVtbl;

static HRESULT __stdcall on_controller_created_invoke(void *This, HRESULT hr, Wv2Controller *controller) {
    ComHandler *h = (ComHandler *)This;
    ShellWindow *w = h->owner;
    if (!w) return S_OK;
    if (FAILED(hr) || !controller) {
        char buf[128];
        snprintf(buf, sizeof(buf), "CreateCoreWebView2Controller failed: hr=0x%08lX", (unsigned long)hr);
        shell_set_err(w, buf);
        w->init_failed = 1;
        queue_push(w, 5, _strdup(""), _strdup(buf));
        return S_OK;
    }
    w->t_controller_ms = elapsed_ms(w);
    controller->lpVtbl->base.AddRef(controller);
    w->controller = controller;

    void *wv_raw = NULL;
    hr = controller->lpVtbl->CoreWebView2(controller, &wv_raw);
    if (FAILED(hr) || !wv_raw) {
        shell_set_err(w, "CoreWebView2 getter failed");
        w->init_failed = 1;
        queue_push(w, 5, _strdup(""), _strdup(w->last_error));
        return S_OK;
    }
    w->webview = (Wv2Core *)wv_raw;

    sync_controller_bounds(w);
    controller->lpVtbl->SetIsVisible(controller, TRUE);

    // Attach NavigationCompleted and WebMessageReceived handlers
    ComHandler *nav_h = (ComHandler *)calloc(1, sizeof(ComHandler));
    nav_h->lpVtbl = &g_nav_vtbl;
    nav_h->ref_count = 1;
    nav_h->owner = w;
    int64_t tok1 = 0;
    w->webview->lpVtbl->add_NavigationCompleted(w->webview, nav_h, &tok1);
    handler_release(nav_h);

    ComHandler *msg_h = (ComHandler *)calloc(1, sizeof(ComHandler));
    msg_h->lpVtbl = &g_webmsg_vtbl;
    msg_h->ref_count = 1;
    msg_h->owner = w;
    int64_t tok2 = 0;
    w->webview->lpVtbl->add_WebMessageReceived(w->webview, msg_h, &tok2);
    handler_release(msg_h);

    // Inject Blood shell bridge script before any page JS executes
    if (w->init_script && wcslen(w->init_script) > 0) {
        w->webview->lpVtbl->AddScriptToExecuteOnDocumentCreated(w->webview, w->init_script, NULL);
    }

    // Navigate to initial URL
    if (w->initial_url && wcslen(w->initial_url) > 0) {
        w->webview->lpVtbl->Navigate(w->webview, w->initial_url);
    }
    return S_OK;
}

static const CtrlCompletedHandlerVtbl g_ctrl_vtbl = {
    { handler_qi, handler_addref, handler_release },
    on_controller_created_invoke
};

// 3d. CreateEnvironmentCompleted handler
typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *Invoke)(void *This, HRESULT hr, Wv2Env *env);
} EnvCompletedHandlerVtbl;

static HRESULT __stdcall on_env_created_invoke(void *This, HRESULT hr, Wv2Env *env) {
    ComHandler *h = (ComHandler *)This;
    ShellWindow *w = h->owner;
    if (!w) return S_OK;
    if (FAILED(hr) || !env) {
        char buf[128];
        snprintf(buf, sizeof(buf), "CreateCoreWebView2EnvironmentWithOptions failed: hr=0x%08lX", (unsigned long)hr);
        shell_set_err(w, buf);
        w->init_failed = 1;
        queue_push(w, 5, _strdup(""), _strdup(buf));
        return S_OK;
    }
    w->t_env_ms = elapsed_ms(w);
    env->lpVtbl->base.AddRef(env);
    w->env = env;

    LPWSTR wver = NULL;
    if (SUCCEEDED(env->lpVtbl->BrowserVersionString(env, &wver)) && wver) {
        char *v8 = wide_to_utf8(wver);
        if (v8) {
            snprintf(w->browser_version, sizeof(w->browser_version), "%s", v8);
            free(v8);
        }
        CoTaskMemFree(wver);
    }

    ComHandler *ctrl_h = (ComHandler *)calloc(1, sizeof(ComHandler));
    ctrl_h->lpVtbl = &g_ctrl_vtbl;
    ctrl_h->ref_count = 1;
    ctrl_h->owner = w;
    HRESULT chr = env->lpVtbl->CreateCoreWebView2Controller(env, w->hwnd, ctrl_h);
    handler_release(ctrl_h);
    if (FAILED(chr)) {
        char buf[128];
        snprintf(buf, sizeof(buf), "CreateCoreWebView2Controller call failed: hr=0x%08lX", (unsigned long)chr);
        shell_set_err(w, buf);
        w->init_failed = 1;
        queue_push(w, 5, _strdup(""), _strdup(buf));
    }
    return S_OK;
}

static const EnvCompletedHandlerVtbl g_env_vtbl = {
    { handler_qi, handler_addref, handler_release },
    on_env_created_invoke
};

// ---------------------------------------------------------------------------
// 4. Win32 Window Procedure (HiDPI, Resize, Clean Shutdown)
// ---------------------------------------------------------------------------

static const wchar_t *kWindowClass = L"HuiyuBloodWebView2ShellClass";
static int g_class_registered = 0;

static LRESULT CALLBACK shell_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    ShellWindow *w = (ShellWindow *)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
    switch (msg) {
        case WM_SIZE:
            sync_controller_bounds(w);
            return 0;
        case WM_DPICHANGED: {
            if (w) w->dpi = HIWORD(wp);
            RECT *suggested = (RECT *)lp;
            if (suggested) {
                SetWindowPos(
                    hwnd, NULL,
                    suggested->left, suggested->top,
                    suggested->right - suggested->left,
                    suggested->bottom - suggested->top,
                    SWP_NOZORDER | SWP_NOACTIVATE
                );
            }
            sync_controller_bounds(w);
            return 0;
        }
        case WM_CLOSE:
            if (w && !w->closed) {
                w->closed = 1;
                queue_push(w, 4, _strdup(""), _strdup("{\"closed\":true}"));
            }
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

// ---------------------------------------------------------------------------
// 5. Exported C FFI for Blood (`huiyu_shell_*`)
// ---------------------------------------------------------------------------

// Creates Win32 window + starts async WebView2 environment & controller init.
// `flags`: bit 0 = visible window (SW_SHOW), bit 1 = enforce single-instance mutex.
int32_t huiyu_shell_create(
    const uint8_t *title_ptr, int32_t title_len,
    const uint8_t *url_ptr, int32_t url_len,
    const uint8_t *user_data_ptr, int32_t user_data_len,
    const uint8_t *loader_dll_ptr, int32_t loader_dll_len,
    const uint8_t *init_js_ptr, int32_t init_js_len,
    int32_t width, int32_t height,
    uint32_t flags,
    uint64_t *out_handle
) {
    if (!out_handle || !url_ptr || url_len <= 0) return -1;
    *out_handle = 0;

    // Per-Monitor-V2 HiDPI awareness (ignore error if already set)
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);

    ShellWindow *w = (ShellWindow *)calloc(1, sizeof(ShellWindow));
    if (!w) return -2;

    LARGE_INTEGER freq, start;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&start);
    w->qpc_freq = (double)freq.QuadPart;
    w->t_start = start.QuadPart;

    if ((flags & 2u) != 0u) {
        w->single_instance_mutex = CreateMutexW(NULL, TRUE, L"Local\\HuiyuBloodDesktopShell_SingleInstance");
        if (w->single_instance_mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
            CloseHandle(w->single_instance_mutex);
            free(w);
            return -409;
        }
    }

    // Load WebView2Loader.dll dynamically (zero static .lib dependency)
    wchar_t *wloader = (loader_dll_ptr && loader_dll_len > 0)
        ? utf8_to_wide((const char *)loader_dll_ptr, (size_t)loader_dll_len)
        : NULL;
    if (wloader && wcslen(wloader) > 0) {
        w->h_loader = LoadLibraryW(wloader);
    } else {
        w->h_loader = LoadLibraryW(L"WebView2Loader.dll");
    }
    free(wloader);
    if (!w->h_loader) {
        if (w->single_instance_mutex) CloseHandle(w->single_instance_mutex);
        free(w);
        return -10;
    }

    FnCreateWv2EnvWithOptions create_env = (FnCreateWv2EnvWithOptions)GetProcAddress(
        w->h_loader, "CreateCoreWebView2EnvironmentWithOptions"
    );
    if (!create_env) {
        FreeLibrary(w->h_loader);
        if (w->single_instance_mutex) CloseHandle(w->single_instance_mutex);
        free(w);
        return -11;
    }

    HINSTANCE hinst = GetModuleHandleW(NULL);
    if (!g_class_registered) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = shell_wnd_proc;
        wc.hInstance = hinst;
        wc.hCursor = LoadCursorW(NULL, MAKEINTRESOURCEW(32512));
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = kWindowClass;
        RegisterClassExW(&wc);
        g_class_registered = 1;
    }

    wchar_t *wtitle = utf8_to_wide((const char *)title_ptr, (size_t)(title_len > 0 ? title_len : 0));
    w->initial_url = utf8_to_wide((const char *)url_ptr, (size_t)url_len);
    w->init_script = (init_js_ptr && init_js_len > 0)
        ? utf8_to_wide((const char *)init_js_ptr, (size_t)init_js_len)
        : NULL;
    wchar_t *wuserdata = (user_data_ptr && user_data_len > 0)
        ? utf8_to_wide((const char *)user_data_ptr, (size_t)user_data_len)
        : NULL;

    int win_w = width > 200 ? width : 1280;
    int win_h = height > 150 ? height : 800;

    w->hwnd = CreateWindowExW(
        0,
        kWindowClass,
        wtitle ? wtitle : L"Huiyu Blood Shell",
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT,
        win_w, win_h,
        NULL, NULL, hinst, NULL
    );
    free(wtitle);
    if (!w->hwnd) {
        free(w->initial_url); free(w->init_script); free(wuserdata);
        FreeLibrary(w->h_loader);
        if (w->single_instance_mutex) CloseHandle(w->single_instance_mutex);
        free(w);
        return -12;
    }

    SetWindowLongPtrW(w->hwnd, GWLP_USERDATA, (LONG_PTR)w);
    w->dpi = GetDpiForWindow(w->hwnd);
    if (w->dpi == 0) w->dpi = 96;
    w->t_window_ms = elapsed_ms(w);

    if ((flags & 1u) != 0u) {
        ShowWindow(w->hwnd, SW_SHOW);
        UpdateWindow(w->hwnd);
    }

    ComHandler *env_h = (ComHandler *)calloc(1, sizeof(ComHandler));
    env_h->lpVtbl = &g_env_vtbl;
    env_h->ref_count = 1;
    env_h->owner = w;

    HRESULT hr = create_env(NULL, wuserdata, NULL, env_h);
    handler_release(env_h);
    free(wuserdata);
    if (FAILED(hr)) {
        DestroyWindow(w->hwnd);
        free(w->initial_url); free(w->init_script);
        FreeLibrary(w->h_loader);
        if (w->single_instance_mutex) CloseHandle(w->single_instance_mutex);
        free(w);
        return -13;
    }

    *out_handle = (uint64_t)(uintptr_t)w;
    return 0;
}

// Pumps Win32 messages (up to `wait_ms` wait if idle) and returns next queued event if available.
// Returns: >0 event kind (1=nav_ok, 2=nav_err, 3=web_msg, 4=closed, 5=init_err), 0 = no event yet.
int32_t huiyu_shell_pump_event(
    uint64_t handle,
    uint32_t wait_ms,
    uint8_t *out_src, int32_t src_cap, int32_t *out_src_len,
    uint8_t *out_payload, int32_t payload_cap, int32_t *out_payload_len
) {
    if (!handle) return 4;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (out_src_len) *out_src_len = 0;
    if (out_payload_len) *out_payload_len = 0;

    MSG msg;
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) {
            w->closed = 1;
            return 4;
        }
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    if (w->q_head == w->q_tail && !w->closed && wait_ms > 0) {
        MsgWaitForMultipleObjects(0, NULL, FALSE, wait_ms, QS_ALLINPUT);
        while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) {
                w->closed = 1;
                return 4;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    if (w->q_head != w->q_tail) {
        ShellEvent ev = w->queue[w->q_head];
        w->q_head = (w->q_head + 1) % SHELL_QUEUE_CAP;
        if (ev.source && out_src && src_cap > 0) {
            size_t n = strlen(ev.source);
            if (n > (size_t)src_cap) n = (size_t)src_cap;
            memcpy(out_src, ev.source, n);
            if (out_src_len) *out_src_len = (int32_t)n;
        }
        if (ev.payload && out_payload && payload_cap > 0) {
            size_t n = strlen(ev.payload);
            if (n > (size_t)payload_cap) n = (size_t)payload_cap;
            memcpy(out_payload, ev.payload, n);
            if (out_payload_len) *out_payload_len = (int32_t)n;
        }
        free(ev.source);
        free(ev.payload);
        return ev.kind;
    }

    return w->closed ? 4 : 0;
}

int32_t huiyu_shell_post_json(uint64_t handle, const uint8_t *json_ptr, int32_t json_len) {
    if (!handle || !json_ptr || json_len <= 0) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->webview) return -2;
    wchar_t *wj = utf8_to_wide((const char *)json_ptr, (size_t)json_len);
    if (!wj) return -3;
    HRESULT hr = w->webview->lpVtbl->PostWebMessageAsJson(w->webview, wj);
    free(wj);
    return SUCCEEDED(hr) ? 0 : -4;
}

int32_t huiyu_shell_eval_js(uint64_t handle, const uint8_t *js_ptr, int32_t js_len) {
    if (!handle || !js_ptr || js_len <= 0) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->webview) return -2;
    wchar_t *wjs = utf8_to_wide((const char *)js_ptr, (size_t)js_len);
    if (!wjs) return -3;
    HRESULT hr = w->webview->lpVtbl->ExecuteScript(w->webview, wjs, NULL);
    free(wjs);
    return SUCCEEDED(hr) ? 0 : -4;
}

int32_t huiyu_shell_set_title(uint64_t handle, const uint8_t *title_ptr, int32_t title_len) {
    if (!handle || !title_ptr || title_len <= 0) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd) return -2;
    wchar_t *wt = utf8_to_wide((const char *)title_ptr, (size_t)title_len);
    if (!wt) return -3;
    BOOL ok = SetWindowTextW(w->hwnd, wt);
    free(wt);
    return ok ? 0 : -4;
}

int32_t huiyu_shell_request_close(uint64_t handle) {
    if (!handle) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (w->hwnd && !w->closed) {
        PostMessageW(w->hwnd, WM_CLOSE, 0, 0);
    }
    return 1;
}

// Writes telemetry into `out_f64_5`: [t_window_ms, t_env_ms, t_controller_ms, t_nav_ms, dpi]
// and `out_rss_bytes[0]` = process working set bytes; returns browser_version length in `out_ver`.
int32_t huiyu_shell_metrics(
    uint64_t handle,
    double *out_f64_5,
    uint64_t *out_rss_bytes,
    uint8_t *out_ver, int32_t ver_cap
) {
    if (!handle || !out_f64_5 || !out_rss_bytes) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    out_f64_5[0] = w->t_window_ms;
    out_f64_5[1] = w->t_env_ms;
    out_f64_5[2] = w->t_controller_ms;
    out_f64_5[3] = w->t_nav_ms;
    out_f64_5[4] = (double)w->dpi;

    PROCESS_MEMORY_COUNTERS pmc;
    memset(&pmc, 0, sizeof(pmc));
    if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
        *out_rss_bytes = (uint64_t)pmc.WorkingSetSize;
    } else {
        *out_rss_bytes = 0;
    }

    size_t n = strlen(w->browser_version);
    if (out_ver && ver_cap > 0) {
        if (n > (size_t)ver_cap) n = (size_t)ver_cap;
        if (n > 0) memcpy(out_ver, w->browser_version, n);
        return (int32_t)n;
    }
    return 0;
}

void huiyu_shell_destroy(uint64_t handle) {
    if (!handle) return;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (w->controller) {
        w->controller->lpVtbl->Close(w->controller);
        w->controller->lpVtbl->base.Release(w->controller);
        w->controller = NULL;
    }
    if (w->webview) {
        w->webview->lpVtbl->base.Release(w->webview);
        w->webview = NULL;
    }
    if (w->env) {
        w->env->lpVtbl->base.Release(w->env);
        w->env = NULL;
    }
    if (w->hwnd && IsWindow(w->hwnd)) {
        SetWindowLongPtrW(w->hwnd, GWLP_USERDATA, 0);
        DestroyWindow(w->hwnd);
        w->hwnd = NULL;
    }
    while (w->q_head != w->q_tail) {
        free(w->queue[w->q_head].source);
        free(w->queue[w->q_head].payload);
        w->q_head = (w->q_head + 1) % SHELL_QUEUE_CAP;
    }
    free(w->initial_url);
    free(w->init_script);
    if (w->single_instance_mutex) {
        CloseHandle(w->single_instance_mutex);
        w->single_instance_mutex = NULL;
    }
    // Keep WebView2Loader.dll loaded until OS exit to avoid COM rundown races
    free(w);
}

// ---------------------------------------------------------------------------
// 6. Kill-On-Close Child Process Helper (for embedded Blood HTTP Gateway)
// ---------------------------------------------------------------------------

typedef struct {
    HANDLE h_job;
    HANDLE h_proc;
    DWORD pid;
} ChildGateway;

int32_t huiyu_shell_spawn_gateway(
    const uint8_t *cmd_ptr, int32_t cmd_len,
    uint64_t *out_handle
) {
    if (!cmd_ptr || cmd_len <= 0 || !out_handle) return -1;
    *out_handle = 0;

    wchar_t *wcmd = utf8_to_wide((const char *)cmd_ptr, (size_t)cmd_len);
    if (!wcmd) return -2;

    HANDLE h_job = CreateJobObjectW(NULL, NULL);
    if (!h_job) { free(wcmd); return -3; }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
    memset(&jeli, 0, sizeof(jeli));
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(h_job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);

    BOOL ok = CreateProcessW(
        NULL, wcmd, NULL, NULL, FALSE,
        CREATE_NO_WINDOW | CREATE_SUSPENDED,
        NULL, NULL, &si, &pi
    );
    free(wcmd);
    if (!ok) {
        CloseHandle(h_job);
        return -4;
    }

    AssignProcessToJobObject(h_job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    ChildGateway *cg = (ChildGateway *)calloc(1, sizeof(ChildGateway));
    if (!cg) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        CloseHandle(h_job);
        return -5;
    }
    cg->h_job = h_job;
    cg->h_proc = pi.hProcess;
    cg->pid = pi.dwProcessId;
    *out_handle = (uint64_t)(uintptr_t)cg;
    return (int32_t)pi.dwProcessId;
}

void huiyu_shell_stop_gateway(uint64_t handle) {
    if (!handle) return;
    ChildGateway *cg = (ChildGateway *)(uintptr_t)handle;
    if (cg->h_job) {
        // KILL_ON_JOB_CLOSE tears down the gateway tree atomically
        CloseHandle(cg->h_job);
        cg->h_job = NULL;
    }
    if (cg->h_proc) {
        WaitForSingleObject(cg->h_proc, 2000);
        CloseHandle(cg->h_proc);
        cg->h_proc = NULL;
    }
    free(cg);
}
