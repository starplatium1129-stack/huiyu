// huiyu-desktop-shell v0.2: Production Win32 + WebView2 COM C ABI shim for Blood.
// - Zero Rust, zero Tauri, zero C++ ATL/WIL, zero static WebView2 .lib dependency.
// - Per-Monitor-V2 HiDPI, single-instance mutex, Kill-On-Close Job Object child gateway.
// - System tray (`Shell_NotifyIconW` + native Win32 context menu + balloon notifications).
// - Transparent always-on-top borderless companion window (`WS_POPUP`, `DwmExtendFrameIntoClientArea`,
//   `ICoreWebView2Controller2::SetDefaultBackgroundColor({0,0,0,0})`, `WS_EX_TRANSPARENT` click-through,
//   `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`).
// - Native Windows file/folder picker (`IFileOpenDialog` COM) + `ShellExecuteW`.
// - Window geometry get/set & close-to-tray behavior.

#define WIN32_LEAN_AND_MEAN
#define COBJMACROS
#include <windows.h>
#include <objbase.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <dwmapi.h>
#include <psapi.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif

#define WM_HUIYU_TRAY (WM_APP + 101)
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

#define SHELL_QUEUE_CAP 64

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
    int close_to_tray;
    int tray_added;
    int always_on_top;
    int ignore_mouse;
    int capture_excluded;
    int quit_on_destroy;
    UINT dpi;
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

    // Enable fully transparent WebView2 surface for companion window
    if (w->is_companion) {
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
    controller->lpVtbl->SetIsVisible(controller, TRUE);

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

static void show_tray_context_menu(ShellWindow *w) {
    if (!w || !w->hwnd) return;
    HMENU menu = CreatePopupMenu();
    if (!menu) return;
    AppendMenuW(menu, MF_STRING, TRAY_CMD_OPEN_ATELIER, L"\x6253\x5F00\x4E3B\x753B\x5BA4 (Atelier)");
    AppendMenuW(menu, MF_STRING, TRAY_CMD_TOGGLE_COMPANION, L"\x663E\x793A/\x9690\x85CF\x684C\x5BA0 (Companion)");
    AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
    AppendMenuW(menu, MF_STRING, TRAY_CMD_QUIT, L"\x9000\x51FA\x7ED8\x9047 (Quit)");

    POINT pt;
    GetCursorPos(&pt);
    SetForegroundWindow(w->hwnd);
    UINT cmd = (UINT)TrackPopupMenu(
        menu,
        TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD,
        pt.x, pt.y, 0, w->hwnd, NULL
    );
    DestroyMenu(menu);
    if (cmd == TRAY_CMD_OPEN_ATELIER) {
        queue_push(w, 6, _strdup("tray"), _strdup("open_atelier"));
    } else if (cmd == TRAY_CMD_TOGGLE_COMPANION) {
        queue_push(w, 6, _strdup("tray"), _strdup("toggle_companion"));
    } else if (cmd == TRAY_CMD_QUIT) {
        queue_push(w, 6, _strdup("tray"), _strdup("quit"));
    }
}

static const wchar_t *kWindowClass = L"HuiyuBloodWebView2ShellClass";
static int g_class_registered = 0;

static LRESULT CALLBACK shell_wnd_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    ShellWindow *w = (ShellWindow *)GetWindowLongPtrW(hwnd, GWLP_USERDATA);
    switch (msg) {
        case WM_NCCALCSIZE:
            if (w && !w->is_companion && wp == TRUE) {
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
            if (w && !w->is_companion) {
                MARGINS m = { 0, 0, 1, 0 };
                DwmExtendFrameIntoClientArea(hwnd, &m);
            }
            return DefWindowProcW(hwnd, msg, wp, lp);
        case WM_NCHITTEST:
            if (w && !w->is_companion && !IsZoomed(hwnd)) {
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
            return 0;
        }
        case WM_HUIYU_TRAY: {
            UINT ev = LOWORD(lp);
            if (ev == WM_LBUTTONUP || ev == WM_LBUTTONDBLCLK) {
                if (w) queue_push(w, 6, _strdup("tray"), _strdup("open_atelier"));
            } else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU) {
                show_tray_context_menu(w);
            }
            return 0;
        }
        case WM_CLOSE:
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
    w->close_to_tray = (flags & 16u) != 0u ? 1 : 0;
    w->always_on_top = w->is_companion;
    w->quit_on_destroy = w->is_companion ? 0 : 1;

    if ((flags & 2u) != 0u) {
        w->single_instance_mutex = CreateMutexW(NULL, TRUE, L"Local\\HuiyuBloodDesktopShell_SingleInstance");
        if (w->single_instance_mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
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

    int win_w = width > 200 ? width : (w->is_companion ? 460 : 1280);
    int win_h = height > 150 ? height : (w->is_companion ? 680 : 820);
    int win_x = (x > -16000 && x < 16000) ? x : CW_USEDEFAULT;
    int win_y = (y > -16000 && y < 16000) ? y : CW_USEDEFAULT;

    DWORD style = w->is_companion ? (WS_POPUP | WS_CLIPCHILDREN) : WS_OVERLAPPEDWINDOW;
    DWORD ex_style = w->is_companion ? (WS_EX_TOPMOST | WS_EX_TOOLWINDOW) : 0;

    w->hwnd = CreateWindowExW(
        ex_style,
        kWindowClass,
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

    // Apply sibling icon.ico to titlebar, taskbar, Alt+Tab, and system tray when present
    HICON h_icon_big = load_sibling_app_icon(48);
    HICON h_icon_small = load_sibling_app_icon(16);
    if (h_icon_big) SendMessageW(w->hwnd, WM_SETICON, ICON_BIG, (LPARAM)h_icon_big);
    if (h_icon_small) SendMessageW(w->hwnd, WM_SETICON, ICON_SMALL, (LPARAM)h_icon_small);

    if (w->is_companion) {
        MARGINS margins = { -1, -1, -1, -1 };
        DwmExtendFrameIntoClientArea(w->hwnd, &margins);
    } else {
        // Frameless main window: removes native Windows titlebar while retaining Win11 shadow/rounded corners/Aero Snap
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
        nid.hIcon = h_icon_small ? h_icon_small : (h_icon_big ? h_icon_big : LoadIconW(NULL, MAKEINTRESOURCEW(32512)));
        wcsncpy_s(nid.szTip, sizeof(nid.szTip) / sizeof(wchar_t), L"\x7ED8\x9047 \x00B7 HUIYU (Blood)", _TRUNCATE);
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
            w->ignore_mouse = arg ? 1 : 0;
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
                nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                nid.uCallbackMessage = WM_HUIYU_TRAY;
                nid.hIcon = LoadIconW(NULL, MAKEINTRESOURCEW(32512));
                wcsncpy_s(nid.szTip, sizeof(nid.szTip) / sizeof(wchar_t), L"\x7ED8\x9047 \x00B7 HUIYU (Blood Shell)", _TRUNCATE);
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
    if (w->single_instance_mutex) {
        CloseHandle(w->single_instance_mutex);
        w->single_instance_mutex = NULL;
    }
    free(w);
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
        0,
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
