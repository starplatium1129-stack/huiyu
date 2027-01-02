// huiyu-desktop-shell v0.2: Production Win32 + WebView2 COM C ABI shim for Blood.
// - Zero Rust, zero Tauri, zero C++ ATL/WIL, zero static WebView2 .lib dependency.
// - Per-Monitor-V2 HiDPI, single-instance mutex, Kill-On-Close Job Object child gateway.
// - System tray (`Shell_NotifyIconW` + native Win32 context menu + balloon notifications).
// - Transparent always-on-top borderless companion window (`WS_POPUP`, `DwmExtendFrameIntoClientArea`,
//   `ICoreWebView2Controller2::SetDefaultBackgroundColor({0,0,0,0})`, `WS_EX_TRANSPARENT` click-through,
//   `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`).
// - Native Windows file/folder picker (`IFileOpenDialog` COM) + `ShellExecuteW`.
// - Window geometry get/set & close-to-tray behavior.

#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <dwmapi.h>
#include <psapi.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <wincodec.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif
#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_SYSTEMBACKDROP_TYPE
#define DWMWA_SYSTEMBACKDROP_TYPE 38
#endif
#ifndef DWMWCP_ROUND
#define DWMWCP_ROUND 2
#endif
#ifndef DWMSBT_NONE
#define DWMSBT_NONE 1
#endif
#ifndef DWMSBT_MAINWINDOW
#define DWMSBT_MAINWINDOW 2
#endif
#ifndef MOD_NOREPEAT
#define MOD_NOREPEAT 0x4000
#endif

#define WM_HUIYU_TRAY (WM_APP + 101)
#define WM_HUIYU_ACTIVATE (WM_APP + 102)
#define TRAY_CMD_OPEN_ATELIER 40001
#define TRAY_CMD_TOGGLE_COMPANION 40002
#define TRAY_CMD_QUIT 40003

static HICON load_sibling_app_icon(int size_px);

// ---------------------------------------------------------------------------
// 1. Verified WebView2 COM VTable Declarations (x64 Windows ABI, webview2-com-sys 0.39.1)
// ---------------------------------------------------------------------------

typedef struct IUnknownVtblMin {
    HRESULT (__stdcall *QueryInterface)(void *This, const GUID *riid, void **ppv);
    ULONG (__stdcall *AddRef)(void *This);
    ULONG (__stdcall *Release)(void *This);
} IUnknownVtblMin;

typedef struct {
    IUnknownVtblMin base;
    HRESULT (__stdcall *CreateCoreWebView2Controller)(void *This, HWND parent, void *handler);
    void *CreateWebResourceResponse;
    HRESULT (__stdcall *BrowserVersionString)(void *This, LPWSTR *out_ver);
} Wv2EnvVtbl;
typedef struct { const Wv2EnvVtbl *lpVtbl; } Wv2Env;

typedef struct {
    uint8_t A;
    uint8_t R;
    uint8_t G;
    uint8_t B;
} Wv2Color;

typedef struct {
    IUnknownVtblMin base;
    void *IsVisible;
    HRESULT (__stdcall *SetIsVisible)(void *This, BOOL visible);
    HRESULT (__stdcall *Bounds)(void *This, RECT *out_bounds);
    HRESULT (__stdcall *SetBounds)(void *This, RECT bounds);
    HRESULT (__stdcall *ZoomFactor)(void *This, double *out_zoom);
    HRESULT (__stdcall *SetZoomFactor)(void *This, double zoom);
    void *add_ZoomFactorChanged;
    void *remove_ZoomFactorChanged;
    void *SetBoundsAndZoomFactor;
    HRESULT (__stdcall *MoveFocus)(void *This, int32_t reason);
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
    HRESULT (__stdcall *NotifyParentWindowPositionChanged)(void *This);
    HRESULT (__stdcall *Close)(void *This);
    HRESULT (__stdcall *CoreWebView2)(void *This, void **out_wv);
    // ICoreWebView2Controller2 extension (slots 26 & 27)
    HRESULT (__stdcall *DefaultBackgroundColor)(void *This, Wv2Color *out_color);
    HRESULT (__stdcall *SetDefaultBackgroundColor)(void *This, Wv2Color color);
} Wv2Controller2Vtbl;
typedef struct { const Wv2Controller2Vtbl *lpVtbl; } Wv2Controller;

static const GUID kIidController2 = {
    0xc979903eu, 0xd4cau, 0x4228u, { 0x92u, 0xebu, 0x47u, 0xeeu, 0x3fu, 0xa9u, 0x6eu, 0xabu }
};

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
// 2. Shell Window State & Event Queue
// ---------------------------------------------------------------------------
// Event kinds:
//   1 = nav_ok
//   2 = nav_err
//   3 = web_message
//   4 = closed
//   5 = init_err
//   6 = tray_action (payload: "open_atelier" | "toggle_companion" | "quit")
//   7 = close_to_tray (user clicked X while close_to_tray enabled)

#define SHELL_QUEUE_CAP 256

typedef struct {
    int32_t kind;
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
    int is_companion;
    int is_tray_menu;
    ULONGLONG shown_at_tick;
    HICON h_icon_big;
    HICON h_icon_small;
    int close_to_tray;
    int tray_added;
    int always_on_top;
    int ignore_mouse;
    int effective_transparent;
    int capture_excluded;
    int quit_on_destroy;
    int mica_active;
    double pending_zoom;
    ITaskbarList3 *taskbar;
    UINT dpi;
    // Companion per-pixel alpha & interactive region click-through state
    int interactive_lock;
    int interactive_count;
    int32_t interactive_rects[64 * 4];
    int static_rx, static_ry, static_rw, static_rh, static_mw, static_mh;
    uint8_t *static_alpha;
    size_t static_len;
    int l2d_rx, l2d_ry, l2d_rw, l2d_rh, l2d_mw, l2d_mh;
    uint8_t *l2d_bits;
    size_t l2d_len;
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
    if (!ws) return (char *)calloc(1, 1);
    int need = WideCharToMultiByte(CP_UTF8, 0, ws, -1, NULL, 0, NULL, NULL);
    if (need <= 0) return (char *)calloc(1, 1);
    char *out = (char *)calloc((size_t)need, 1);
    if (!out) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, ws, -1, out, need, NULL, NULL);
    return out;
}

static void shell_set_err(ShellWindow *w, const char *msg) {
    if (!w || !msg) return;
    snprintf(w->last_error, sizeof(w->last_error), "%s", msg);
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
// 3. Manual C COM Callback Handlers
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

    // Enable fully transparent WebView2 surface for companion and custom tray menu popup
    if (w->is_companion || w->is_tray_menu) {
        Wv2Controller *ctrl2 = NULL;
        if (SUCCEEDED(controller->lpVtbl->base.QueryInterface(controller, &kIidController2, (void **)&ctrl2)) && ctrl2) {
            Wv2Color transparent = { 0, 0, 0, 0 };
            ctrl2->lpVtbl->SetDefaultBackgroundColor(ctrl2, transparent);
            ctrl2->lpVtbl->base.Release(ctrl2);
        }
    }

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
    if (w->pending_zoom >= 0.5 && w->pending_zoom <= 3.0) {
        controller->lpVtbl->SetZoomFactor(controller, w->pending_zoom);
    }
    controller->lpVtbl->SetIsVisible(controller, TRUE);
    if (!w->is_companion && !w->is_tray_menu && GetForegroundWindow() == w->hwnd) {
        controller->lpVtbl->MoveFocus(controller, 0);
    }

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

    if (w->init_script && wcslen(w->init_script) > 0) {
        w->webview->lpVtbl->AddScriptToExecuteOnDocumentCreated(w->webview, w->init_script, NULL);
    }
    if (w->initial_url && wcslen(w->initial_url) > 0) {
        w->webview->lpVtbl->Navigate(w->webview, w->initial_url);
    }
    return S_OK;
}

static const CtrlCompletedHandlerVtbl g_ctrl_vtbl = {
    { handler_qi, handler_addref, handler_release },
    on_controller_created_invoke
};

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
// 4. Native Win32 System Tray Context Menu & Window Procedure
// ---------------------------------------------------------------------------

static void apply_window_and_tray_icons(ShellWindow *w, int update_tray) {
    if (!w || !w->hwnd) return;
    UINT dpi = w->dpi ? w->dpi : 96;
    int big_px = GetSystemMetricsForDpi(SM_CXICON, dpi);
    int small_px = GetSystemMetricsForDpi(SM_CXSMICON, dpi);
    if (big_px < 32) big_px = 32;
    if (small_px < 16) small_px = 16;

    HICON next_big = load_sibling_app_icon(big_px);
    HICON next_small = load_sibling_app_icon(small_px);
    if (next_big) {
        if (w->h_icon_big) DestroyIcon(w->h_icon_big);
        w->h_icon_big = next_big;
        SendMessageW(w->hwnd, WM_SETICON, ICON_BIG, (LPARAM)w->h_icon_big);
    }
    if (next_small) {
        if (w->h_icon_small) DestroyIcon(w->h_icon_small);
        w->h_icon_small = next_small;
        SendMessageW(w->hwnd, WM_SETICON, ICON_SMALL, (LPARAM)w->h_icon_small);
    }
    if (update_tray && w->tray_added && (w->h_icon_small || w->h_icon_big)) {
        NOTIFYICONDATAW nid;
        memset(&nid, 0, sizeof(nid));
        nid.cbSize = sizeof(nid);
        nid.hWnd = w->hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_ICON;
        nid.hIcon = w->h_icon_small ? w->h_icon_small : w->h_icon_big;
        Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

static void notify_tray_context_menu(ShellWindow *w) {
    if (!w || !w->hwnd) return;
    POINT pt;
    GetCursorPos(&pt);
    char buf[64];
    snprintf(buf, sizeof(buf), "context_menu:%ld,%ld", (long)pt.x, (long)pt.y);
    queue_push(w, 6, _strdup("tray"), _strdup(buf));
}

static const wchar_t *kWindowClass = L"HuiyuBloodWebView2ShellClass";
static const wchar_t *kPopupWindowClass = L"HuiyuBloodWebView2PopupClass";
static int g_class_registered = 0;

static LRESULT CALLBACK shell_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    ShellWindow *w = (ShellWindow *)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
    switch (msg) {
        case WM_ERASEBKGND:
            if (w && (w->is_companion || w->is_tray_menu)) {
                HDC hdc = (HDC)wp;
                RECT rc;
                if (hdc && GetClientRect(hwnd, &rc)) {
                    // With DwmExtendFrameIntoClientArea({-1,-1,-1,-1}), GDI BLACK_BRUSH writes
                    // 0x00000000 (alpha=0), keeping rounded tray/companion corners 100% transparent.
                    FillRect(hdc, &rc, (HBRUSH)GetStockObject(BLACK_BRUSH));
                }
                return 1;
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_HUIYU_ACTIVATE:
            if (w && !w->is_companion && !w->is_tray_menu) {
                ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
                SetForegroundWindow(hwnd);
                queue_push(w, 6, _strdup("tray"), _strdup("open_atelier"));
            }
            return 0;
        case WM_NCCALCSIZE:
            if (w && !w->is_companion && !w->is_tray_menu && wp == TRUE) {
                NCCALCSIZE_PARAMS *ncp = (NCCALCSIZE_PARAMS *)lp;
                if (IsZoomed(hwnd)) {
                    UINT dpi = GetDpiForWindow(hwnd);
                    if (dpi == 0) dpi = 96;
                    int fx = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                    int fy = GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                    ncp->rgrc[0].left += fx;
                    ncp->rgrc[0].right -= fx;
                    ncp->rgrc[0].top += fy;
                    ncp->rgrc[0].bottom -= fy;
                }
                return 0;
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_ACTIVATE:
            if (w && w->is_tray_menu) {
                if (LOWORD(wp) == WA_INACTIVE && IsWindowVisible(hwnd)) {
                    if ((GetTickCount64() - w->shown_at_tick) >= 160ULL) {
                        ShowWindow(hwnd, SW_HIDE);
                    }
                }
                return 0;
            }
            if (w && !w->is_companion) {
                MARGINS m = w->mica_active ? (MARGINS){ -1, -1, -1, -1 } : (MARGINS){ 0, 0, 1, 0 };
                DwmExtendFrameIntoClientArea(hwnd, &m);
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_SETFOCUS:
            if (w && w->controller) {
                w->controller->lpVtbl->MoveFocus(w->controller, 0);
            }
            return 0;
        case WM_MOVE:
        case WM_MOVING:
            if (w && w->controller) {
                w->controller->lpVtbl->NotifyParentWindowPositionChanged(w->controller);
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_NCHITTEST:
            if (w && !w->is_companion && !w->is_tray_menu && !IsZoomed(hwnd)) {
                RECT rc;
                GetWindowRect(hwnd, &rc);
                int px = (int)(short)LOWORD(lp);
                int py = (int)(short)HIWORD(lp);
                int b = 6;
                int left = px < rc.left + b;
                int right = px >= rc.right - b;
                int top = py < rc.top + b;
                int bottom = py >= rc.bottom - b;
                if (top && left) return HTTOPLEFT;
                if (top && right) return HTTOPRIGHT;
                if (bottom && left) return HTBOTTOMLEFT;
                if (bottom && right) return HTBOTTOMRIGHT;
                if (left) return HTLEFT;
                if (right) return HTRIGHT;
                if (top) return HTTOP;
                if (bottom) return HTBOTTOM;
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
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
            if (w && !w->is_companion && !w->is_tray_menu) {
                apply_window_and_tray_icons(w, 1);
            }
            return 0;
        }
        case WM_HUIYU_TRAY: {
            UINT ev = LOWORD(lp);
            if (ev == WM_LBUTTONUP || ev == WM_LBUTTONDBLCLK) {
                if (w) queue_push(w, 6, _strdup("tray"), _strdup("open_atelier"));
            } else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU) {
                notify_tray_context_menu(w);
            }
            return 0;
        }
        case WM_HOTKEY: {
            if (w) {
                char id_buf[32];
                snprintf(id_buf, sizeof(id_buf), "%d", (int)wp);
                queue_push(w, 8, _strdup("hotkey"), _strdup(id_buf));
            }
            return 0;
        }
        case WM_CLOSE:
            if (w && w->is_tray_menu && !w->closed) {
                ShowWindow(hwnd, SW_HIDE);
                return 0;
            }
            if (w && w->close_to_tray && !w->closed) {
                ShowWindow(hwnd, SW_HIDE);
                queue_push(w, 7, _strdup(""), _strdup("{\"hiddenToTray\":true}"));
                return 0;
            }
            if (w && !w->closed) {
                w->closed = 1;
                queue_push(w, 4, _strdup(""), _strdup("{\"closed\":true}"));
            }
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            if (w && w->quit_on_destroy) {
                PostQuitMessage(0);
            }
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

// ---------------------------------------------------------------------------
// 5. Exported C FFI for Blood (`huiyu_shell_*`)
// ---------------------------------------------------------------------------

// `flags`:
//   bit 0 = visible (SW_SHOW)
//   bit 1 = enforce single-instance mutex
//   bit 2 = companion transparent borderless always-on-top window
//   bit 3 = enable system tray icon immediately
//   bit 4 = close-to-tray behavior
int32_t huiyu_shell_create(
    const uint8_t *title_ptr, int32_t title_len,
    const uint8_t *url_ptr, int32_t url_len,
    const uint8_t *user_data_ptr, int32_t user_data_len,
    const uint8_t *loader_dll_ptr, int32_t loader_dll_len,
    const uint8_t *init_js_ptr, int32_t init_js_len,
    int32_t x, int32_t y,
    int32_t width, int32_t height,
    uint32_t flags,
    uint64_t *out_handle
) {
    if (!out_handle || !url_ptr || url_len <= 0) return -1;
    *out_handle = 0;

    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);

    ShellWindow *w = (ShellWindow *)calloc(1, sizeof(ShellWindow));
    if (!w) return -2;

    LARGE_INTEGER freq, start;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&start);
    w->qpc_freq = (double)freq.QuadPart;
    w->t_start = start.QuadPart;
    w->is_companion = (flags & 4u) != 0u ? 1 : 0;
    w->is_tray_menu = (flags & 64u) != 0u ? 1 : 0;
    int is_popup = w->is_companion || w->is_tray_menu;
    w->close_to_tray = (flags & 16u) != 0u ? 1 : 0;
    w->always_on_top = is_popup;
    w->quit_on_destroy = is_popup ? 0 : 1;

    if ((flags & 2u) != 0u) {
        w->single_instance_mutex = CreateMutexW(NULL, TRUE, L"Local\\HuiyuBloodDesktopShell_SingleInstance");
        if (w->single_instance_mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
            HWND existing = FindWindowW(kWindowClass, NULL);
            if (existing) {
                PostMessageW(existing, WM_HUIYU_ACTIVATE, 0, 0);
            }
            CloseHandle(w->single_instance_mutex);
            free(w);
            return -409;
        }
    }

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

        WNDCLASSEXW pwc;
        memset(&pwc, 0, sizeof(pwc));
        pwc.cbSize = sizeof(pwc);
        pwc.style = CS_HREDRAW | CS_VREDRAW;
        pwc.lpfnWndProc = shell_wnd_proc;
        pwc.hInstance = hinst;
        pwc.hCursor = LoadCursorW(NULL, MAKEINTRESOURCEW(32512));
        pwc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
        pwc.lpszClassName = kPopupWindowClass;
        RegisterClassExW(&pwc);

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

    int win_w = width > 120 ? width : (w->is_tray_menu ? 258 : (w->is_companion ? 460 : 1280));
    int win_h = height > 120 ? height : (w->is_tray_menu ? 318 : (w->is_companion ? 680 : 820));
    int win_x = (x > -16000 && x < 16000) ? x : CW_USEDEFAULT;
    int win_y = (y > -16000 && y < 16000) ? y : CW_USEDEFAULT;

    DWORD style = is_popup ? (WS_POPUP | WS_CLIPCHILDREN) : (WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN);
    DWORD ex_style = is_popup ? (WS_EX_TOPMOST | WS_EX_TOOLWINDOW) : 0;

    w->hwnd = CreateWindowExW(
        ex_style,
        is_popup ? kPopupWindowClass : kWindowClass,
        wtitle ? wtitle : L"Huiyu Blood Shell",
        style,
        win_x, win_y,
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

    // Apply crisp per-monitor DPI icons to titlebar, taskbar, Alt+Tab, and system tray
    if (!is_popup) {
        apply_window_and_tray_icons(w, 0);
    }

    if (is_popup) {
        MARGINS margins = { -1, -1, -1, -1 };
        DwmExtendFrameIntoClientArea(w->hwnd, &margins);
    } else {
        // Frameless main window: retains Win11 shadow/rounded corners/Aero Snap
        int corner = DWMWCP_ROUND;
        DwmSetWindowAttribute(w->hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &corner, sizeof(corner));
        MARGINS margins = { 0, 0, 1, 0 };
        DwmExtendFrameIntoClientArea(w->hwnd, &margins);
        SetWindowPos(w->hwnd, NULL, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    if ((flags & 8u) != 0u) {
        NOTIFYICONDATAW nid;
        memset(&nid, 0, sizeof(nid));
        nid.cbSize = sizeof(nid);
        nid.hWnd = w->hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        nid.uCallbackMessage = WM_HUIYU_TRAY;
        nid.hIcon = w->h_icon_small ? w->h_icon_small : (w->h_icon_big ? w->h_icon_big : LoadIconW(NULL, MAKEINTRESOURCEW(32512)));
        wcsncpy_s(nid.szTip, sizeof(nid.szTip) / sizeof(wchar_t), L"\x7ED8\x9047 \x00B7 HUIYU", _TRUNCATE);
        if (Shell_NotifyIconW(NIM_ADD, &nid)) {
            w->tray_added = 1;
        }
    }

    w->t_window_ms = elapsed_ms(w);

    if ((flags & 1u) != 0u) {
        int show_cmd = ((flags & 32u) != 0u && !w->is_companion) ? SW_SHOWMAXIMIZED : SW_SHOW;
        ShowWindow(w->hwnd, show_cmd);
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
        if (w->tray_added) {
            NOTIFYICONDATAW nid; memset(&nid, 0, sizeof(nid));
            nid.cbSize = sizeof(nid); nid.hWnd = w->hwnd; nid.uID = 1;
            Shell_NotifyIconW(NIM_DELETE, &nid);
        }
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

// Window operations (`op`):
//   1 = show & focus, 2 = hide, 3 = minimize, 4 = maximize_toggle,
//   5 = force_close (bypasses close_to_tray), 6 = set_always_on_top (arg!=0),
//   7 = set_ignore_mouse (arg!=0), 8 = set_capture_excluded (arg!=0),
//   9 = set_close_to_tray (arg!=0), 10 = enable_tray (arg!=0)
int32_t huiyu_shell_window_op(uint64_t handle, int32_t op, int32_t arg) {
    if (!handle) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return 0;

    switch (op) {
        case 1:
            ShowWindow(w->hwnd, IsIconic(w->hwnd) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(w->hwnd);
            return 1;
        case 2:
            ShowWindow(w->hwnd, SW_HIDE);
            return 1;
        case 3:
            ShowWindow(w->hwnd, SW_MINIMIZE);
            return 1;
        case 4:
            ShowWindow(w->hwnd, IsZoomed(w->hwnd) ? SW_RESTORE : SW_MAXIMIZE);
            return 1;
        case 5:
            w->close_to_tray = 0;
            PostMessageW(w->hwnd, WM_CLOSE, 0, 0);
            return 1;
        case 6: {
            w->always_on_top = arg ? 1 : 0;
            BOOL ok = SetWindowPos(
                w->hwnd,
                arg ? HWND_TOPMOST : HWND_NOTOPMOST,
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
            );
            return ok ? 1 : 0;
        }
        case 7: {
            if (!w->is_companion) return 0;
            w->ignore_mouse = arg ? 1 : 0;
            w->effective_transparent = w->ignore_mouse;
            LONG_PTR ex = GetWindowLongPtrW(w->hwnd, GWL_EXSTYLE);
            if (arg) {
                ex |= (WS_EX_LAYERED | WS_EX_TRANSPARENT);
            } else {
                ex &= ~WS_EX_TRANSPARENT;
            }
            SetWindowLongPtrW(w->hwnd, GWL_EXSTYLE, ex);
            return 1;
        }
        case 8: {
            w->capture_excluded = arg ? 1 : 0;
            BOOL ok = SetWindowDisplayAffinity(w->hwnd, arg ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE);
            return ok ? 1 : 0;
        }
        case 9:
            w->close_to_tray = arg ? 1 : 0;
            return 1;
        case 10: {
            NOTIFYICONDATAW nid;
            memset(&nid, 0, sizeof(nid));
            nid.cbSize = sizeof(nid);
            nid.hWnd = w->hwnd;
            nid.uID = 1;
            if (arg && !w->tray_added) {
                if (!w->h_icon_small && !w->h_icon_big) {
                    apply_window_and_tray_icons(w, 0);
                }
                nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                nid.uCallbackMessage = WM_HUIYU_TRAY;
                nid.hIcon = w->h_icon_small ? w->h_icon_small : (w->h_icon_big ? w->h_icon_big : LoadIconW(NULL, MAKEINTRESOURCEW(32512)));
                wcsncpy_s(nid.szTip, sizeof(nid.szTip) / sizeof(wchar_t), L"\x7ED8\x9047 \x00B7 HUIYU", _TRUNCATE);
                if (Shell_NotifyIconW(NIM_ADD, &nid)) {
                    w->tray_added = 1;
                    return 1;
                }
                return 0;
            } else if (!arg && w->tray_added) {
                Shell_NotifyIconW(NIM_DELETE, &nid);
                w->tray_added = 0;
                return 1;
            }
            return w->tray_added ? 1 : 0;
        }
        default:
            return 0;
    }
}

// Reads current window geometry & state into `out_i32_10`:
// [x, y, width, height, visible, minimized, maximized, always_on_top, ignore_mouse, capture_excluded]
int32_t huiyu_shell_get_window_state(uint64_t handle, int32_t *out_i32_10) {
    if (!handle || !out_i32_10) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -2;
    RECT rc;
    memset(&rc, 0, sizeof(rc));
    GetWindowRect(w->hwnd, &rc);
    out_i32_10[0] = (int32_t)rc.left;
    out_i32_10[1] = (int32_t)rc.top;
    out_i32_10[2] = (int32_t)(rc.right - rc.left);
    out_i32_10[3] = (int32_t)(rc.bottom - rc.top);
    out_i32_10[4] = IsWindowVisible(w->hwnd) ? 1 : 0;
    out_i32_10[5] = IsIconic(w->hwnd) ? 1 : 0;
    out_i32_10[6] = IsZoomed(w->hwnd) ? 1 : 0;
    out_i32_10[7] = w->always_on_top;
    out_i32_10[8] = w->ignore_mouse;
    out_i32_10[9] = w->capture_excluded;
    return 0;
}

int32_t huiyu_shell_set_bounds(uint64_t handle, int32_t x, int32_t y, int32_t width, int32_t height) {
    if (!handle || width < 200 || height < 150) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -2;
    BOOL ok = SetWindowPos(w->hwnd, NULL, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
    sync_controller_bounds(w);
    return ok ? 0 : -3;
}

int32_t huiyu_shell_notify_balloon(
    uint64_t handle,
    const uint8_t *title_ptr, int32_t title_len,
    const uint8_t *body_ptr, int32_t body_len
) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !w->tray_added) return -2;
    wchar_t *wt = utf8_to_wide((const char *)title_ptr, (size_t)(title_len > 0 ? title_len : 0));
    wchar_t *wb = utf8_to_wide((const char *)body_ptr, (size_t)(body_len > 0 ? body_len : 0));
    NOTIFYICONDATAW nid;
    memset(&nid, 0, sizeof(nid));
    nid.cbSize = sizeof(nid);
    nid.hWnd = w->hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_INFO;
    nid.dwInfoFlags = NIIF_INFO;
    if (wt) wcsncpy_s(nid.szInfoTitle, sizeof(nid.szInfoTitle) / sizeof(wchar_t), wt, _TRUNCATE);
    if (wb) wcsncpy_s(nid.szInfo, sizeof(nid.szInfo) / sizeof(wchar_t), wb, _TRUNCATE);
    BOOL ok = Shell_NotifyIconW(NIM_MODIFY, &nid);
    free(wt);
    free(wb);
    return ok ? 0 : -3;
}

// Native Windows COM `IFileOpenDialog` picker (`pick_folder != 0` selects directory, else file).
// Returns: >0 UTF-8 path length written to `out_path`, 0 = user cancelled, <0 = error.
int32_t huiyu_shell_pick_path(
    uint64_t handle,
    const uint8_t *title_ptr, int32_t title_len,
    int32_t pick_folder,
    uint8_t *out_path, int32_t out_cap
) {
    if (!out_path || out_cap <= 0) return -1;
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    HWND owner = NULL;
    if (handle) {
        ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
        owner = w->hwnd;
    }

    IFileOpenDialog *dlg = NULL;
    HRESULT hr = CoCreateInstance(
        &CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&dlg
    );
    if (FAILED(hr) || !dlg) return -2;

    DWORD opts = 0;
    if (SUCCEEDED(IFileOpenDialog_GetOptions(dlg, &opts))) {
        opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
        if (pick_folder) opts |= FOS_PICKFOLDERS;
        IFileOpenDialog_SetOptions(dlg, opts);
    }

    if (title_ptr && title_len > 0) {
        wchar_t *wt = utf8_to_wide((const char *)title_ptr, (size_t)title_len);
        if (wt) {
            IFileOpenDialog_SetTitle(dlg, wt);
            free(wt);
        }
    }

    hr = IFileOpenDialog_Show(dlg, owner);
    if (hr == HRESULT_FROM_WIN32(ERROR_CANCELLED)) {
        IFileOpenDialog_Release(dlg);
        return 0;
    }
    if (FAILED(hr)) {
        IFileOpenDialog_Release(dlg);
        return -3;
    }

    IShellItem *item = NULL;
    hr = IFileOpenDialog_GetResult(dlg, &item);
    if (FAILED(hr) || !item) {
        IFileOpenDialog_Release(dlg);
        return -4;
    }

    PWSTR wpath = NULL;
    hr = IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &wpath);
    IShellItem_Release(item);
    IFileOpenDialog_Release(dlg);
    if (FAILED(hr) || !wpath) return -5;

    char *u8 = wide_to_utf8(wpath);
    CoTaskMemFree(wpath);
    if (!u8) return -6;
    size_t n = strlen(u8);
    if (n > (size_t)out_cap) n = (size_t)out_cap;
    if (n > 0) memcpy(out_path, u8, n);
    free(u8);
    return (int32_t)n;
}

// Verifies COM `IFileOpenDialog` instantiation works without showing a modal UI (for automated tests).
int32_t huiyu_shell_probe_file_dialog(void) {
    CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    IFileOpenDialog *dlg = NULL;
    HRESULT hr = CoCreateInstance(
        &CLSID_FileOpenDialog, NULL, CLSCTX_INPROC_SERVER, &IID_IFileOpenDialog, (void **)&dlg
    );
    if (FAILED(hr) || !dlg) return -1;
    DWORD opts = 0;
    IFileOpenDialog_GetOptions(dlg, &opts);
    IFileOpenDialog_SetOptions(dlg, opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);
    IFileOpenDialog_Release(dlg);
    return 1;
}

int32_t huiyu_shell_open_path(const uint8_t *path_ptr, int32_t path_len) {
    if (!path_ptr || path_len <= 0) return -1;
    wchar_t *wp = utf8_to_wide((const char *)path_ptr, (size_t)path_len);
    if (!wp) return -2;
    HINSTANCE res = ShellExecuteW(NULL, L"open", wp, NULL, NULL, SW_SHOWNORMAL);
    free(wp);
    return ((uintptr_t)res > 32u) ? 0 : -3;
}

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
    if (w->tray_added && w->hwnd) {
        NOTIFYICONDATAW nid;
        memset(&nid, 0, sizeof(nid));
        nid.cbSize = sizeof(nid);
        nid.hWnd = w->hwnd;
        nid.uID = 1;
        Shell_NotifyIconW(NIM_DELETE, &nid);
        w->tray_added = 0;
    }
    if (w->taskbar) {
        ITaskbarList3_Release(w->taskbar);
        w->taskbar = NULL;
    }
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
        w->quit_on_destroy = 0;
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
    free(w->static_alpha);
    free(w->l2d_bits);
    if (w->h_icon_big) {
        DestroyIcon(w->h_icon_big);
        w->h_icon_big = NULL;
    }
    if (w->h_icon_small) {
        DestroyIcon(w->h_icon_small);
        w->h_icon_small = NULL;
    }
    if (w->single_instance_mutex) {
        CloseHandle(w->single_instance_mutex);
        w->single_instance_mutex = NULL;
    }
    free(w);
}

typedef HRESULT (WINAPI *FnGetDpiForMonitor)(HMONITOR, int, UINT *, UINT *);

// Toggle/present custom transparent tray-menu WebView2 popup near cursor `(click_x, click_y)`,
// matching Tauri `tray.rs::popup_position` work-area clamping and 160 ms blur grace.
// Returns 1 if shown, 0 if toggled hidden, <0 on error.
int32_t huiyu_shell_show_tray_popup(
    uint64_t handle,
    int32_t click_x,
    int32_t click_y,
    int32_t logical_w,
    int32_t logical_h
) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -2;

    if (IsWindowVisible(w->hwnd) && (GetTickCount64() - w->shown_at_tick) >= 160ULL) {
        ShowWindow(w->hwnd, SW_HIDE);
        return 0;
    }

    POINT pt = { click_x, click_y };
    HMONITOR mon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    BOOL has_mon = mon && GetMonitorInfoW(mon, &mi);

    UINT dpi_x = 0, dpi_y = 0;
    if (mon) {
        HMODULE shcore = GetModuleHandleW(L"shcore.dll");
        if (!shcore) shcore = LoadLibraryW(L"shcore.dll");
        if (shcore) {
            FnGetDpiForMonitor fn = (FnGetDpiForMonitor)(void *)GetProcAddress(shcore, "GetDpiForMonitor");
            if (fn && FAILED(fn(mon, 0, &dpi_x, &dpi_y))) {
                dpi_x = 0;
            }
        }
    }
    if (dpi_x == 0) dpi_x = GetDpiForWindow(w->hwnd);
    if (dpi_x == 0) dpi_x = 96;
    double scale = (double)dpi_x / 96.0;
    if (scale < 0.5) scale = 0.5;

    int lw = logical_w > 120 ? logical_w : 258;
    int lh = logical_h > 120 ? logical_h : 318;
    int win_w = (int)((double)lw * scale + 0.5);
    int win_h = (int)((double)lh * scale + 0.5);
    int pad = (int)(12.0 * scale + 0.5);
    int margin = (int)(4.0 * scale + 0.5);

    int x = click_x - win_w / 2;
    int y = click_y - win_h;
    if (has_mon) {
        int ax = mi.rcWork.left;
        int ay = mi.rcWork.top;
        int aw = mi.rcWork.right - mi.rcWork.left;
        int ah = mi.rcWork.bottom - mi.rcWork.top;
        int min_x = ax - pad + margin;
        int max_x = ax + aw - win_w + pad - margin;
        if (max_x < min_x) max_x = min_x;
        int min_y = ay - pad + margin;
        int max_y = ay + ah - win_h + pad - margin;
        if (max_y < min_y) max_y = min_y;

        if (x < min_x) x = min_x;
        if (x > max_x) x = max_x;
        if (click_y >= ay + ah) {
            y = max_y;
        } else if (click_y < ay) {
            y = min_y;
        } else {
            y = click_y - win_h + pad;
            if (y < min_y) y = min_y;
            if (y > max_y) y = max_y;
        }
    }

    w->shown_at_tick = GetTickCount64();
    SetWindowPos(w->hwnd, HWND_TOPMOST, x, y, win_w, win_h, SWP_SHOWWINDOW);
    sync_controller_bounds(w);
    SetForegroundWindow(w->hwnd);
    return 1;
}

static int get_exe_dir_wide(wchar_t *out_dir, size_t cap) {
    if (!out_dir || cap < 4) return 0;
    DWORD n = GetModuleFileNameW(NULL, out_dir, (DWORD)cap);
    if (n == 0 || n >= cap) return 0;
    while (n > 0 && out_dir[n - 1] != L'\\' && out_dir[n - 1] != L'/') {
        n--;
    }
    if (n > 0) n--;
    out_dir[n] = L'\0';
    return (int)n;
}

static HICON load_sibling_app_icon(int size_px) {
    wchar_t dir[MAX_PATH];
    if (get_exe_dir_wide(dir, MAX_PATH) <= 0) return NULL;
    wchar_t ico_path[MAX_PATH + 32];
    _snwprintf_s(ico_path, MAX_PATH + 32, _TRUNCATE, L"%ls\\icon.ico", dir);
    HICON h = (HICON)LoadImageW(NULL, ico_path, IMAGE_ICON, size_px, size_px, LR_LOADFROMFILE);
    if (h) return h;
    _snwprintf_s(ico_path, MAX_PATH + 32, _TRUNCATE, L"%ls\\System\\Icons\\Huiyu.ico", dir);
    return (HICON)LoadImageW(NULL, ico_path, IMAGE_ICON, size_px, size_px, LR_LOADFROMFILE);
}

int32_t huiyu_shell_start_drag(uint64_t handle) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd) return -2;
    ReleaseCapture();
    SendMessageW(w->hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0);
    return 0;
}

typedef struct {
    DWORD lStructSize;
    HWND hwndOwner;
    HINSTANCE hInstance;
    LPCWSTR lpstrFilter;
    LPWSTR lpstrCustomFilter;
    DWORD nMaxCustFilter;
    DWORD nFilterIndex;
    LPWSTR lpstrFile;
    DWORD nMaxFile;
    LPWSTR lpstrFileTitle;
    DWORD nMaxFileTitle;
    LPCWSTR lpstrInitialDir;
    LPCWSTR lpstrTitle;
    DWORD Flags;
    WORD nFileOffset;
    WORD nFileExtension;
    LPCWSTR lpstrDefExt;
    LPARAM lCustData;
    void *lpfnHook;
    LPCWSTR lpTemplateName;
    void *pvReserved;
    DWORD dwReserved;
    DWORD FlagsEx;
} OpenFileNameWMin;
typedef BOOL (WINAPI *FnGetSaveFileNameW)(OpenFileNameWMin *);

int32_t huiyu_shell_save_file_dialog(
    uint64_t handle,
    const uint8_t *title_ptr, int32_t title_len,
    const uint8_t *def_name_ptr, int32_t def_name_len,
    uint8_t *out_path, int32_t out_cap
) {
    if (!out_path || out_cap <= 0) return -1;
    HWND owner = NULL;
    if (handle) {
        ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
        owner = w->hwnd;
    }
    HMODULE h_dlg = LoadLibraryW(L"comdlg32.dll");
    if (!h_dlg) return -2;
    FnGetSaveFileNameW fn = (FnGetSaveFileNameW)GetProcAddress(h_dlg, "GetSaveFileNameW");
    if (!fn) { FreeLibrary(h_dlg); return -3; }

    wchar_t file_buf[4096];
    memset(file_buf, 0, sizeof(file_buf));
    if (def_name_ptr && def_name_len > 0) {
        wchar_t *wdef = utf8_to_wide((const char *)def_name_ptr, (size_t)def_name_len);
        if (wdef) {
            wcsncpy_s(file_buf, 4096, wdef, _TRUNCATE);
            free(wdef);
        }
    }
    wchar_t *wtitle = (title_ptr && title_len > 0) ? utf8_to_wide((const char *)title_ptr, (size_t)title_len) : NULL;
    static const wchar_t kFilter[] = L"PNG Image (*.png)\0*.png\0WebP Image (*.webp)\0*.webp\0JPEG Image (*.jpg;*.jpeg)\0*.jpg;*.jpeg\0All Files (*.*)\0*.*\0\0";

    OpenFileNameWMin ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = (DWORD)sizeof(ofn);
    ofn.hwndOwner = owner;
    ofn.lpstrFilter = kFilter;
    ofn.nFilterIndex = 1;
    ofn.lpstrFile = file_buf;
    ofn.nMaxFile = 4096;
    ofn.lpstrTitle = wtitle ? wtitle : L"\x4FDD\x5B58\x56FE\x7247";
    ofn.lpstrDefExt = L"png";
    ofn.Flags = 0x00000002u | 0x00000800u | 0x00000008u; // OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR

    BOOL ok = fn(&ofn);
    free(wtitle);
    FreeLibrary(h_dlg);
    if (!ok) return 0;

    int need = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, NULL, 0, NULL, NULL);
    if (need <= 1 || need - 1 > out_cap) return -4;
    int written = WideCharToMultiByte(CP_UTF8, 0, file_buf, -1, (char *)out_path, out_cap, NULL, NULL);
    return written > 0 ? (int32_t)(written - 1) : -5;
}

static int b64_dec_val(uint8_t c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+' || c == '-') return 62;
    if (c == '/' || c == '_') return 63;
    return -1;
}

int32_t huiyu_shell_append_file_b64(
    const uint8_t *path_ptr, int32_t path_len,
    const uint8_t *b64_ptr, int32_t b64_len,
    int32_t truncate_first
) {
    if (!path_ptr || path_len <= 0) return -1;
    wchar_t *wpath = utf8_to_wide((const char *)path_ptr, (size_t)path_len);
    if (!wpath) return -2;
    DWORD disp = truncate_first ? CREATE_ALWAYS : OPEN_ALWAYS;
    HANDLE hf = CreateFileW(wpath, GENERIC_WRITE, 0, NULL, disp, FILE_ATTRIBUTE_NORMAL, NULL);
    free(wpath);
    if (hf == INVALID_HANDLE_VALUE) return -3;
    if (!truncate_first) {
        SetFilePointer(hf, 0, NULL, FILE_END);
    }
    if (b64_ptr && b64_len > 0) {
        uint8_t *raw = (uint8_t *)malloc((size_t)b64_len);
        if (!raw) { CloseHandle(hf); return -4; }
        size_t out_n = 0;
        uint32_t acc = 0;
        int bits = 0;
        for (int32_t i = 0; i < b64_len; i++) {
            int v = b64_dec_val(b64_ptr[i]);
            if (v < 0) continue;
            acc = (acc << 6) | (uint32_t)v;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                raw[out_n++] = (uint8_t)((acc >> bits) & 0xFFu);
            }
        }
        DWORD written = 0;
        BOOL wok = out_n == 0 ? TRUE : WriteFile(hf, raw, (DWORD)out_n, &written, NULL);
        free(raw);
        CloseHandle(hf);
        return (wok && written == (DWORD)out_n) ? (int32_t)written : -5;
    }
    CloseHandle(hf);
    return 0;
}

typedef struct {
    DWORD cbData;
    BYTE *pbData;
} CryptoBlobMin;
typedef BOOL (WINAPI *FnCryptProtectData)(CryptoBlobMin *, LPCWSTR, CryptoBlobMin *, PVOID, PVOID, DWORD, CryptoBlobMin *);
typedef BOOL (WINAPI *FnCryptUnprotectData)(CryptoBlobMin *, LPWSTR *, CryptoBlobMin *, PVOID, PVOID, DWORD, CryptoBlobMin *);

static int hex_nibble(uint8_t c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

int32_t huiyu_shell_dpapi_crypt(
    const uint8_t *in_ptr, int32_t in_len,
    int32_t protect_flag,
    uint8_t *out_buf, int32_t out_cap
) {
    if (!in_ptr || in_len <= 0 || !out_buf || out_cap <= 0) return -1;
    HMODULE hc = LoadLibraryW(L"crypt32.dll");
    if (!hc) return -2;
    if (protect_flag) {
        FnCryptProtectData fn = (FnCryptProtectData)GetProcAddress(hc, "CryptProtectData");
        if (!fn) { FreeLibrary(hc); return -3; }
        CryptoBlobMin inp = { (DWORD)in_len, (BYTE *)in_ptr };
        CryptoBlobMin outp = { 0, NULL };
        BOOL ok = fn(&inp, L"HUIYU_CHAT_CRED", NULL, NULL, NULL, 1u, &outp); // CRYPTPROTECT_UI_FORBIDDEN
        FreeLibrary(hc);
        if (!ok || !outp.pbData) return -4;
        int32_t need = (int32_t)(outp.cbData * 2u);
        if (need > out_cap) { LocalFree(outp.pbData); return -5; }
        static const char kHex[] = "0123456789abcdef";
        for (DWORD i = 0; i < outp.cbData; i++) {
            out_buf[i * 2] = (uint8_t)kHex[(outp.pbData[i] >> 4) & 0xF];
            out_buf[i * 2 + 1] = (uint8_t)kHex[outp.pbData[i] & 0xF];
        }
        LocalFree(outp.pbData);
        return need;
    } else {
        FnCryptUnprotectData fn = (FnCryptUnprotectData)GetProcAddress(hc, "CryptUnprotectData");
        if (!fn) { FreeLibrary(hc); return -3; }
        if ((in_len & 1) != 0) { FreeLibrary(hc); return -6; }
        DWORD raw_len = (DWORD)(in_len / 2);
        BYTE *raw = (BYTE *)malloc(raw_len);
        if (!raw) { FreeLibrary(hc); return -7; }
        for (DWORD i = 0; i < raw_len; i++) {
            int hi = hex_nibble(in_ptr[i * 2]);
            int lo = hex_nibble(in_ptr[i * 2 + 1]);
            if (hi < 0 || lo < 0) { free(raw); FreeLibrary(hc); return -8; }
            raw[i] = (BYTE)((hi << 4) | lo);
        }
        CryptoBlobMin inp = { raw_len, raw };
        CryptoBlobMin outp = { 0, NULL };
        BOOL ok = fn(&inp, NULL, NULL, NULL, NULL, 1u, &outp);
        free(raw);
        FreeLibrary(hc);
        if (!ok || !outp.pbData) return -9;
        if ((int32_t)outp.cbData > out_cap) { LocalFree(outp.pbData); return -5; }
        memcpy(out_buf, outp.pbData, outp.cbData);
        int32_t res = (int32_t)outp.cbData;
        LocalFree(outp.pbData);
        return res;
    }
}

int32_t huiyu_shell_exe_dir(uint8_t *out_buf, int32_t out_cap) {
    if (!out_buf || out_cap <= 0) return -1;
    wchar_t wdir[MAX_PATH];
    if (get_exe_dir_wide(wdir, MAX_PATH) <= 0) return -2;
    int need = WideCharToMultiByte(CP_UTF8, 0, wdir, -1, NULL, 0, NULL, NULL);
    if (need <= 1 || need - 1 > out_cap) return -3;
    int written = WideCharToMultiByte(CP_UTF8, 0, wdir, -1, (char *)out_buf, out_cap, NULL, NULL);
    return written > 0 ? (int32_t)(written - 1) : -4;
}

typedef BOOLEAN (WINAPI *FnRtlGenRandom)(PVOID, ULONG);

int32_t huiyu_shell_random_token43(uint8_t *out_buf, int32_t out_cap) {
    if (!out_buf || out_cap < 43) return -1;
    uint8_t raw[32];
    int got_rand = 0;
    HMODULE h_adv = LoadLibraryW(L"advapi32.dll");
    if (h_adv) {
        FnRtlGenRandom fn = (FnRtlGenRandom)GetProcAddress(h_adv, "SystemFunction036");
        if (fn && fn(raw, 32)) got_rand = 1;
        FreeLibrary(h_adv);
    }
    if (!got_rand) {
        LARGE_INTEGER pc;
        QueryPerformanceCounter(&pc);
        uint64_t s = (uint64_t)pc.QuadPart ^ ((uint64_t)GetCurrentProcessId() << 32) ^ (uint64_t)GetTickCount64();
        for (int i = 0; i < 32; i++) {
            s ^= s >> 12; s ^= s << 25; s ^= s >> 27;
            raw[i] = (uint8_t)((s * 2685821657736338717ULL) >> 56);
        }
    }
    static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    int pos = 0;
    for (int i = 0; i < 30; i += 3) {
        uint32_t v = ((uint32_t)raw[i] << 16) | ((uint32_t)raw[i + 1] << 8) | (uint32_t)raw[i + 2];
        out_buf[pos++] = (uint8_t)kB64[(v >> 18) & 63];
        out_buf[pos++] = (uint8_t)kB64[(v >> 12) & 63];
        out_buf[pos++] = (uint8_t)kB64[(v >> 6) & 63];
        out_buf[pos++] = (uint8_t)kB64[v & 63];
    }
    // Last 2 bytes (raw[30], raw[31]) -> 3 base64url chars (total 43)
    uint32_t tail = ((uint32_t)raw[30] << 16) | ((uint32_t)raw[31] << 8);
    out_buf[pos++] = (uint8_t)kB64[(tail >> 18) & 63];
    out_buf[pos++] = (uint8_t)kB64[(tail >> 12) & 63];
    out_buf[pos++] = (uint8_t)kB64[(tail >> 6) & 63];
    return pos;
}

    // ---------------------------------------------------------------------------
// 6. Kill-On-Close Child Process Helper (embedded Blood HTTP Gateway)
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

int32_t huiyu_shell_launch_with_env(
    const uint8_t *cmd_ptr, int32_t cmd_len,
    const uint8_t *env_key_ptr, int32_t env_key_len,
    const uint8_t *env_val_ptr, int32_t env_val_len
) {
    if (!cmd_ptr || cmd_len <= 0) return -1;
    wchar_t *wcmd = utf8_to_wide(cmd_ptr, cmd_len);
    if (!wcmd) return -2;

    wchar_t *wkey = (env_key_ptr && env_key_len > 0) ? utf8_to_wide(env_key_ptr, env_key_len) : NULL;
    wchar_t *wval = (env_val_ptr && env_val_len > 0) ? utf8_to_wide(env_val_ptr, env_val_len) : NULL;
    wchar_t prev_buf[256];
    DWORD prev_len = 0;
    int had_prev = 0;
    if (wkey && wval) {
        prev_len = GetEnvironmentVariableW(wkey, prev_buf, 256);
        had_prev = (prev_len > 0 && prev_len < 256) ? 1 : 0;
        SetEnvironmentVariableW(wkey, wval);
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);

    BOOL ok = CreateProcessW(
        NULL, wcmd, NULL, NULL, FALSE,
        CREATE_NO_WINDOW,
        NULL, NULL, &si, &pi
    );

    if (wkey && wval) {
        SetEnvironmentVariableW(wkey, had_prev ? prev_buf : NULL);
    }
    if (wval) free(wval);
    if (wkey) free(wkey);
    free(wcmd);

    if (!ok) return -3;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int32_t)pi.dwProcessId;
}

// ---------------------------------------------------------------------------
// 7. Phase B3 Production Win32 Extensions:
//    Zoom, DWM Mica/Dark Backdrop, Taskbar Progress, Global Hotkeys,
//    Windows Autostart Registry, Non-System Drive Suggestion, Clipboard Poll,
//    Power State, HMAC-SHA256 Gateway Health Proof, and Native Live2D Child Bridge.
// ---------------------------------------------------------------------------

uint64_t huiyu_shell_get_hwnd(uint64_t handle) {
    if (!handle) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    return (uint64_t)(uintptr_t)w->hwnd;
}

int32_t huiyu_shell_get_zoom(uint64_t handle, double *out_zoom) {
    if (!handle || !out_zoom) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (w->controller) {
        double z = 1.0;
        if (SUCCEEDED(w->controller->lpVtbl->ZoomFactor(w->controller, &z)) && z > 0.1) {
            *out_zoom = z;
            return 0;
        }
    }
    *out_zoom = (w->pending_zoom >= 0.5 && w->pending_zoom <= 3.0) ? w->pending_zoom : 1.0;
    return 0;
}

int32_t huiyu_shell_set_zoom(uint64_t handle, double zoom) {
    if (!handle || zoom < 0.5 || zoom > 3.0) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    w->pending_zoom = zoom;
    if (!w->controller) return 0;
    HRESULT hr = w->controller->lpVtbl->SetZoomFactor(w->controller, zoom);
    return SUCCEEDED(hr) ? 0 : -2;
}

// Returns: 1 = supported & mica active, 0 = supported & inactive, -1 = unsupported OS/error
int32_t huiyu_shell_set_backdrop(uint64_t handle, int32_t enable_mica, int32_t dark) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -1;

    int use_dark = dark ? 1 : 0;
    int corner = DWMWCP_ROUND;
    DwmSetWindowAttribute(w->hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &use_dark, sizeof(use_dark));
    DwmSetWindowAttribute(w->hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &corner, sizeof(corner));

    int backdrop = enable_mica ? DWMSBT_MAINWINDOW : DWMSBT_NONE;
    HRESULT hr = DwmSetWindowAttribute(w->hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop));
    if (FAILED(hr)) return -1;

    MARGINS m;
    w->mica_active = enable_mica ? 1 : 0;
    if (enable_mica) {
        m.cxLeftWidth = -1; m.cxRightWidth = -1; m.cyTopHeight = -1; m.cyBottomHeight = -1;
    } else {
        m.cxLeftWidth = 0; m.cxRightWidth = 0; m.cyTopHeight = 1; m.cyBottomHeight = 0;
    }
    DwmExtendFrameIntoClientArea(w->hwnd, &m);

    if (w->controller) {
        Wv2Controller *ctrl2 = NULL;
        if (SUCCEEDED(w->controller->lpVtbl->base.QueryInterface(w->controller, &kIidController2, (void **)&ctrl2)) && ctrl2) {
            Wv2Color bg;
            if (enable_mica) {
                bg.A = 0; bg.R = 0; bg.G = 0; bg.B = 0;
            } else if (dark) {
                bg.A = 255; bg.R = 16; bg.G = 20; bg.B = 31;
            } else {
                bg.A = 255; bg.R = 245; bg.G = 242; bg.B = 238;
            }
            ctrl2->lpVtbl->SetDefaultBackgroundColor(ctrl2, bg);
            ctrl2->lpVtbl->base.Release(ctrl2);
        }
    }
    return enable_mica ? 1 : 0;
}

int32_t huiyu_shell_set_taskbar_progress(uint64_t handle, int32_t active, int32_t permille) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -2;
    if (!w->taskbar) {
        ITaskbarList3 *tb = NULL;
        HRESULT hr = CoCreateInstance(&CLSID_TaskbarList, NULL, CLSCTX_INPROC_SERVER, &IID_ITaskbarList3, (void **)&tb);
        if (FAILED(hr) || !tb) return -3;
        if (FAILED(ITaskbarList3_HrInit(tb))) {
            ITaskbarList3_Release(tb);
            return -4;
        }
        w->taskbar = tb;
    }
    if (!active) {
        ITaskbarList3_SetProgressState(w->taskbar, w->hwnd, TBPF_NOPROGRESS);
        return 0;
    }
    if (permille < 0) {
        ITaskbarList3_SetProgressState(w->taskbar, w->hwnd, TBPF_INDETERMINATE);
        return 0;
    }
    if (permille > 1000) permille = 1000;
    ITaskbarList3_SetProgressState(w->taskbar, w->hwnd, TBPF_NORMAL);
    ITaskbarList3_SetProgressValue(w->taskbar, w->hwnd, (ULONGLONG)permille, 1000ULL);
    return 0;
}

int32_t huiyu_shell_register_hotkey(uint64_t handle, int32_t id, uint32_t mods, uint32_t vk) {
    if (!handle || vk == 0) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return 0;
    return RegisterHotKey(w->hwnd, id, mods | MOD_NOREPEAT, vk) ? 1 : 0;
}

int32_t huiyu_shell_unregister_hotkey(uint64_t handle, int32_t id) {
    if (!handle) return 0;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return 0;
    return UnregisterHotKey(w->hwnd, id) ? 1 : 0;
}

static const wchar_t *kRunRegSubkey = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
static const wchar_t *kRunValueName = L"HuiyuStudio";

int32_t huiyu_shell_autostart_get(void) {
    HKEY hkey = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunRegSubkey, 0, KEY_READ, &hkey) != ERROR_SUCCESS) {
        return 0;
    }
    DWORD type = 0, cb = 0;
    LONG rc = RegQueryValueExW(hkey, kRunValueName, NULL, &type, NULL, &cb);
    RegCloseKey(hkey);
    return (rc == ERROR_SUCCESS && (type == REG_SZ || type == REG_EXPAND_SZ) && cb > 2) ? 1 : 0;
}

int32_t huiyu_shell_autostart_set(int32_t enabled, const uint8_t *cmd_ptr, int32_t cmd_len) {
    HKEY hkey = NULL;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunRegSubkey, 0, KEY_SET_VALUE, &hkey) != ERROR_SUCCESS) {
        return -1;
    }
    LONG rc = ERROR_SUCCESS;
    if (enabled) {
        wchar_t exe_buf[MAX_PATH + 8];
        wchar_t *wval = NULL;
        if (cmd_ptr && cmd_len > 0) {
            wval = utf8_to_wide((const char *)cmd_ptr, (size_t)cmd_len);
        } else {
            wchar_t raw_exe[MAX_PATH];
            DWORD n = GetModuleFileNameW(NULL, raw_exe, MAX_PATH);
            if (n == 0 || n >= MAX_PATH) {
                RegCloseKey(hkey);
                return -2;
            }
            _snwprintf_s(exe_buf, MAX_PATH + 8, _TRUNCATE, L"\"%ls\"", raw_exe);
            wval = _wcsdup(exe_buf);
        }
        if (!wval) { RegCloseKey(hkey); return -3; }
        DWORD cb = (DWORD)((wcslen(wval) + 1) * sizeof(wchar_t));
        rc = RegSetValueExW(hkey, kRunValueName, 0, REG_SZ, (const BYTE *)wval, cb);
        free(wval);
    } else {
        rc = RegDeleteValueW(hkey, kRunValueName);
        if (rc == ERROR_FILE_NOT_FOUND) rc = ERROR_SUCCESS;
    }
    RegCloseKey(hkey);
    return (rc == ERROR_SUCCESS) ? 0 : -4;
}

int32_t huiyu_shell_suggest_workspace(uint8_t *out_path, int32_t out_cap, uint64_t *out_free_bytes) {
    if (!out_path || out_cap < 16) return 0;
    if (out_free_bytes) *out_free_bytes = 0;

    wchar_t sys_drive[8] = L"C:";
    GetEnvironmentVariableW(L"SystemDrive", sys_drive, 8);
    wchar_t sys_letter = (sys_drive[0] >= L'a' && sys_drive[0] <= L'z') ? (wchar_t)(sys_drive[0] - 32) : sys_drive[0];

    DWORD mask = GetLogicalDrives();
    wchar_t best_letter = 0;
    uint64_t best_free = 0;
    const uint64_t kMinFree = 20ULL * 1024ULL * 1024ULL * 1024ULL; // 20 GiB

    for (int i = 0; i < 26; i++) {
        if ((mask & (1u << i)) == 0) continue;
        wchar_t letter = (wchar_t)(L'A' + i);
        if (letter == sys_letter) continue;
        wchar_t root[4] = { letter, L':', L'\\', L'\0' };
        if (GetDriveTypeW(root) != DRIVE_FIXED) continue;
        ULARGE_INTEGER avail;
        avail.QuadPart = 0;
        if (GetDiskFreeSpaceExW(root, &avail, NULL, NULL)) {
            if (avail.QuadPart >= kMinFree && avail.QuadPart > best_free) {
                best_free = avail.QuadPart;
                best_letter = letter;
            }
        }
    }
    if (!best_letter) return 0;
    char cand[32];
    int n = snprintf(cand, sizeof(cand), "%c:\\HuiyuAI", (char)best_letter);
    if (n <= 0 || n > out_cap) return 0;
    memcpy(out_path, cand, (size_t)n);
    if (out_free_bytes) *out_free_bytes = best_free;
    return n;
}

int32_t huiyu_shell_on_battery(void) {
    SYSTEM_POWER_STATUS sps;
    if (!GetSystemPowerStatus(&sps)) return 0;
    return (sps.ACLineStatus == 0) ? 1 : 0;
}

uint32_t huiyu_shell_clipboard_seq(void) {
    return (uint32_t)GetClipboardSequenceNumber();
}

static int b64_encode_buf(const uint8_t *src, size_t src_len, uint8_t *dst, size_t dst_cap) {
    static const char T[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t need = ((src_len + 2) / 3) * 4;
    if (need > dst_cap) return -1;
    size_t o = 0;
    for (size_t i = 0; i < src_len; i += 3) {
        uint32_t v = ((uint32_t)src[i]) << 16;
        if (i + 1 < src_len) v |= ((uint32_t)src[i + 1]) << 8;
        if (i + 2 < src_len) v |= (uint32_t)src[i + 2];
        dst[o++] = (uint8_t)T[(v >> 18) & 63];
        dst[o++] = (uint8_t)T[(v >> 12) & 63];
        dst[o++] = (i + 1 < src_len) ? (uint8_t)T[(v >> 6) & 63] : '=';
        dst[o++] = (i + 2 < src_len) ? (uint8_t)T[v & 63] : '=';
    }
    return (int)o;
}

static int encode_dib_to_png_b64(const uint8_t *dib, size_t dib_len, uint8_t *out_buf, int32_t out_cap) {
    if (!dib || dib_len < 40) return -1;
    uint32_t hdr_size = 0;
    int32_t w = 0, h_signed = 0;
    uint16_t bpp = 0;
    uint32_t comp = 0;
    memcpy(&hdr_size, dib + 0, 4);
    memcpy(&w, dib + 4, 4);
    memcpy(&h_signed, dib + 8, 4);
    memcpy(&bpp, dib + 14, 2);
    memcpy(&comp, dib + 16, 4);
    uint32_t h = (h_signed < 0) ? (uint32_t)(-h_signed) : (uint32_t)h_signed;
    if (hdr_size < 40 || hdr_size > dib_len || w <= 0 || w > 4096 || h == 0 || h > 4096) return -1;
    if ((uint64_t)w * (uint64_t)h > 8500000ULL) return -1;
    if (bpp != 24 && bpp != 32) return -1;
    if (comp != 0 && comp != 3) return -1; // BI_RGB or BI_BITFIELDS

    size_t px_off = hdr_size + ((comp == 3 && hdr_size == 40) ? 12u : 0u);
    size_t row_stride = (((size_t)w * bpp + 31u) / 32u) * 4u;
    if (px_off + row_stride * h > dib_len) return -1;

    uint8_t *bgra = (uint8_t *)malloc((size_t)w * h * 4u);
    if (!bgra) return -1;
    int top_down = (h_signed < 0);
    for (uint32_t y = 0; y < h; y++) {
        uint32_t sy = top_down ? y : (h - 1u - y);
        const uint8_t *sr = dib + px_off + (size_t)sy * row_stride;
        uint8_t *dr = bgra + (size_t)y * (size_t)w * 4u;
        if (bpp == 32) {
            for (int32_t x = 0; x < w; x++) {
                dr[x * 4 + 0] = sr[x * 4 + 0];
                dr[x * 4 + 1] = sr[x * 4 + 1];
                dr[x * 4 + 2] = sr[x * 4 + 2];
                dr[x * 4 + 3] = 255;
            }
        } else {
            for (int32_t x = 0; x < w; x++) {
                dr[x * 4 + 0] = sr[x * 3 + 0];
                dr[x * 4 + 1] = sr[x * 3 + 1];
                dr[x * 4 + 2] = sr[x * 3 + 2];
                dr[x * 4 + 3] = 255;
            }
        }
    }

    IWICImagingFactory *wic = NULL;
    IStream *mem_stream = NULL;
    IWICBitmapEncoder *enc = NULL;
    IWICBitmapFrameEncode *frame = NULL;
    int out_len = -1;

    if (SUCCEEDED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory, (void **)&wic)) &&
        SUCCEEDED(CreateStreamOnHGlobal(NULL, TRUE, &mem_stream)) &&
        SUCCEEDED(IWICImagingFactory_CreateEncoder(wic, &GUID_ContainerFormatPng, NULL, &enc)) &&
        SUCCEEDED(IWICBitmapEncoder_Initialize(enc, mem_stream, WICBitmapEncoderNoCache)) &&
        SUCCEEDED(IWICBitmapEncoder_CreateNewFrame(enc, &frame, NULL)) &&
        SUCCEEDED(IWICBitmapFrameEncode_Initialize(frame, NULL)) &&
        SUCCEEDED(IWICBitmapFrameEncode_SetSize(frame, (UINT)w, (UINT)h))) {
        WICPixelFormatGUID pf = GUID_WICPixelFormat32bppBGRA;
        IWICBitmapFrameEncode_SetPixelFormat(frame, &pf);
        if (SUCCEEDED(IWICBitmapFrameEncode_WritePixels(frame, (UINT)h, (UINT)w * 4u, (UINT)((size_t)w * h * 4u), bgra)) &&
            SUCCEEDED(IWICBitmapFrameEncode_Commit(frame)) &&
            SUCCEEDED(IWICBitmapEncoder_Commit(enc))) {
            HGLOBAL hg = NULL;
            if (SUCCEEDED(GetHGlobalFromStream(mem_stream, &hg)) && hg) {
                STATSTG st;
                memset(&st, 0, sizeof(st));
                IStream_Stat(mem_stream, &st, STATFLAG_NONAME);
                size_t png_sz = (size_t)st.cbSize.QuadPart;
                if (png_sz > 0 && png_sz <= 3 * 1024 * 1024) {
                    void *ptr = GlobalLock(hg);
                    if (ptr) {
                        out_len = b64_encode_buf((const uint8_t *)ptr, png_sz, out_buf, (size_t)out_cap);
                        GlobalUnlock(hg);
                    }
                }
            }
        }
    }
    if (frame) IWICBitmapFrameEncode_Release(frame);
    if (enc) IWICBitmapEncoder_Release(enc);
    if (mem_stream) IStream_Release(mem_stream);
    if (wic) IWICImagingFactory_Release(wic);
    free(bgra);
    return out_len;
}

// Polls Windows clipboard if sequence changed, honoring Windows private/password-manager exclusion formats.
// Writes *out_kind: 0 = no change/ignored, 1 = text UTF-8, 2 = PNG base64. Returns byte length written.
int32_t huiyu_shell_clipboard_poll(
    uint32_t last_seq,
    uint32_t *out_new_seq,
    int32_t *out_kind,
    uint8_t *out_buf,
    int32_t out_cap
) {
    if (out_kind) *out_kind = 0;
    uint32_t seq = (uint32_t)GetClipboardSequenceNumber();
    if (out_new_seq) *out_new_seq = seq;
    if (!out_buf || out_cap <= 0 || (seq != 0 && seq == last_seq)) return 0;

    static UINT fmt_excl = 0, fmt_pw = 0, fmt_hist = 0, fmt_cloud = 0;
    if (!fmt_excl) {
        fmt_excl = RegisterClipboardFormatW(L"ExcludeClipboardContentFromMonitorProcessing");
        fmt_pw = RegisterClipboardFormatW(L"Clipboard Viewer Ignore");
        fmt_hist = RegisterClipboardFormatW(L"CanIncludeInClipboardHistory");
        fmt_cloud = RegisterClipboardFormatW(L"CanUploadToCloudClipboard");
    }

    if (!OpenClipboard(NULL)) return 0;

    int excluded = 0;
    if ((fmt_excl && IsClipboardFormatAvailable(fmt_excl)) ||
        (fmt_pw && IsClipboardFormatAvailable(fmt_pw))) {
        excluded = 1;
    }
    if (!excluded && fmt_hist && IsClipboardFormatAvailable(fmt_hist)) {
        HANDLE h = GetClipboardData(fmt_hist);
        if (h && GlobalSize(h) >= 4) {
            uint32_t *v = (uint32_t *)GlobalLock(h);
            if (v) { if (*v == 0) excluded = 1; GlobalUnlock(h); }
        }
    }
    if (!excluded && fmt_cloud && IsClipboardFormatAvailable(fmt_cloud)) {
        HANDLE h = GetClipboardData(fmt_cloud);
        if (h && GlobalSize(h) >= 4) {
            uint32_t *v = (uint32_t *)GlobalLock(h);
            if (v) { if (*v == 0) excluded = 1; GlobalUnlock(h); }
        }
    }
    if (excluded) {
        CloseClipboard();
        return 0;
    }

    // Prefer CF_DIB image first (matches watchers/clipboard.rs)
    if (IsClipboardFormatAvailable(CF_DIB)) {
        HANDLE h = GetClipboardData(CF_DIB);
        if (h) {
            size_t sz = GlobalSize(h);
            if (sz >= 40 && sz <= 32 * 1024 * 1024) {
                void *ptr = GlobalLock(h);
                uint8_t *copy = ptr ? (uint8_t *)malloc(sz) : NULL;
                if (copy) memcpy(copy, ptr, sz);
                if (ptr) GlobalUnlock(h);
                CloseClipboard();
                if (copy) {
                    int n = encode_dib_to_png_b64(copy, sz, out_buf, out_cap);
                    free(copy);
                    if (n > 0) {
                        if (out_kind) *out_kind = 2;
                        return (int32_t)n;
                    }
                }
                return 0;
            }
        }
    }

    if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
        HANDLE h = GetClipboardData(CF_UNICODETEXT);
        if (h) {
            size_t sz = GlobalSize(h);
            if (sz >= 2 && sz <= 4096) {
                const wchar_t *ws = (const wchar_t *)GlobalLock(h);
                if (ws) {
                    size_t wmax = sz / sizeof(wchar_t);
                    size_t wlen = 0;
                    while (wlen < wmax && ws[wlen] != L'\0') wlen++;
                    int u8_len = 0;
                    if (wlen >= 4 && wlen <= 400) {
                        u8_len = WideCharToMultiByte(CP_UTF8, 0, ws, (int)wlen, (char *)out_buf, out_cap, NULL, NULL);
                    }
                    GlobalUnlock(h);
                    CloseClipboard();
                    if (u8_len > 0) {
                        if (out_kind) *out_kind = 1;
                        return (int32_t)u8_len;
                    }
                    return 0;
                }
            }
        }
    }

    CloseClipboard();
    return 0;
}

int32_t huiyu_shell_random_hex64(uint8_t *out_buf, int32_t out_cap) {
    if (!out_buf || out_cap < 64) return -1;
    uint8_t raw[32];
    if (BCryptGenRandom(NULL, raw, sizeof(raw), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        return -2;
    }
    static const char kHex[] = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
        out_buf[i * 2] = (uint8_t)kHex[(raw[i] >> 4) & 0xF];
        out_buf[i * 2 + 1] = (uint8_t)kHex[raw[i] & 0xF];
    }
    return 64;
}

static int cng_hmac_sha256_hex(const uint8_t *key, size_t key_len, const uint8_t *msg, size_t msg_len, char out_hex[65]) {
    BCRYPT_ALG_HANDLE h_alg = NULL;
    BCRYPT_HASH_HANDLE h_hash = NULL;
    uint8_t digest[32];
    int ok = 0;
    if (BCryptOpenAlgorithmProvider(&h_alg, BCRYPT_SHA256_ALGORITHM, NULL, BCRYPT_ALG_HANDLE_HMAC_FLAG) == 0) {
        if (BCryptCreateHash(h_alg, &h_hash, NULL, 0, (PUCHAR)key, (ULONG)key_len, 0) == 0) {
            if (BCryptHashData(h_hash, (PUCHAR)msg, (ULONG)msg_len, 0) == 0 &&
                BCryptFinishHash(h_hash, digest, sizeof(digest), 0) == 0) {
                static const char kHex[] = "0123456789abcdef";
                for (int i = 0; i < 32; i++) {
                    out_hex[i * 2] = kHex[(digest[i] >> 4) & 0xF];
                    out_hex[i * 2 + 1] = kHex[digest[i] & 0xF];
                }
                out_hex[64] = '\0';
                ok = 1;
            }
            BCryptDestroyHash(h_hash);
        }
        BCryptCloseAlgorithmProvider(h_alg, 0);
    }
    return ok;
}

int32_t huiyu_shell_spawn_gateway_env(
    const uint8_t *cmd_ptr, int32_t cmd_len,
    const uint8_t *secret_ptr, int32_t secret_len,
    uint64_t *out_handle
) {
    wchar_t prev_buf[256];
    DWORD prev_len = 0;
    int set_secret = (secret_ptr && secret_len > 0);
    if (set_secret) {
        prev_len = GetEnvironmentVariableW(L"AICS_DESKTOP_GATEWAY_TOKEN", prev_buf, 256);
        wchar_t *wsec = utf8_to_wide((const char *)secret_ptr, (size_t)secret_len);
        if (wsec) {
            SetEnvironmentVariableW(L"AICS_DESKTOP_GATEWAY_TOKEN", wsec);
            free(wsec);
        }
    }
    int32_t pid = huiyu_shell_spawn_gateway(cmd_ptr, cmd_len, out_handle);
    if (set_secret) {
        SetEnvironmentVariableW(L"AICS_DESKTOP_GATEWAY_TOKEN", (prev_len > 0 && prev_len < 256) ? prev_buf : NULL);
    }
    return pid;
}

int32_t huiyu_shell_gateway_alive(uint64_t handle) {
    if (!handle) return 0;
    ChildGateway *cg = (ChildGateway *)(uintptr_t)handle;
    if (!cg->h_proc) return 0;
    return (WaitForSingleObject(cg->h_proc, 0) == WAIT_TIMEOUT) ? 1 : 0;
}

// Probes `GET http://127.0.0.1:<port>/api/health` with `X-AICS-Desktop-Challenge` and verifies
// RFC 2104 HMAC-SHA256 `desktopProof` when `secret_len > 0`.
// Returns: 1 = healthy & proof verified, 0 = unreachable/not-ready, -1 = proof mismatch (rogue listener).
int32_t huiyu_shell_probe_gateway_health(uint16_t port, const uint8_t *secret_ptr, int32_t secret_len) {
    if (port == 0) return 0;
    uint8_t chal_u8[65];
    if (huiyu_shell_random_hex64(chal_u8, 64) != 64) return 0;
    chal_u8[64] = '\0';

    char expected_mac[65] = { 0 };
    if (secret_ptr && secret_len > 0) {
        if (!cng_hmac_sha256_hex(secret_ptr, (size_t)secret_len, chal_u8, 64, expected_mac)) return 0;
    }

    HINTERNET h_sess = WinHttpOpen(L"HuiyuBloodShell/0.2", WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!h_sess) return 0;
    WinHttpSetTimeouts(h_sess, 250, 250, 250, 400);

    HINTERNET h_conn = WinHttpConnect(h_sess, L"127.0.0.1", (INTERNET_PORT)port, 0);
    if (!h_conn) { WinHttpCloseHandle(h_sess); return 0; }

    HINTERNET h_req = WinHttpOpenRequest(h_conn, L"GET", L"/api/health", NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0);
    if (!h_req) { WinHttpCloseHandle(h_conn); WinHttpCloseHandle(h_sess); return 0; }

    wchar_t hdr[160];
    wchar_t *wchal = utf8_to_wide((const char *)chal_u8, 64);
    if (wchal) {
        _snwprintf_s(hdr, 160, _TRUNCATE, L"X-AICS-Desktop-Challenge: %ls\r\n", wchal);
        WinHttpAddRequestHeaders(h_req, hdr, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD);
        free(wchal);
    }

    int32_t result = 0;
    if (WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(h_req, NULL)) {
        DWORD status = 0, st_sz = sizeof(status);
        WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, NULL, &status, &st_sz, NULL);
        if (status == 200) {
            char body[4096];
            size_t total = 0;
            DWORD avail = 0;
            while (WinHttpQueryDataAvailable(h_req, &avail) && avail > 0 && total + 1 < sizeof(body)) {
                DWORD want = (DWORD)((avail < sizeof(body) - 1 - total) ? avail : (sizeof(body) - 1 - total));
                DWORD got = 0;
                if (!WinHttpReadData(h_req, body + total, want, &got) || got == 0) break;
                total += got;
            }
            body[total] = '\0';
            if (strstr(body, "\"ok\":true") != NULL) {
                if (secret_ptr && secret_len > 0) {
                    const char *needle = "\"desktopProof\":\"";
                    const char *p = strstr(body, needle);
                    if (p) {
                        p += strlen(needle);
                        if (strlen(p) >= 64) {
                            unsigned char diff = 0;
                            for (int i = 0; i < 64; i++) diff |= (unsigned char)(p[i] ^ expected_mac[i]);
                            result = (diff == 0) ? 1 : -1;
                        } else {
                            result = -1;
                        }
                    } else {
                        result = -1;
                    }
                } else {
                    result = 1;
                }
            }
        }
    }

    WinHttpCloseHandle(h_req);
    WinHttpCloseHandle(h_conn);
    WinHttpCloseHandle(h_sess);
    return result;
}

typedef struct {
    uint16_t port;
    uint8_t secret[128];
    int32_t secret_len;
} AsyncHealthProbeJob;

static volatile LONG g_gw_probe_inflight = 0;
static volatile LONG g_gw_probe_ready = 0;
static volatile LONG g_gw_probe_result = 0;

static DWORD WINAPI async_gateway_probe_thread(LPVOID param) {
    AsyncHealthProbeJob *job = (AsyncHealthProbeJob *)param;
    int32_t rc = huiyu_shell_probe_gateway_health(job->port, job->secret_len > 0 ? job->secret : NULL, job->secret_len);
    free(job);
    InterlockedExchange(&g_gw_probe_result, (LONG)rc);
    InterlockedExchange(&g_gw_probe_ready, 1);
    InterlockedExchange(&g_gw_probe_inflight, 0);
    return 0;
}

// Non-blocking UI-thread gateway health probe.
// Returns: 1 = healthy & verified, 0 = unreachable, -1 = proof mismatch, -2 = probe still in flight.
int32_t huiyu_shell_probe_gateway_async(uint16_t port, const uint8_t *secret_ptr, int32_t secret_len) {
    if (port == 0) return 0;
    if (InterlockedExchange(&g_gw_probe_ready, 0) == 1) {
        return (int32_t)InterlockedCompareExchange(&g_gw_probe_result, 0, 0);
    }
    if (InterlockedCompareExchange(&g_gw_probe_inflight, 1, 0) == 0) {
        AsyncHealthProbeJob *job = (AsyncHealthProbeJob *)calloc(1, sizeof(AsyncHealthProbeJob));
        if (!job) {
            InterlockedExchange(&g_gw_probe_inflight, 0);
            return -2;
        }
        job->port = port;
        if (secret_ptr && secret_len > 0) {
            int32_t n = secret_len < 128 ? secret_len : 128;
            memcpy(job->secret, secret_ptr, (size_t)n);
            job->secret_len = n;
        }
        HANDLE h = CreateThread(NULL, 0, async_gateway_probe_thread, job, 0, NULL);
        if (h) {
            CloseHandle(h);
        } else {
            free(job);
            InterlockedExchange(&g_gw_probe_inflight, 0);
        }
    }
    return -2;
}

// ---------------------------------------------------------------------------
// 7b. Non-blocking UI-thread Async HTTP GET (used for background update check)
// ---------------------------------------------------------------------------

typedef struct {
    wchar_t *url;
    uint64_t max_bytes;
    int32_t allow_loopback;
    int32_t timeout_ms;
    volatile LONG done; // 0 = running, 1 = ok, -1 = error
    uint16_t status_code;
    char *body;
    size_t body_len;
    char error_msg[256];
} AsyncHttpGetJob;

static int is_loopback_host_wide(const wchar_t *host, DWORD len) {
    if (!host || len == 0) return 0;
    if (len == 9 && _wcsnicmp(host, L"127.0.0.1", 9) == 0) return 1;
    if (len == 9 && _wcsnicmp(host, L"localhost", 9) == 0) return 1;
    if (len == 3 && _wcsnicmp(host, L"::1", 3) == 0) return 1;
    if (len == 5 && _wcsnicmp(host, L"[::1]", 5) == 0) return 1;
    return 0;
}

static DWORD WINAPI async_http_get_thread(LPVOID param) {
    AsyncHttpGetJob *job = (AsyncHttpGetJob *)param;
    URL_COMPONENTSW uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host_buf[256];
    wchar_t path_buf[2048];
    uc.lpszHostName = host_buf;
    uc.dwHostNameLength = (DWORD)(sizeof(host_buf) / sizeof(wchar_t));
    uc.lpszUrlPath = path_buf;
    uc.dwUrlPathLength = (DWORD)(sizeof(path_buf) / sizeof(wchar_t));

    if (!WinHttpCrackUrl(job->url, 0, 0, &uc)) {
        snprintf(job->error_msg, sizeof(job->error_msg), "invalid update URL (err=%lu)", (unsigned long)GetLastError());
        MemoryBarrier();
        InterlockedExchange(&job->done, -1);
        return 0;
    }

    int is_https = (uc.nScheme == INTERNET_SCHEME_HTTPS);
    int is_http = (uc.nScheme == INTERNET_SCHEME_HTTP);
    if (!is_https && !(is_http && job->allow_loopback && is_loopback_host_wide(uc.lpszHostName, uc.dwHostNameLength))) {
        snprintf(job->error_msg, sizeof(job->error_msg), "disallowed non-HTTPS update URL");
        MemoryBarrier();
        InterlockedExchange(&job->done, -1);
        return 0;
    }

    int t_ms = job->timeout_ms > 0 ? job->timeout_ms : 10000;
    DWORD access_type = is_loopback_host_wide(uc.lpszHostName, uc.dwHostNameLength)
        ? WINHTTP_ACCESS_TYPE_NO_PROXY
        : WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY;
    HINTERNET h_sess = WinHttpOpen(
        L"Huiyu-AI-CG-Studio/0.2.6 (Blood-WinHTTP)",
        access_type,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (!h_sess && access_type == WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY) {
        h_sess = WinHttpOpen(
            L"Huiyu-AI-CG-Studio/0.2.6 (Blood-WinHTTP)",
            WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
            WINHTTP_NO_PROXY_NAME,
            WINHTTP_NO_PROXY_BYPASS,
            0
        );
    }
    if (!h_sess) {
        snprintf(job->error_msg, sizeof(job->error_msg), "WinHttpOpen failed (%lu)", (unsigned long)GetLastError());
        MemoryBarrier();
        InterlockedExchange(&job->done, -1);
        return 0;
    }

    DWORD protos = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2 | WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_3;
    if (!WinHttpSetOption(h_sess, WINHTTP_OPTION_SECURE_PROTOCOLS, &protos, sizeof(protos))) {
        protos = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2;
        WinHttpSetOption(h_sess, WINHTTP_OPTION_SECURE_PROTOCOLS, &protos, sizeof(protos));
    }
    WinHttpSetTimeouts(h_sess, t_ms, t_ms, t_ms, t_ms);

    HINTERNET h_conn = WinHttpConnect(h_sess, uc.lpszHostName, uc.nPort, 0);
    if (!h_conn) {
        snprintf(job->error_msg, sizeof(job->error_msg), "WinHttpConnect failed (%lu)", (unsigned long)GetLastError());
        WinHttpCloseHandle(h_sess);
        MemoryBarrier();
        InterlockedExchange(&job->done, -1);
        return 0;
    }

    LPCWSTR req_path = (uc.dwUrlPathLength > 0 && uc.lpszUrlPath[0] != L'\0') ? uc.lpszUrlPath : L"/";
    HINTERNET h_req = WinHttpOpenRequest(
        h_conn,
        L"GET",
        req_path,
        NULL,
        WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES,
        is_https ? WINHTTP_FLAG_SECURE : 0
    );
    if (!h_req) {
        snprintf(job->error_msg, sizeof(job->error_msg), "WinHttpOpenRequest failed (%lu)", (unsigned long)GetLastError());
        WinHttpCloseHandle(h_conn);
        WinHttpCloseHandle(h_sess);
        MemoryBarrier();
        InterlockedExchange(&job->done, -1);
        return 0;
    }

    WinHttpSetTimeouts(h_req, t_ms, t_ms, t_ms, t_ms);
    DWORD resp_ms = (DWORD)t_ms;
    WinHttpSetOption(h_req, WINHTTP_OPTION_RECEIVE_RESPONSE_TIMEOUT, &resp_ms, sizeof(resp_ms));
    DWORD redir = WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
    WinHttpSetOption(h_req, WINHTTP_OPTION_REDIRECT_POLICY, &redir, sizeof(redir));

    int ok = 0;
    if (WinHttpSendRequest(h_req, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(h_req, NULL)) {
        DWORD status = 0, st_sz = sizeof(status);
        WinHttpQueryHeaders(h_req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, NULL, &status, &st_sz, NULL);
        job->status_code = (uint16_t)status;

        size_t cap = 8192;
        size_t len = 0;
        size_t limit = (job->max_bytes > 0 && job->max_bytes <= 4 * 1024 * 1024) ? (size_t)job->max_bytes : 524288u;
        char *buf = (char *)malloc(cap + 1);
        if (buf) {
            ok = 1;
            DWORD avail = 0;
            while (WinHttpQueryDataAvailable(h_req, &avail) && avail > 0) {
                if (len + avail > limit) {
                    avail = (DWORD)(limit - len);
                    if (avail == 0) break;
                }
                if (len + avail + 1 > cap) {
                    size_t ncap = cap * 2;
                    while (ncap < len + avail + 1) ncap *= 2;
                    if (ncap > limit + 1) ncap = limit + 1;
                    char *nb = (char *)realloc(buf, ncap);
                    if (!nb) { ok = 0; break; }
                    buf = nb;
                    cap = ncap;
                }
                DWORD got = 0;
                if (!WinHttpReadData(h_req, buf + len, avail, &got)) {
                    ok = 0;
                    snprintf(job->error_msg, sizeof(job->error_msg), "WinHttpReadData failed (%lu)", (unsigned long)GetLastError());
                    break;
                }
                if (got == 0) break;
                len += got;
                if (len >= limit) break;
            }
            if (ok) {
                buf[len] = '\0';
                job->body = buf;
                job->body_len = len;
            } else {
                free(buf);
            }
        } else {
            snprintf(job->error_msg, sizeof(job->error_msg), "out of memory");
        }
    } else {
        DWORD err = GetLastError();
        if (err == ERROR_WINHTTP_TIMEOUT) {
            snprintf(job->error_msg, sizeof(job->error_msg), "request timed out");
        } else {
            snprintf(job->error_msg, sizeof(job->error_msg), "WinHTTP error %lu", (unsigned long)err);
        }
    }

    WinHttpCloseHandle(h_req);
    WinHttpCloseHandle(h_conn);
    WinHttpCloseHandle(h_sess);
    MemoryBarrier();
    InterlockedExchange(&job->done, ok ? 1 : -1);
    return 0;
}

int32_t huiyu_shell_http_get_async_start(
    const uint8_t *url_ptr, int32_t url_len,
    uint64_t max_bytes,
    int32_t allow_loopback,
    int32_t timeout_ms,
    uint64_t *out_handle
) {
    if (!url_ptr || url_len <= 0 || !out_handle) return -1;
    *out_handle = 0;
    wchar_t *wurl = utf8_to_wide((const char *)url_ptr, (size_t)url_len);
    if (!wurl) return -2;

    AsyncHttpGetJob *job = (AsyncHttpGetJob *)calloc(1, sizeof(AsyncHttpGetJob));
    if (!job) {
        free(wurl);
        return -3;
    }
    job->url = wurl;
    job->max_bytes = max_bytes;
    job->allow_loopback = allow_loopback;
    job->timeout_ms = timeout_ms;
    job->done = 0;

    HANDLE h = CreateThread(NULL, 0, async_http_get_thread, job, 0, NULL);
    if (!h) {
        free(job->url);
        free(job);
        return -4;
    }
    CloseHandle(h);
    *out_handle = (uint64_t)(uintptr_t)job;
    return 0;
}

// Non-blocking poll for `huiyu_shell_http_get_async_start`.
// Returns: 0 = still in flight, 1 = completed (job freed), -1 = failed (job freed), -2 = invalid handle.
int32_t huiyu_shell_http_get_async_poll(
    uint64_t handle,
    uint16_t *out_status,
    uint8_t *out_body, int32_t body_cap, int32_t *out_body_len,
    uint8_t *out_err, int32_t err_cap, int32_t *out_err_len
) {
    if (out_status) *out_status = 0;
    if (out_body_len) *out_body_len = 0;
    if (out_err_len) *out_err_len = 0;
    if (!handle) return -2;

    AsyncHttpGetJob *job = (AsyncHttpGetJob *)(uintptr_t)handle;
    LONG st = InterlockedCompareExchange(&job->done, 0, 0);
    if (st == 0) return 0;
    MemoryBarrier();

    if (st == 1) {
        if (out_status) *out_status = job->status_code;
        if (job->body && out_body && body_cap > 0) {
            size_t n = job->body_len;
            if (n > (size_t)body_cap) n = (size_t)body_cap;
            if (n > 0) memcpy(out_body, job->body, n);
            if (out_body_len) *out_body_len = (int32_t)n;
        }
        free(job->body);
        free(job->url);
        free(job);
        return 1;
    }

    if (out_err && err_cap > 0) {
        size_t n = strlen(job->error_msg);
        if (n > (size_t)err_cap) n = (size_t)err_cap;
        if (n > 0) memcpy(out_err, job->error_msg, n);
        if (out_err_len) *out_err_len = (int32_t)n;
    }
    free(job->body);
    free(job->url);
    free(job);
    return -1;
}

// ---------------------------------------------------------------------------
// 8. Native Cubism Live2D Child Process Bridge (`huiyu-live2d-renderer.exe`)
// ---------------------------------------------------------------------------

#define L2D_EV_CAP 32

typedef struct {
    char *name;
    char *payload;
} L2dEvent;

typedef struct {
    volatile LONG refcount;
    HANDLE h_job;
    HANDLE h_proc;
    HANDLE h_stdin_wr;
    HANDLE h_stdout_rd;
    HANDLE h_thread;
    CRITICAL_SECTION cs;
    CONDITION_VARIABLE cv;
    int alive;
    int stop_req;
    uint64_t wait_id;
    int reply_ready;
    char *reply_json;
    L2dEvent evs[L2D_EV_CAP];
    int ev_head;
    int ev_tail;
} L2dChild;

static void l2d_child_release(L2dChild *c) {
    if (!c) return;
    if (InterlockedDecrement(&c->refcount) != 0) return;
    if (c->h_stdout_rd) {
        CloseHandle(c->h_stdout_rd);
        c->h_stdout_rd = NULL;
    }
    if (c->h_proc) {
        CloseHandle(c->h_proc);
        c->h_proc = NULL;
    }
    while (c->ev_head != c->ev_tail) {
        free(c->evs[c->ev_head].name);
        free(c->evs[c->ev_head].payload);
        c->ev_head = (c->ev_head + 1) % L2D_EV_CAP;
    }
    free(c->reply_json);
    DeleteCriticalSection(&c->cs);
    free(c);
}

static void l2d_push_event_locked(L2dChild *c, char *name_owned, char *payload_owned) {
    int next = (c->ev_tail + 1) % L2D_EV_CAP;
    if (next == c->ev_head) {
        free(name_owned);
        free(payload_owned);
        return;
    }
    c->evs[c->ev_tail].name = name_owned;
    c->evs[c->ev_tail].payload = payload_owned;
    c->ev_tail = next;
}

static const char *find_json_key_val(const char *s, const char *key_quoted) {
    const char *p = strstr(s, key_quoted);
    if (!p) return NULL;
    p += strlen(key_quoted);
    while (*p == ' ' || *p == ':' || *p == '\t') p++;
    return p;
}

static char *extract_json_str_dup(const char *p) {
    if (!p || *p != '"') return _strdup("");
    p++;
    const char *start = p;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) p += 2;
        else p++;
    }
    size_t n = (size_t)(p - start);
    char *out = (char *)malloc(n + 1);
    if (!out) return NULL;
    memcpy(out, start, n);
    out[n] = '\0';
    return out;
}

static DWORD WINAPI l2d_reader_thread(LPVOID param) {
    L2dChild *c = (L2dChild *)param;
    size_t cap = 65536;
    char *buf = (char *)malloc(cap);
    size_t len = 0;
    if (!buf) {
        EnterCriticalSection(&c->cs);
        c->alive = 0;
        WakeAllConditionVariable(&c->cv);
        LeaveCriticalSection(&c->cs);
        l2d_child_release(c);
        return 0;
    }

    char chunk[4096];
    DWORD got = 0;
    while (ReadFile(c->h_stdout_rd, chunk, sizeof(chunk), &got, NULL) && got > 0) {
        if (len + got + 1 > cap) {
            size_t ncap = (len + got + 1) * 2;
            char *nb = (char *)realloc(buf, ncap);
            if (!nb) break;
            buf = nb;
            cap = ncap;
        }
        memcpy(buf + len, chunk, got);
        len += got;
        buf[len] = '\0';

        char *nl = NULL;
        size_t pos = 0;
        while ((nl = strchr(buf + pos, '\n')) != NULL) {
            *nl = '\0';
            char *line = buf + pos;
            size_t lsz = (size_t)(nl - line);
            if (lsz > 0 && line[lsz - 1] == '\r') line[--lsz] = '\0';
            pos = (size_t)(nl - buf) + 1;
            if (lsz == 0) continue;

            if (strstr(line, "\"type\":\"reply\"") != NULL) {
                const char *idp = find_json_key_val(line, "\"id\"");
                uint64_t rid = idp ? _strtoui64(idp, NULL, 10) : 0;
                EnterCriticalSection(&c->cs);
                if (c->wait_id == rid) {
                    free(c->reply_json);
                    c->reply_json = _strdup(line);
                    c->reply_ready = 1;
                    WakeAllConditionVariable(&c->cv);
                }
                LeaveCriticalSection(&c->cs);
            } else if (strstr(line, "\"type\":\"event\"") != NULL) {
                const char *np = find_json_key_val(line, "\"name\"");
                const char *pp = find_json_key_val(line, "\"payload\"");
                char *ev_name = extract_json_str_dup(np);
                char *ev_pay = NULL;
                if (pp) {
                    size_t plen = strlen(pp);
                    while (plen > 0 && (pp[plen - 1] == ' ' || pp[plen - 1] == '}')) {
                        if (pp[plen - 1] == '}') { plen--; break; }
                        plen--;
                    }
                    ev_pay = (char *)malloc(plen + 1);
                    if (ev_pay) { memcpy(ev_pay, pp, plen); ev_pay[plen] = '\0'; }
                }
                EnterCriticalSection(&c->cs);
                l2d_push_event_locked(c, ev_name ? ev_name : _strdup("aics:live2d:stopped"), ev_pay ? ev_pay : _strdup("{}"));
                LeaveCriticalSection(&c->cs);
            }
        }
        if (pos > 0) {
            size_t rem = len - pos;
            if (rem > 0) memmove(buf, buf + pos, rem);
            len = rem;
            buf[len] = '\0';
        }
    }

    free(buf);
    EnterCriticalSection(&c->cs);
    c->alive = 0;
    if (!c->stop_req) {
        l2d_push_event_locked(c, _strdup("aics:live2d:stopped"), _strdup("{\"reason\":\"renderer_process_exited\"}"));
    }
    WakeAllConditionVariable(&c->cv);
    LeaveCriticalSection(&c->cs);
    l2d_child_release(c);
    return 0;
}

int32_t huiyu_shell_l2d_start(const uint8_t *exe_ptr, int32_t exe_len, uint64_t *out_handle) {
    if (!exe_ptr || exe_len <= 0 || !out_handle) return -1;
    *out_handle = 0;
    wchar_t *wexe = utf8_to_wide((const char *)exe_ptr, (size_t)exe_len);
    if (!wexe) return -2;

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE in_rd = NULL, in_wr = NULL, out_rd = NULL, out_wr = NULL;
    if (!CreatePipe(&in_rd, &in_wr, &sa, 0) || !CreatePipe(&out_rd, &out_wr, &sa, 0)) {
        if (in_rd) CloseHandle(in_rd); if (in_wr) CloseHandle(in_wr);
        if (out_rd) CloseHandle(out_rd); if (out_wr) CloseHandle(out_wr);
        free(wexe);
        return -3;
    }
    SetHandleInformation(in_wr, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_rd, HANDLE_FLAG_INHERIT, 0);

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
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_rd;
    si.hStdOutput = out_wr;
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    BOOL ok = CreateProcessW(wexe, NULL, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &si, &pi);
    CloseHandle(in_rd);
    CloseHandle(out_wr);
    free(wexe);

    if (!ok) {
        CloseHandle(in_wr);
        CloseHandle(out_rd);
        if (h_job) CloseHandle(h_job);
        return -4;
    }

    if (h_job) AssignProcessToJobObject(h_job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    L2dChild *c = (L2dChild *)calloc(1, sizeof(L2dChild));
    if (!c) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        CloseHandle(in_wr);
        CloseHandle(out_rd);
        if (h_job) CloseHandle(h_job);
        return -5;
    }
    c->refcount = 1;
    c->h_job = h_job;
    c->h_proc = pi.hProcess;
    c->h_stdin_wr = in_wr;
    c->h_stdout_rd = out_rd;
    c->alive = 1;
    InitializeCriticalSection(&c->cs);
    InitializeConditionVariable(&c->cv);
    InterlockedIncrement(&c->refcount);
    c->h_thread = CreateThread(NULL, 0, l2d_reader_thread, c, 0, NULL);
    if (!c->h_thread) {
        InterlockedDecrement(&c->refcount);
    }

    *out_handle = (uint64_t)(uintptr_t)c;
    return (int32_t)pi.dwProcessId;
}

int32_t huiyu_shell_l2d_call(
    uint64_t handle,
    uint64_t req_id,
    const uint8_t *cmd_json_ptr, int32_t cmd_json_len,
    uint8_t *out_reply, int32_t out_cap
) {
    if (!handle || !cmd_json_ptr || cmd_json_len <= 0 || !out_reply || out_cap <= 0) return -1;
    L2dChild *c = (L2dChild *)(uintptr_t)handle;

    EnterCriticalSection(&c->cs);
    if (!c->alive) {
        LeaveCriticalSection(&c->cs);
        return -2;
    }
    c->wait_id = req_id;
    c->reply_ready = 0;
    free(c->reply_json);
    c->reply_json = NULL;
    LeaveCriticalSection(&c->cs);

    size_t line_cap = (size_t)cmd_json_len + 64;
    char *line = (char *)malloc(line_cap);
    if (!line) return -3;
    int pre = snprintf(line, line_cap, "{\"id\":%llu,\"command\":", (unsigned long long)req_id);
    memcpy(line + pre, cmd_json_ptr, (size_t)cmd_json_len);
    line[pre + cmd_json_len] = '}';
    line[pre + cmd_json_len + 1] = '\n';
    DWORD total = (DWORD)(pre + cmd_json_len + 2);
    DWORD written = 0;
    BOOL wok = WriteFile(c->h_stdin_wr, line, total, &written, NULL);
    free(line);
    if (!wok || written != total) return -4;

    EnterCriticalSection(&c->cs);
    ULONGLONG deadline = GetTickCount64() + 15000ULL;
    while (!c->reply_ready && c->alive) {
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) break;
        SleepConditionVariableCS(&c->cv, &c->cs, (DWORD)(deadline - now));
    }
    int32_t res = -5;
    if (c->reply_ready && c->reply_json) {
        size_t n = strlen(c->reply_json);
        if (n > (size_t)out_cap) n = (size_t)out_cap;
        memcpy(out_reply, c->reply_json, n);
        res = (int32_t)n;
    }
    c->wait_id = 0;
    LeaveCriticalSection(&c->cs);
    return res;
}

int32_t huiyu_shell_l2d_poll_event(
    uint64_t handle,
    uint8_t *out_name, int32_t name_cap, int32_t *out_name_len,
    uint8_t *out_pay, int32_t pay_cap, int32_t *out_pay_len
) {
    if (out_name_len) *out_name_len = 0;
    if (out_pay_len) *out_pay_len = 0;
    if (!handle) return 0;
    L2dChild *c = (L2dChild *)(uintptr_t)handle;

    EnterCriticalSection(&c->cs);
    if (c->ev_head == c->ev_tail) {
        LeaveCriticalSection(&c->cs);
        return 0;
    }
    L2dEvent ev = c->evs[c->ev_head];
    c->ev_head = (c->ev_head + 1) % L2D_EV_CAP;
    LeaveCriticalSection(&c->cs);

    if (ev.name && out_name && name_cap > 0) {
        size_t n = strlen(ev.name);
        if (n > (size_t)name_cap) n = (size_t)name_cap;
        memcpy(out_name, ev.name, n);
        if (out_name_len) *out_name_len = (int32_t)n;
    }
    if (ev.payload && out_pay && pay_cap > 0) {
        size_t n = strlen(ev.payload);
        if (n > (size_t)pay_cap) n = (size_t)pay_cap;
        memcpy(out_pay, ev.payload, n);
        if (out_pay_len) *out_pay_len = (int32_t)n;
    }
    free(ev.name);
    free(ev.payload);
    return 1;
}

int32_t huiyu_shell_l2d_alive(uint64_t handle) {
    if (!handle) return 0;
    L2dChild *c = (L2dChild *)(uintptr_t)handle;
    EnterCriticalSection(&c->cs);
    int a = c->alive;
    LeaveCriticalSection(&c->cs);
    return a;
}

void huiyu_shell_l2d_stop(uint64_t handle) {
    if (!handle) return;
    L2dChild *c = (L2dChild *)(uintptr_t)handle;
    EnterCriticalSection(&c->cs);
    c->stop_req = 1;
    LeaveCriticalSection(&c->cs);
    if (c->h_stdin_wr) {
        const char *bye = "{\"id\":999999,\"command\":{\"type\":\"shutdown\"}}\n";
        DWORD w = 0;
        WriteFile(c->h_stdin_wr, bye, (DWORD)strlen(bye), &w, NULL);
        CloseHandle(c->h_stdin_wr);
        c->h_stdin_wr = NULL;
    }
    if (c->h_proc) {
        if (WaitForSingleObject(c->h_proc, 1200) != WAIT_OBJECT_0) {
            TerminateProcess(c->h_proc, 1);
            WaitForSingleObject(c->h_proc, 500);
        }
    }
    if (c->h_job) {
        CloseHandle(c->h_job);
        c->h_job = NULL;
    }
    if (c->h_stdout_rd) {
        CancelIoEx(c->h_stdout_rd, NULL);
    }
    if (c->h_thread) {
        DWORD w = WaitForSingleObject(c->h_thread, 3000);
        CloseHandle(c->h_thread);
        c->h_thread = NULL;
        if (w == WAIT_TIMEOUT && c->h_stdout_rd) {
            CancelIoEx(c->h_stdout_rd, NULL);
        }
    }
    // Release caller's reference; if reader thread timed out, it safely tears down L2dChild on exit.
    l2d_child_release(c);
}

// ---------------------------------------------------------------------------
// 9. Companion Window Per-Pixel Alpha Mask & Interactive Region Click-Through
// ---------------------------------------------------------------------------

int32_t huiyu_shell_set_interactive_regions(
    uint64_t handle,
    const int32_t *rects_i32_4n,
    int32_t count,
    int32_t lock
) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    w->interactive_lock = lock ? 1 : 0;
    int n = (count < 0) ? 0 : (count > 64 ? 64 : count);
    w->interactive_count = n;
    if (n > 0 && rects_i32_4n) {
        memcpy(w->interactive_rects, rects_i32_4n, (size_t)n * 4u * sizeof(int32_t));
    }
    return 0;
}

int32_t huiyu_shell_set_static_mask(
    uint64_t handle,
    int32_t rx, int32_t ry, int32_t rw, int32_t rh,
    int32_t mw, int32_t mh,
    const uint8_t *alpha_ptr, int32_t alpha_len
) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    free(w->static_alpha);
    w->static_alpha = NULL;
    w->static_len = 0;
    w->static_rx = rx; w->static_ry = ry; w->static_rw = rw; w->static_rh = rh;
    w->static_mw = mw; w->static_mh = mh;
    if (alpha_ptr && alpha_len > 0 && mw > 0 && mh > 0 && (size_t)alpha_len == (size_t)mw * (size_t)mh && alpha_len <= 1048576) {
        w->static_alpha = (uint8_t *)malloc((size_t)alpha_len);
        if (w->static_alpha) {
            memcpy(w->static_alpha, alpha_ptr, (size_t)alpha_len);
            w->static_len = (size_t)alpha_len;
        }
    }
    return 0;
}

int32_t huiyu_shell_set_live2d_mask_b64(
    uint64_t handle,
    int32_t rx, int32_t ry, int32_t rw, int32_t rh,
    int32_t mw, int32_t mh,
    const uint8_t *b64_ptr, int32_t b64_len
) {
    if (!handle) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    free(w->l2d_bits);
    w->l2d_bits = NULL;
    w->l2d_len = 0;
    w->l2d_rx = rx; w->l2d_ry = ry; w->l2d_rw = rw; w->l2d_rh = rh;
    w->l2d_mw = mw; w->l2d_mh = mh;
    if (!b64_ptr || b64_len <= 0 || mw <= 0 || mh <= 0) return 0;

    size_t want_bytes = ((size_t)mw * (size_t)mh + 7u) / 8u;
    if (want_bytes == 0 || want_bytes > 131072u) return -2;
    uint8_t *raw = (uint8_t *)calloc(want_bytes, 1);
    if (!raw) return -3;
    size_t out_n = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (int32_t i = 0; i < b64_len && out_n < want_bytes; i++) {
        int v = b64_dec_val(b64_ptr[i]);
        if (v < 0) continue;
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            raw[out_n++] = (uint8_t)((acc >> bits) & 0xFFu);
        }
    }
    if (out_n == want_bytes) {
        w->l2d_bits = raw;
        w->l2d_len = out_n;
        return 0;
    }
    free(raw);
    return -4;
}

static int eval_companion_hit_local(const ShellWindow *w, int lx, int ly) {
    if (w->interactive_lock) return 1;
    for (int i = 0; i < w->interactive_count; i++) {
        int rx = w->interactive_rects[i * 4 + 0];
        int ry = w->interactive_rects[i * 4 + 1];
        int rw = w->interactive_rects[i * 4 + 2];
        int rh = w->interactive_rects[i * 4 + 3];
        if (rw > 0 && rh > 0 && lx >= rx && lx < rx + rw && ly >= ry && ly < ry + rh) {
            return 1;
        }
    }
    int has_any_mask = (w->static_alpha != NULL) || (w->l2d_bits != NULL);
    if (!has_any_mask) {
        return (w->interactive_count == 0) ? 1 : 0;
    }
    // Check 3x3 neighborhood in static alpha mask (exact parity with alpha_mask.rs::AlphaMaskSnapshot::hit)
    if (w->static_alpha && w->static_rw > 0 && w->static_rh > 0 && w->static_mw > 0 && w->static_mh > 0) {
        if (lx >= w->static_rx && lx < w->static_rx + w->static_rw &&
            ly >= w->static_ry && ly < w->static_ry + w->static_rh) {
            int col = (int)(((int64_t)(lx - w->static_rx) * w->static_mw) / w->static_rw);
            int row = (int)(((int64_t)(ly - w->static_ry) * w->static_mh) / w->static_rh);
            int r0 = (row > 0) ? row - 1 : 0;
            int r1 = (row + 1 < w->static_mh) ? row + 1 : w->static_mh - 1;
            int c0 = (col > 0) ? col - 1 : 0;
            int c1 = (col + 1 < w->static_mw) ? col + 1 : w->static_mw - 1;
            for (int r = r0; r <= r1; r++) {
                for (int c = c0; c <= c1; c++) {
                    size_t idx = (size_t)r * (size_t)w->static_mw + (size_t)c;
                    if (idx < w->static_len && w->static_alpha[idx] > 16u) return 1;
                }
            }
        }
    }
    // Check 3x3 neighborhood in Live2D 1-bit alpha mask
    if (w->l2d_bits && w->l2d_rw > 0 && w->l2d_rh > 0 && w->l2d_mw > 0 && w->l2d_mh > 0) {
        if (lx >= w->l2d_rx && lx < w->l2d_rx + w->l2d_rw &&
            ly >= w->l2d_ry && ly < w->l2d_ry + w->l2d_rh) {
            int col = (int)(((int64_t)(lx - w->l2d_rx) * w->l2d_mw) / w->l2d_rw);
            int row = (int)(((int64_t)(ly - w->l2d_ry) * w->l2d_mh) / w->l2d_rh);
            int r0 = (row > 0) ? row - 1 : 0;
            int r1 = (row + 1 < w->l2d_mh) ? row + 1 : w->l2d_mh - 1;
            int c0 = (col > 0) ? col - 1 : 0;
            int c1 = (col + 1 < w->l2d_mw) ? col + 1 : w->l2d_mw - 1;
            for (int r = r0; r <= r1; r++) {
                for (int c = c0; c <= c1; c++) {
                    size_t bit_idx = (size_t)r * (size_t)w->l2d_mw + (size_t)c;
                    size_t bi = bit_idx >> 3u;
                    if (bi < w->l2d_len && (w->l2d_bits[bi] & (uint8_t)(1u << (bit_idx & 7u))) != 0) {
                        return 1;
                    }
                }
            }
        }
    }
    return 0;
}

// Polls cursor vs companion window, dynamically updates WS_EX_TRANSPARENT, and writes:
// out_i32_8 = [cursor_x, cursor_y, in_window, bounds_x, bounds_y, bounds_w, bounds_h, is_hit]
int32_t huiyu_shell_poll_companion_cursor(uint64_t handle, int32_t *out_i32_8) {
    if (!handle || !out_i32_8) return -1;
    ShellWindow *w = (ShellWindow *)(uintptr_t)handle;
    if (!w->hwnd || !IsWindow(w->hwnd)) return -2;
    POINT pt;
    RECT rc;
    if (!GetCursorPos(&pt) || !GetWindowRect(w->hwnd, &rc)) return -3;
    int bw = (int)(rc.right - rc.left);
    int bh = (int)(rc.bottom - rc.top);
    int lx = (int)(pt.x - rc.left);
    int ly = (int)(pt.y - rc.top);
    int in_win = (lx >= 0 && lx < bw && ly >= 0 && ly < bh) ? 1 : 0;
    int is_hit = in_win ? eval_companion_hit_local(w, lx, ly) : 0;

    int want_trans = w->ignore_mouse ? 1 : ((in_win && !is_hit) ? 1 : 0);
    if (want_trans != w->effective_transparent) {
        w->effective_transparent = want_trans;
        LONG_PTR ex = GetWindowLongPtrW(w->hwnd, GWL_EXSTYLE);
        if (want_trans) {
            ex |= (WS_EX_LAYERED | WS_EX_TRANSPARENT);
        } else {
            ex &= ~WS_EX_TRANSPARENT;
        }
        SetWindowLongPtrW(w->hwnd, GWL_EXSTYLE, ex);
    }

    out_i32_8[0] = (int32_t)pt.x;
    out_i32_8[1] = (int32_t)pt.y;
    out_i32_8[2] = in_win;
    out_i32_8[3] = (int32_t)rc.left;
    out_i32_8[4] = (int32_t)rc.top;
    out_i32_8[5] = bw;
    out_i32_8[6] = bh;
    out_i32_8[7] = is_hit;
    return 0;
}
