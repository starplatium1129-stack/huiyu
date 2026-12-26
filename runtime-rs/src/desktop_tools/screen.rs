use super::{Error, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{RgbImage, codecs::jpeg::JpegEncoder};
use serde::Serialize;
use tokio_util::sync::CancellationToken;

const GRID_WIDTH: usize = 48;
const GRID_HEIGHT: usize = 27;
const TILE_WIDTH: usize = 8;
const TILE_HEIGHT: usize = 9;
const GRID_LEN: usize = GRID_WIDTH * GRID_HEIGHT;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ScreenSource {
    pub id: String,
    pub kind: &'static str,
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ScreenFrameResponse {
    pub ok: bool,
    pub width: u32,
    pub height: u32,
    pub changed: bool,
    pub luma: String,
    pub source_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_window_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
}

fn compute_luma(bgra: &[u8], width: usize, height: usize) -> (Vec<u8>, bool) {
    let mut luma = vec![0u8; GRID_LEN];
    let mut has_picture = false;
    for gy in 0..GRID_HEIGHT {
        let sy = ((gy * height) + height / 2) / GRID_HEIGHT;
        let sy = sy.min(height.saturating_sub(1));
        for gx in 0..GRID_WIDTH {
            let sx = ((gx * width) + width / 2) / GRID_WIDTH;
            let sx = sx.min(width.saturating_sub(1));
            let offset = (sy * width + sx) * 4;
            let b = bgra[offset] as u32;
            let g = bgra[offset + 1] as u32;
            let r = bgra[offset + 2] as u32;
            let brightness = ((r * 54 + g * 183 + b * 19) >> 8) as u8;
            luma[gy * GRID_WIDTH + gx] = brightness;
            if brightness > 8 {
                has_picture = true;
            }
        }
    }
    (luma, has_picture)
}

fn luma_changed(before: &[u8], after: &[u8]) -> bool {
    if before.len() != GRID_LEN || after.len() != GRID_LEN {
        return true;
    }
    let mut total = 0usize;
    let mut strongest = 0usize;
    for y in (0..GRID_HEIGHT).step_by(TILE_HEIGHT) {
        for x in (0..GRID_WIDTH).step_by(TILE_WIDTH) {
            let mut changed = 0usize;
            for row in y..(y + TILE_HEIGHT) {
                for col in x..(x + TILE_WIDTH) {
                    let idx = row * GRID_WIDTH + col;
                    if before[idx].abs_diff(after[idx]) >= 20 {
                        changed += 1;
                    }
                }
            }
            total += changed;
            strongest = strongest.max(changed);
        }
    }
    total >= 72 || strongest >= 16
}

fn encode_jpeg(bgra: &[u8], width: u32, height: u32, max_dim: u32, quality: u8) -> Result<Vec<u8>> {
    let w = width as usize;
    let h = height as usize;
    let mut rgb = Vec::with_capacity(w * h * 3);
    for px in bgra.chunks_exact(4) {
        rgb.push(px[2]);
        rgb.push(px[1]);
        rgb.push(px[0]);
    }
    let image = RgbImage::from_raw(width, height, rgb)
        .ok_or_else(|| Error::plain("屏幕画面转换失败"))?;
    let max_dim = max_dim.clamp(320, 1920);
    let resized = if width > max_dim || height > max_dim {
        let scale = f64::from(max_dim) / f64::from(width.max(height));
        let nw = (f64::from(width) * scale).round().max(1.0) as u32;
        let nh = (f64::from(height) * scale).round().max(1.0) as u32;
        image_resize::resize::<3, _>(
            &image,
            (nw, nh),
            Filter::Triangle,
            Workers::Parallel,
            &CancellationToken::new(),
        )
        .ok_or_else(|| Error::plain("屏幕画面缩放失败"))?
    } else {
        image
    };
    let mut out = Vec::with_capacity(128 * 1024);
    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality.clamp(55, 92));
    encoder
        .encode_image(&resized)
        .map_err(|_| Error::plain("屏幕画面压缩失败"))?;
    Ok(out)
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ptr;
    use windows_sys::{
        Win32::{
            Foundation::{HWND, LPARAM, RECT},
            Graphics::Gdi::{
                BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
                CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors,
                GetDC, GetDIBits, GetMonitorInfoW, HDC, HGDIOBJ, HMONITOR, MONITORINFO, ReleaseDC,
                SRCCOPY, SelectObject,
            },
            Storage::Xps::PrintWindow,
            System::Threading::GetCurrentProcessId,
            UI::{
                HiDpi::{
                    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                    SetThreadDpiAwarenessContext,
                },
                WindowsAndMessaging::{
                    EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetWindowLongW, GetWindowRect,
                    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
                    IsWindow, IsWindowVisible, MONITORINFOF_PRIMARY, WS_EX_TOOLWINDOW,
                },
            },
        },
        core::BOOL,
    };

    const PW_RENDERFULLCONTENT: u32 = 2;
    const MAX_WINDOWS: usize = 24;

    struct DpiGuard(DPI_AWARENESS_CONTEXT);
    impl DpiGuard {
        fn enter() -> Self {
            let prev = unsafe {
                SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            };
            Self(prev)
        }
    }
    impl Drop for DpiGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    SetThreadDpiAwarenessContext(self.0);
                }
            }
        }
    }

    struct ScreenDc(HDC);
    impl Drop for ScreenDc {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ReleaseDC(ptr::null_mut(), self.0);
                }
            }
        }
    }

    struct MemDc(HDC);
    impl Drop for MemDc {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    DeleteDC(self.0);
                }
            }
        }
    }

    struct GdiObj(HGDIOBJ);
    impl Drop for GdiObj {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    DeleteObject(self.0);
                }
            }
        }
    }

    struct MonitorItem {
        rect: RECT,
        primary: bool,
    }

    unsafe extern "system" fn enum_monitor_cb(
        monitor: HMONITOR,
        _dc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let items = unsafe { &mut *(data as *mut Vec<MonitorItem>) };
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut info) } != 0 {
            items.push(MonitorItem {
                rect: info.rcMonitor,
                primary: (info.dwFlags & MONITORINFOF_PRIMARY) != 0,
            });
        }
        1
    }

    fn enumerate_monitors() -> Vec<MonitorItem> {
        let mut items: Vec<MonitorItem> = Vec::new();
        unsafe {
            EnumDisplayMonitors(
                ptr::null_mut(),
                ptr::null(),
                Some(enum_monitor_cb),
                (&mut items as *mut Vec<MonitorItem>) as LPARAM,
            );
        }
        items.sort_by_key(|m| (!m.primary, m.rect.left, m.rect.top));
        items
    }

    struct WindowList {
        self_pid: u32,
        items: Vec<ScreenSource>,
    }

    fn window_title(hwnd: HWND) -> Option<String> {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 || len > 512 {
            return None;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let written = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if written <= 0 {
            return None;
        }
        let title = String::from_utf16_lossy(&buf[..written as usize])
            .trim()
            .to_owned();
        if title.is_empty() { None } else { Some(title) }
    }

    fn skip_window_title(title: &str) -> bool {
        matches!(
            title,
            "Program Manager"
                | "Windows Input Experience"
                | "Microsoft Text Input Application"
                | "Task Switching"
                | "任务切换"
                | "绘遇 Companion"
                | "绘遇对白"
                | "aics-live2d-overlay"
        )
    }

    pub(super) fn foreground_window_title() -> Option<String> {
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.is_null() || unsafe { IsWindowVisible(hwnd) } == 0 {
            return None;
        }
        let title = window_title(hwnd)?;
        if skip_window_title(&title) {
            return None;
        }
        Some(title.chars().take(80).collect())
    }

    unsafe extern "system" fn enum_window_cb(hwnd: HWND, data: LPARAM) -> BOOL {
        let list = unsafe { &mut *(data as *mut WindowList) };
        if list.items.len() >= MAX_WINDOWS {
            return 0;
        }
        if unsafe { IsWindowVisible(hwnd) } == 0 || unsafe { IsIconic(hwnd) } != 0 {
            return 1;
        }
        let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & WS_EX_TOOLWINDOW) != 0 {
            return 1;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == 0 || pid == list.self_pid {
            return 1;
        }
        let Some(title) = window_title(hwnd) else {
            return 1;
        };
        if skip_window_title(&title) {
            return 1;
        }
        let mut rect: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return 1;
        }
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width < 160 || height < 120 {
            return 1;
        }
        list.items.push(ScreenSource {
            id: format!("window:{}", hwnd as usize),
            kind: "window",
            title,
            width,
            height,
            primary: false,
        });
        1
    }

    pub(super) fn list_sources() -> Vec<ScreenSource> {
        let _dpi = DpiGuard::enter();
        let monitors = enumerate_monitors();
        let mut sources = Vec::with_capacity(monitors.len() + 8);
        for (index, item) in monitors.iter().enumerate() {
            let width = (item.rect.right - item.rect.left).max(1) as u32;
            let height = (item.rect.bottom - item.rect.top).max(1) as u32;
            let title = if item.primary {
                format!("主屏幕（{width}×{height}）")
            } else {
                format!("屏幕 {}（{width}×{height}）", index + 1)
            };
            sources.push(ScreenSource {
                id: format!("monitor:{index}"),
                kind: "monitor",
                title,
                width,
                height,
                primary: item.primary,
            });
        }
        let mut windows = WindowList {
            self_pid: unsafe { GetCurrentProcessId() },
            items: Vec::new(),
        };
        unsafe {
            EnumWindows(
                Some(enum_window_cb),
                (&mut windows as *mut WindowList) as LPARAM,
            );
        }
        sources.extend(windows.items);
        sources
    }

    fn read_dib_bgra(mem_dc: HDC, bitmap: HGDIOBJ, width: u32, height: u32) -> Result<Vec<u8>> {
        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = width as i32;
        bmi.bmiHeader.biHeight = -(height as i32); // top-down DIB
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = unsafe {
            GetDIBits(
                mem_dc,
                bitmap,
                0,
                height,
                bgra.as_mut_ptr().cast(),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        if lines == 0 {
            return Err(Error::plain("无法读取屏幕像素数据"));
        }
        Ok(bgra)
    }

    fn capture_rect_bgra(rect: RECT) -> Result<(Vec<u8>, u32, u32)> {
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width == 0 || height == 0 {
            return Err(Error::plain("目标区域尺寸无效"));
        }
        let screen_dc = ScreenDc(unsafe { GetDC(ptr::null_mut()) });
        if screen_dc.0.is_null() {
            return Err(Error::plain("无法获取桌面绘制上下文"));
        }
        let mem_dc = MemDc(unsafe { CreateCompatibleDC(screen_dc.0) });
        if mem_dc.0.is_null() {
            return Err(Error::plain("无法创建内存绘制上下文"));
        }
        let bitmap = GdiObj(unsafe {
            CreateCompatibleBitmap(screen_dc.0, width as i32, height as i32)
        });
        if bitmap.0.is_null() {
            return Err(Error::plain("无法创建屏幕位图"));
        }
        let old = unsafe { SelectObject(mem_dc.0, bitmap.0) };
        let ok = unsafe {
            BitBlt(
                mem_dc.0,
                0,
                0,
                width as i32,
                height as i32,
                screen_dc.0,
                rect.left,
                rect.top,
                SRCCOPY | CAPTUREBLT,
            )
        };
        let result = if ok != 0 {
            read_dib_bgra(mem_dc.0, bitmap.0, width, height).map(|bgra| (bgra, width, height))
        } else {
            Err(Error::plain("屏幕截图失败"))
        };
        unsafe {
            SelectObject(mem_dc.0, old);
        }
        result
    }

    fn capture_window_bgra(hwnd: HWND) -> Result<(Vec<u8>, u32, u32, String)> {
        if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
            return Err(Error::coded("SCREEN_SOURCE_GONE", "目标窗口已关闭，请重新选择画面"));
        }
        if unsafe { IsWindowVisible(hwnd) } == 0 || unsafe { IsIconic(hwnd) } != 0 {
            return Err(Error::coded("SCREEN_SOURCE_MINIMIZED", "目标窗口已最小化或隐藏，请恢复窗口后继续"));
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == unsafe { GetCurrentProcessId() } {
            return Err(Error::plain("不支持抓取当前后台进程窗口"));
        }
        let title = window_title(hwnd).unwrap_or_else(|| "应用窗口".into());
        let mut rect: RECT = unsafe { std::mem::zeroed() };
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return Err(Error::plain("无法获取目标窗口位置"));
        }
        let width = (rect.right - rect.left).max(0) as u32;
        let height = (rect.bottom - rect.top).max(0) as u32;
        if width < 16 || height < 16 {
            return Err(Error::plain("目标窗口尺寸过小"));
        }

        let screen_dc = ScreenDc(unsafe { GetDC(ptr::null_mut()) });
        if screen_dc.0.is_null() {
            return Err(Error::plain("无法获取桌面绘制上下文"));
        }
        let mem_dc = MemDc(unsafe { CreateCompatibleDC(screen_dc.0) });
        if mem_dc.0.is_null() {
            return Err(Error::plain("无法创建内存绘制上下文"));
        }
        let bitmap = GdiObj(unsafe {
            CreateCompatibleBitmap(screen_dc.0, width as i32, height as i32)
        });
        if bitmap.0.is_null() {
            return Err(Error::plain("无法创建窗口位图"));
        }
        let old = unsafe { SelectObject(mem_dc.0, bitmap.0) };
        let printed = unsafe { PrintWindow(hwnd, mem_dc.0, PW_RENDERFULLCONTENT) } != 0;
        let printed_bgra = if printed {
            read_dib_bgra(mem_dc.0, bitmap.0, width, height).ok()
        } else {
            None
        };
        unsafe {
            SelectObject(mem_dc.0, old);
        }
        if let Some(bgra) = printed_bgra {
            let (_, has_pic) = compute_luma(&bgra, width as usize, height as usize);
            if has_pic {
                return Ok((bgra, width, height, title));
            }
        }
        // Fallback for windows that do not answer PrintWindow cleanly.
        let (bgra, w, h) = capture_rect_bgra(rect)?;
        Ok((bgra, w, h, title))
    }

    pub(super) fn capture_source_bgra(source_id: Option<&str>) -> Result<(Vec<u8>, u32, u32, String)> {
        let _dpi = DpiGuard::enter();
        if let Some(raw_hwnd) = source_id.and_then(|s| s.strip_prefix("window:")) {
            let addr: usize = raw_hwnd
                .parse()
                .map_err(|_| Error::plain("无效的窗口编号"))?;
            return capture_window_bgra(addr as HWND);
        }
        let monitors = enumerate_monitors();
        if monitors.is_empty() {
            return Err(Error::plain("未检测到可用显示器"));
        }
        let index = source_id
            .and_then(|s| s.strip_prefix("monitor:"))
            .and_then(|s| s.parse::<usize>().ok())
            .filter(|&i| i < monitors.len())
            .unwrap_or(0);
        let monitor = &monitors[index];
        let (bgra, width, height) = capture_rect_bgra(monitor.rect)?;
        let title = if monitor.primary {
            format!("主屏幕（{width}×{height}）")
        } else {
            format!("屏幕 {}（{width}×{height}）", index + 1)
        };
        Ok((bgra, width, height, title))
    }
}

pub(super) fn list_sources() -> Result<Vec<ScreenSource>> {
    #[cfg(windows)]
    {
        Ok(win::list_sources())
    }
    #[cfg(not(windows))]
    {
        Err(Error::plain("当前系统暂不支持原生屏幕枚举"))
    }
}

pub(super) fn capture_primary_jpeg(max_dim: u32, quality: u8) -> Result<Vec<u8>> {
    #[cfg(windows)]
    {
        let (bgra, width, height, _) = win::capture_source_bgra(None)?;
        encode_jpeg(&bgra, width, height, max_dim, quality)
    }
    #[cfg(not(windows))]
    {
        let _ = (max_dim, quality);
        Err(Error::plain("当前系统暂不支持原生屏幕截取"))
    }
}

pub(super) fn capture_frame(
    source_id: Option<&str>,
    baseline_luma_b64: Option<&str>,
    force_image: bool,
    max_dim: u32,
    quality: u8,
) -> Result<ScreenFrameResponse> {
    #[cfg(windows)]
    {
        let (bgra, width, height, source_title) = win::capture_source_bgra(source_id)?;
        let active_window_title = if source_id.is_some_and(|s| s.starts_with("window:")) {
            Some(source_title.chars().take(80).collect())
        } else {
            win::foreground_window_title()
        };
        let (luma, has_picture) = compute_luma(&bgra, width as usize, height as usize);
        if !has_picture {
            return Err(Error::coded(
                "SCREEN_BLANK",
                "画面暂不可用，请确认目标窗口未被最小化或遮挡",
            ));
        }
        let changed = match baseline_luma_b64
            .and_then(|raw| STANDARD.decode(raw).ok())
        {
            Some(previous) => luma_changed(&previous, &luma),
            None => true,
        };
        let image_data_url = if force_image || changed {
            let jpeg = encode_jpeg(&bgra, width, height, max_dim, quality)?;
            Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg)))
        } else {
            None
        };
        Ok(ScreenFrameResponse {
            ok: true,
            width,
            height,
            changed,
            luma: STANDARD.encode(&luma),
            source_title,
            active_window_title,
            image_data_url,
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (source_id, baseline_luma_b64, force_image, max_dim, quality);
        Err(Error::plain("当前系统暂不支持原生屏幕截取"))
    }
}
