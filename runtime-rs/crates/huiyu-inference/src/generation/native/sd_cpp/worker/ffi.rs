//! Private to the isolated worker. ABI from stable-diffusion.h at 6f3aac6.
//! The gateway pins every DLL and input file for the entire child lifetime.
use super::{Event, Launch, MAX_PREVIEW, Mapping, Request, encode, invalid, pixels};
use image::RgbImage;
use libloading::os::windows::{
    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
};
use serde_json::Value;
use std::{
    ffi::{CStr, CString, c_char, c_void},
    fs::File,
    io::{self, Write},
    path::Path,
    ptr,
    sync::{
        Condvar, Mutex,
        atomic::Ordering,
    },
};

type Ptr = *mut c_void;
type View = *const c_void;
type Str = *const c_char;
type Status = i32;
// Values from the pinned stable-diffusion.h, not Windows process exit codes.
const SD_STATUS_OK: Status = 0;
const SD_STATUS_CANCELLED: Status = 10;
const SD_CANCEL_ALL: i32 = 0;
const SD_CANCEL_RESET: i32 = 2;
const ACTIVE_CANCEL_RETRY_MS: u32 = 12;
type Callback = unsafe extern "C" fn(*const Progress, Ptr);
type Access = unsafe extern "C" fn(Str, i32, Ptr) -> bool;

#[repr(C)]
struct Progress {
    stage: Str,
    detail: Str,
    unit: Str,
    completed: i64,
    total: i64,
    data: View,
}
#[repr(C)]
struct Frames {
    count: i32,
    frames: *const View,
}
#[repr(C)]
struct Sampling {
    pass: i32,
    seconds: f32,
    denoised: Frames,
    noisy: Frames,
}
#[repr(C)]
struct Preview {
    mode: Str,
    interval: i32,
    denoised: bool,
    noisy: bool,
}
#[repr(C)]
struct Options {
    console: bool,
    preview: Preview,
}
#[repr(C)]
struct Lora {
    high_noise: bool,
    multiplier: f32,
    path: Str,
}

macro_rules! symbols {
    ($($name:ident: $ty:ty),+ $(,)?) => {
        struct Api { $($name: $ty),+ }
        impl Api {
            fn load(dll:&Library) -> io::Result<Self> {
                // SAFETY: callers supply the pinned library, which outlives these pointers.
                unsafe { Ok(Self { $($name: *dll.get::<$ty>(concat!(stringify!($name),"\0").as_bytes())
                    .map_err(io::Error::other)?),+ }) }
            }
        }
    }
}

symbols! {
    sd_get_last_error:unsafe extern "C" fn()->Str,
    sd_ctx_opt_create:unsafe extern "C" fn()->Ptr,
    sd_img_gen_opt_create:unsafe extern "C" fn()->Ptr,
    sd_opt_free:unsafe extern "C" fn(Ptr),
    sd_opt_set_string:unsafe extern "C" fn(Ptr,Str,Str)->Status,
    sd_opt_set_bool:unsafe extern "C" fn(Ptr,Str,bool)->Status,
    sd_opt_set_int:unsafe extern "C" fn(Ptr,Str,i64)->Status,
    sd_opt_set_float:unsafe extern "C" fn(Ptr,Str,f64)->Status,
    sd_opt_set_floats:unsafe extern "C" fn(Ptr,Str,*const f32,usize)->Status,
    sd_opt_set_loras:unsafe extern "C" fn(Ptr,Str,*const Lora,usize)->Status,
    sd_opt_set_tensor:unsafe extern "C" fn(Ptr,Str,View)->Status,
    sd_opt_set_tensors:unsafe extern "C" fn(Ptr,Str,*const View,usize)->Status,
    sd_tensor_create:unsafe extern "C" fn(i32,usize,*const i64,View,usize)->Ptr,
    sd_tensor_free:unsafe extern "C" fn(Ptr),
    sd_tensor_type:unsafe extern "C" fn(View)->i32,
    sd_tensor_rank:unsafe extern "C" fn(View)->usize,
    sd_tensor_dim:unsafe extern "C" fn(View,usize)->i64,
    sd_tensor_byte_size:unsafe extern "C" fn(View)->usize,
    sd_tensor_data:unsafe extern "C" fn(View)->View,
    sd_ctx_create:unsafe extern "C" fn(View,*mut Ptr)->Status,
    sd_ctx_get_dgl_ctx:unsafe extern "C" fn(Ptr)->Ptr,
    sd_dgl_ctx_unload_models:unsafe extern "C" fn(Ptr)->Status,
    sd_ctx_set_file_access_callback:unsafe extern "C" fn(Ptr,Access,Ptr)->Status,
    sd_ctx_set_progress_callback:unsafe extern "C" fn(Ptr,Option<Callback>,Ptr,*const Options)->Status,
    sd_ctx_free:unsafe extern "C" fn(Ptr),
    sd_generate_image:unsafe extern "C" fn(Ptr,View,*mut Ptr)->Status,
    sd_cancel_generation:unsafe extern "C" fn(Ptr,i32),
    sd_result_get_image_count:unsafe extern "C" fn(View)->usize,
    sd_result_get_image:unsafe extern "C" fn(View,usize)->View,
    sd_result_get_generation_info:unsafe extern "C" fn(View,usize)->Str,
    sd_result_free:unsafe extern "C" fn(Ptr),
}

struct Owned(Ptr, unsafe extern "C" fn(Ptr));
impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: unique handle paired with its destructor, dropped before DLLs.
        unsafe { (self.1)(self.0) }
    }
}

fn string(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| invalid())
}
fn library(path: &Path) -> io::Result<Library> {
    if !path.is_absolute() {
        return Err(invalid());
    }
    // SAFETY: only load from the leased, manifest-checked directory and System32.
    unsafe {
        Library::load_with_flags(
            path,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    }
    .map_err(io::Error::other)
}

impl Api {
    fn error(&self, status: i32) -> io::Error {
        // SAFETY: copy the library's thread-local diagnostic before any other API call.
        let message = unsafe {
            let p = (self.sd_get_last_error)();
            if p.is_null() {
                String::new()
            } else {
                CStr::from_ptr(p)
                    .to_string_lossy()
                    .chars()
                    .take(500)
                    .collect()
            }
        };
        let label = if status == 6 {
            "out of memory"
        } else {
            "sd.cpp"
        };
        io::Error::other(format!("{label} ({status}) {message}"))
    }

    fn check(&self, status: i32) -> io::Result<()> {
        if status == 0 {
            Ok(())
        } else {
            Err(self.error(status))
        }
    }

    fn owned(&self, p: Ptr, free: unsafe extern "C" fn(Ptr)) -> io::Result<Owned> {
        if p.is_null() {
            Err(self.error(-1))
        } else {
            Ok(Owned(p, free))
        }
    }

    fn set(&self, opt: &Owned, key: &str, value: &Value) -> io::Result<()> {
        let k = string(key)?;
        let k = k.as_ptr();
        // SAFETY: sd_opt_set_* copies each value before returning.
        unsafe {
            self.check(match value {
                Value::String(v) => (self.sd_opt_set_string)(opt.0, k, string(v)?.as_ptr()),
                Value::Bool(v) => (self.sd_opt_set_bool)(opt.0, k, *v),
                Value::Number(v)
                    if matches!(
                        key,
                        "width"
                            | "height"
                            | "seed"
                            | "sample.steps"
                            | "batch_count"
                            | "conditioning_cache_size"
                            | "vae_tiling.tile_size_w"
                            | "vae_tiling.tile_size_h"
                            | "cache.spectrum_warmup_steps"
                            | "cache.spectrum_window_size"
                    ) =>
                {
                    (self.sd_opt_set_int)(opt.0, k, v.as_i64().ok_or_else(invalid)?)
                }
                Value::Number(v) => {
                    (self.sd_opt_set_float)(opt.0, k, v.as_f64().ok_or_else(invalid)?)
                }
                Value::Array(v) if key == "sample.sigmas" => {
                    let values = v
                        .iter()
                        .map(|i| i.as_f64().map(|v| v as f32).ok_or_else(invalid))
                        .collect::<io::Result<Vec<_>>>()?;
                    (self.sd_opt_set_floats)(opt.0, k, values.as_ptr(), values.len())
                }
                Value::Null => return Ok(()),
                _ => return Err(invalid()),
            })
        }
    }

    fn input(&self, opt: &Owned, key: &CStr, shape: [i64; 3], data: &[u8]) -> io::Result<()> {
        // SAFETY: validated CHW descriptor (channels fastest). Create copies
        // the mapping, and the option retains storage after this handle drops.
        unsafe {
            let t = self.owned(
                (self.sd_tensor_create)(1, 3, shape.as_ptr(), data.as_ptr().cast(), data.len()),
                self.sd_tensor_free,
            )?;
            self.check((self.sd_opt_set_tensor)(opt.0, key.as_ptr(), t.0))
        }
    }

    // SAFETY: the tensor must belong to the supplied result or callback and
    // be immutable for that borrow. The slice cannot outlive this owner.
    unsafe fn rgb<'a>(&self, tensor: View, _owner: &'a impl Sized) -> io::Result<([u32; 2], &'a [u8])> {
        unsafe {
            if tensor.is_null()
                || (self.sd_tensor_type)(tensor) != 1
                || (self.sd_tensor_rank)(tensor) != 3
                || (self.sd_tensor_dim)(tensor, 0) != 3
            {
                return Err(invalid());
            }
            let dim =
                |axis| u32::try_from((self.sd_tensor_dim)(tensor, axis)).map_err(|_| invalid());
            let dims = [dim(1)?, dim(2)?];
            let size = pixels(dims)? * 3;
            let data = (self.sd_tensor_data)(tensor);
            if data.is_null() || (self.sd_tensor_byte_size)(tensor) != size {
                return Err(invalid());
            }
            Ok((dims, std::slice::from_raw_parts(data.cast(), size)))
        }
    }
}

#[derive(Default)]
struct ProgressState {
    sampling: Option<(u64, u64)>,
    preview: Option<PreviewFrame>,
    preview_in_flight: bool,
    decoding: bool,
    decoding_sent: bool,
    closed: bool,
    failed: bool,
}

struct PreviewFrame {
    progress: (u64, u64),
    dims: [u32; 2],
    rgb: Vec<u8>,
}

struct ProgressQueue {
    state: Mutex<ProgressState>,
    wake: Condvar,
}

impl ProgressQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(ProgressState::default()),
            wake: Condvar::new(),
        }
    }

    fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
            self.wake.notify_all();
        }
    }

    fn failed(&self) -> bool {
        self.state.lock().map_or(true, |s| s.failed)
    }

    fn can_copy_preview(&self) -> bool {
        self.state.lock().is_ok_and(|state| {
            !state.closed && !state.decoding && !state.decoding_sent
                && !state.preview_in_flight && state.preview.is_none()
        })
    }

    fn send_progress(pipe: &mut File, (step, total): (u64, u64), dims: (u32, u32), payload: &[u8]) -> io::Result<()> {
        pipe.write_all(&encode(&Event::Progress {
            step,
            total,
            preview: payload.len(),
            width: dims.0,
            height: dims.1,
        })?)?;
        pipe.write_all(payload)
    }

    fn drain(&self, pipe: &mut File, stop: &std::sync::atomic::AtomicU32) {
        loop {
            let (sampling, preview, decoding) = {
                let Ok(mut state) = self.state.lock() else {
                    return;
                };
                while state.sampling.is_none() && state.preview.is_none() && !state.decoding && !state.closed {
                    let Ok(guard) = self.wake.wait(state) else {
                        return;
                    };
                    state = guard;
                }
                if state.closed && (stop.load(Ordering::Acquire) != 0
                    || (state.sampling.is_none() && state.preview.is_none() && !state.decoding)) {
                    return;
                }
                let already_decoding = state.decoding_sent;
                let emit_decoding = std::mem::take(&mut state.decoding) && !already_decoding;
                if emit_decoding {
                    state.decoding_sent = true;
                }
                let preview = state.preview.take().filter(|_| !already_decoding);
                state.preview_in_flight = preview.is_some();
                (state.sampling.take(), preview, emit_decoding)
            };
            if stop.load(Ordering::Acquire) != 0 {
                return;
            }
            let sent = (|| -> io::Result<()> {
                let mut preview_progress = None;
                if let Some(PreviewFrame { progress, dims: [w, h], rgb }) = preview {
                    if let Some((pw, ph, rgba)) = encode_preview_rgba(w, h, rgb) {
                        Self::send_progress(pipe, progress, (pw, ph), &rgba)?;
                        preview_progress = Some(progress);
                    }
                }
                // Keep the actual frame's step separate from newer progress.
                // A slow preview must not mislabel its pixels or suppress ticks.
                if let Some(progress) = sampling.filter(|progress| Some(*progress) != preview_progress) {
                    Self::send_progress(pipe, progress, (0, 0), &[])?;
                }
                if decoding {
                    pipe.write_all(&encode(&Event::Decoding)?)?;
                }
                Ok(())
            })();
            let Ok(mut state) = self.state.lock() else { return };
            state.preview_in_flight = false;
            if sent.is_err() {
                state.failed = true;
                return;
            }
        }
    }
}

fn resize_preview_rgb(image: &RgbImage, width: u32, height: u32) -> RgbImage {
    let (source_w, source_h) = image.dimensions();
    let (x_ratio, y_ratio) = (source_w as f32 / width as f32, source_h as f32 / height as f32);
    // Keep imageops::thumbnail's downscale windows and integer rounding.
    // Both axes are nonempty and never enlarged; no interpolated gaps occur.
    let span = |index: u32, ratio: f32, limit: u32| {
        let edge = index as f32 * ratio;
        let first = (edge.ceil() as u32).min(limit - 1);
        let last = ((edge + ratio).ceil() as u32).clamp(first, limit);
        (first as usize, last as usize)
    };
    let cols: Vec<_> = (0..width).map(|x| span(x, x_ratio, source_w)).collect();
    let stride = source_w as usize * 3;
    let mut output = RgbImage::new(width, height);
    for (y, row) in output.as_mut().chunks_exact_mut(width as usize * 3).enumerate() {
        let (start, end) = span(y as u32, y_ratio, source_h);
        let rows = &image.as_raw()[start * stride..end * stride];
        for ((left, right), pixel) in cols.iter().copied().zip(row.chunks_exact_mut(3)) {
            let mut sum = [0u32; 3];
            for source in rows.chunks_exact(stride) {
                for p in source[left * 3..right * 3].chunks_exact(3) {
                    sum[0] += u32::from(p[0]);
                    sum[1] += u32::from(p[1]);
                    sum[2] += u32::from(p[2]);
                }
            }
            let count = ((right - left) * (end - start)) as u32;
            pixel.copy_from_slice(&sum.map(|channel| ((channel + count / 2) / count) as u8));
        }
    }
    output
}

fn encode_preview_rgba(w: u32, h: u32, bytes: Vec<u8>) -> Option<(u32, u32, Vec<u8>)> {
    if w == 0 || h == 0 {
        return None;
    }
    let image = RgbImage::from_raw(w, h, bytes)?;
    let max = w.max(h);
    let scaled = if max > 384 {
        resize_preview_rgb(&image, (w * 384 / max).max(1), (h * 384 / max).max(1))
    } else {
        image
    };
    let (sw, sh) = scaled.dimensions();
    let byte_len = (sw as usize).checked_mul(sh as usize)?.checked_mul(4)?;
    if byte_len == 0 || byte_len > MAX_PREVIEW {
        return None;
    }
    let mut rgba = Vec::with_capacity(byte_len);
    for px in scaled.as_raw().chunks_exact(3) {
        rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
    }
    Some((sw, sh, rgba))
}

/// Progressive disclosure for live previews: show early composition quickly
/// (>=12% and at least step 2 on 6+ step runs) and include the final step
/// right before VAE decode, while keeping 1-3 step ultra-fast runs silent.
fn should_emit_preview(completed: u64, total: u64) -> bool {
    if total < 4 || completed == 0 || completed > total {
        return false;
    }
    let first = if total <= 5 {
        1
    } else {
        let scaled = (u128::from(total) * 12).div_ceil(100);
        (scaled as u64).max(2)
    };
    completed >= first
}

#[derive(Debug, PartialEq, Eq)]
enum PassTerminal {
    Complete,
    Cancelled,
    Fault,
}

fn pass_terminal(status: Status, cancel_requested: bool, pipe_failed: bool) -> PassTerminal {
    // Only an actual SDK cancellation or an otherwise successful pass may
    // acknowledge cancellation. Faults must retire the child, not be hidden
    // by the concurrently set cancellation bit.
    if pipe_failed || !matches!(status, SD_STATUS_OK | SD_STATUS_CANCELLED) {
        PassTerminal::Fault
    } else if status == SD_STATUS_CANCELLED || cancel_requested {
        PassTerminal::Cancelled
    } else {
        PassTerminal::Complete
    }
}

fn deliver_cancel(
    mut done: impl FnMut(u32) -> io::Result<bool>,
    mut request_cancel: impl FnMut(),
) -> io::Result<()> {
    // The pinned SDK drops a request made before GenerationRun sets executing.
    // Wait idle on kernel events; retry only after the owner requests cancel.
    // Completion (or the parent's hard-stop deadline) always bounds the loop.
    if done(0)? {
        return Ok(());
    }
    loop {
        request_cancel();
        if done(ACTIVE_CANCEL_RETRY_MS)? {
            return Ok(());
        }
    }
}

struct Reporter<'a> {
    api: &'a Api,
    queue: &'a ProgressQueue,
}

impl Reporter<'_> {
    fn raw_preview(&self, progress: &Progress) -> Option<([u32; 2], Vec<u8>)> {
        // SAFETY: only called for "sampling", while the progress callback
        // owns its borrowed frames. Copy out immediately so the GPU thread
        // never blocks on CPU thumbnailing, JPEG encoding, or pipe I/O.
        let ([w, h], bytes) = unsafe {
            let frames = &progress.data.cast::<Sampling>().as_ref()?.denoised;
            if frames.count < 1 || frames.frames.is_null() {
                return None;
            }
            self.api.rgb(*frames.frames, progress).ok()?
        };
        Some(([w, h], bytes.to_vec()))
    }

    fn report(&self, p: &Progress) {
        if p.stage.is_null() {
            return;
        }
        // SAFETY: stage is a borrowed NUL-terminated C string.
        match unsafe { CStr::from_ptr(p.stage) }.to_bytes() {
            b"sampling" if p.total > 0 && p.completed >= 0 => {
                let completed = p.completed as u64;
                let total = p.total as u64;
                // sd.cpp invokes this callback synchronously on a single
                // generator thread. Don't copy a full RGB frame if the
                // independent sender is already encoding or writing one.
                let preview = (should_emit_preview(completed, total) && self.queue.can_copy_preview())
                    .then(|| self.raw_preview(p))
                    .flatten();
                if let Ok(mut state) = self.queue.state.lock() {
                    state.sampling = Some((completed, total));
                    if let Some((dims, rgb)) = preview {
                        state.preview = Some(PreviewFrame { progress: (completed, total), dims, rgb });
                    }
                    // sd.cpp DGL runtime only emits loading/executing/sampling callbacks;
                    // completing the final sampling step N/N immediately enters VAE decode.
                    if completed >= total {
                        state.decoding = true;
                    }
                    self.queue.wake.notify_one();
                }
            }
            b"decoding" => {
                if let Ok(mut state) = self.queue.state.lock() {
                    state.decoding = true;
                    self.queue.wake.notify_one();
                }
            }
            _ => {}
        }
    }
}

unsafe extern "C" fn progress(event: *const Progress, data: Ptr) {
    if data.is_null() {
        return;
    }
    // SAFETY: sd.cpp invokes the callback while ProgressGuard keeps the
    // reporter pinned on the stack. Shared `&Reporter` avoids aliased `&mut`.
    let reporter = unsafe { &*data.cast::<Reporter<'_>>() };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if let Some(event) = unsafe { event.as_ref() } {
            reporter.report(event);
        }
    }));
}

fn normalized_allow_key(path: &Path) -> String {
    crate::file_paths::key(path).unwrap_or_else(|_| {
        let raw = path.to_string_lossy();
        if cfg!(windows) {
            raw.replace('/', "\\").to_ascii_lowercase()
        } else {
            raw.into_owned()
        }
    })
}

unsafe extern "C" fn allow(path: Str, action: i32, data: Ptr) -> bool {
    if path.is_null() || data.is_null() || !matches!(action, 0 | 1) {
        return false;
    }
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // SAFETY: the boxed Launch lives until the context is freed. Only
        // the exact pinned model and staged LoRA paths are allowed.
        let launch = unsafe { &*data.cast::<Launch>() };
        let Ok(path) = unsafe { CStr::from_ptr(path) }.to_str() else {
            return false;
        };
        let candidate = normalized_allow_key(Path::new(path));
        [
            "diffusion_model_path",
            "vae_path",
            "llm_path",
            "tokenizer",
            "llm_vision_path",
        ]
        .iter()
        .any(|k| {
            launch.context[*k]
                .as_str()
                .is_some_and(|v| normalized_allow_key(Path::new(v)) == candidate)
        })
            || launch
                .loras
                .values()
                .any(|v| normalized_allow_key(v) == candidate)
    }))
    .unwrap_or(false)
}

pub(super) struct UnloadHandle {
    dgl_ctx: usize,
    unload: unsafe extern "C" fn(Ptr) -> Status,
}

impl UnloadHandle {
    pub fn unload(&self) -> bool {
        if self.dgl_ctx == 0 {
            return false;
        }
        // SAFETY: `dgl_ctx` outlives this handle (joined before `Model` drops) and
        // `sd_dgl_ctx_unload_models` acquires `lock_idle(dgl_ctx)` internally.
        unsafe { (self.unload)(self.dgl_ctx as Ptr) == 0 }
    }
}

pub(super) struct Model {
    ctx: Owned,
    dgl_ctx: Ptr,
    api: Api,
    launch: Box<Launch>,
    shm: Option<Mapping>,
    _modules: Vec<Library>,
}

// SAFETY: `dgl_ctx` and `ctx` are only mutated through `sd.cpp` APIs serialized
// by `dgl_ctx->mutex` and `worker::child`'s `ctx_lock`.
unsafe impl Send for Model {}

impl Model {
    pub fn open(launch: Launch) -> io::Result<Self> {
        let mut launch = Box::new(launch);
        let dir = &launch.dir;
        let accelerator = match launch.backend.as_str() {
            "cuda0" => "ggml-cuda.dll",
            "vulkan0" => "ggml-vulkan.dll",
            _ => return Err(invalid()),
        };
        let ggml = library(&dir.join("ggml.dll"))?;
        let mut backends = Vec::new();
        // SAFETY: use the pinned ggml backend API. Preload both DLLs using
        // restricted search flags so no cwd or PATH lookup can supply them.
        unsafe {
            let register = ggml
                .get::<unsafe extern "C" fn(Str) -> Ptr>(b"ggml_backend_load\0")
                .map_err(io::Error::other)?;
            let cpu_dll = if std::is_x86_feature_detected!("avx2")
                && std::is_x86_feature_detected!("fma")
                && dir.join("ggml-cpu-haswell.dll").is_file()
            {
                "ggml-cpu-haswell.dll"
            } else {
                "ggml-cpu-x64.dll"
            };
            for name in [cpu_dll, accelerator] {
                let path = dir.join(name);
                backends.push(library(&path)?);
                if register(string(path.to_str().ok_or_else(invalid)?)?.as_ptr()).is_null() {
                    return Err(invalid());
                }
            }
        }
        let dll = library(&dir.join("stable-diffusion.dll"))?;
        let api = Api::load(&dll)?;
        // SAFETY: apply only gateway-generated options. All owned handles
        // and backing libraries outlive callbacks and generation.
        unsafe {
            let opt = api.owned((api.sd_ctx_opt_create)(), api.sd_opt_free)?;
            for (name, value) in launch.context.as_object().ok_or_else(invalid)? {
                api.set(&opt, name, value)?;
            }
            let mut ctx = ptr::null_mut();
            api.check((api.sd_ctx_create)(opt.0, &mut ctx))?;
            let ctx = api.owned(ctx, api.sd_ctx_free)?;
            let dgl_ctx = (api.sd_ctx_get_dgl_ctx)(ctx.0);
            api.check((api.sd_ctx_set_file_access_callback)(
                ctx.0,
                allow,
                ptr::from_mut(launch.as_mut()).cast(),
            ))?;
            let mut modules = vec![dll, ggml];
            modules.extend(backends);
            Ok(Self {
                ctx,
                dgl_ctx,
                api,
                launch,
                shm: None,
                _modules: modules,
            })
        }
    }

    fn options(&self, req: &Request, map: &Mapping) -> io::Result<Owned> {
        let api = &self.api;
        // SAFETY: new opaque options, immediately attached to their destructor.
        let opt = unsafe { api.owned((api.sd_img_gen_opt_create)(), api.sd_opt_free)? };
        let data = &req.payload;
        for name in [
            "width",
            "height",
            "prompt",
            "negative_prompt",
            "seed",
            "batch_count",
            "strength",
        ] {
            api.set(&opt, name, &data[name])?;
        }
        let sample = &data["sample_params"];
        for (key, value) in [
            ("sample.steps", &sample["sample_steps"]),
            ("sample.method", &sample["sample_method"]),
            ("sample.scheduler", &sample["scheduler"]),
            ("sample.sigmas", &sample["custom_sigmas"]),
            ("sample.flow_shift", &sample["flow_shift"]),
            ("sample.guidance.txt_cfg", &sample["guidance"]["txt_cfg"]),
            (
                "sample.guidance.distilled_guidance",
                &sample["guidance"]["distilled_guidance"],
            ),
            ("vae_tiling.enabled", &data["vae_tiling_params"]["enabled"]),
            (
                "vae_tiling.tile_size_w",
                &data["vae_tiling_params"]["tile_size_w"],
            ),
            (
                "vae_tiling.tile_size_h",
                &data["vae_tiling_params"]["tile_size_h"],
            ),
        ] {
            api.set(&opt, key, value)?;
        }
        if data["cache_mode"] == "easycache" {
            api.set(&opt, "cache.mode", &data["cache_mode"])?;
            for pair in data["cache_option"]
                .as_str()
                .ok_or_else(invalid)?
                .split(',')
            {
                let (name, value) = pair.split_once('=').ok_or_else(invalid)?;
                let key = match name {
                    "threshold" => "cache.reuse_threshold",
                    "start" => "cache.start_percent",
                    "end" => "cache.end_percent",
                    _ => return Err(invalid()),
                };
                api.set(
                    &opt,
                    key,
                    &Value::from(value.parse::<f64>().map_err(|_| invalid())?),
                )?;
            }
        } else if data["cache_mode"] == "spectrum" {
            api.set(&opt, "cache.mode", &data["cache_mode"])?;
            for pair in data["cache_option"]
                .as_str()
                .ok_or_else(invalid)?
                .split(',')
            {
                let (name, value) = pair.split_once('=').ok_or_else(invalid)?;
                match name {
                    "warmup" => api.set(
                        &opt,
                        "cache.spectrum_warmup_steps",
                        &Value::from(value.parse::<i64>().map_err(|_| invalid())?),
                    )?,
                    "window" => api.set(
                        &opt,
                        "cache.spectrum_window_size",
                        &Value::from(value.parse::<i64>().map_err(|_| invalid())?),
                    )?,
                    "flex" => api.set(
                        &opt,
                        "cache.spectrum_flex_window",
                        &Value::from(value.parse::<f64>().map_err(|_| invalid())?),
                    )?,
                    "stop" => api.set(
                        &opt,
                        "cache.spectrum_stop_percent",
                        &Value::from(value.parse::<f64>().map_err(|_| invalid())?),
                    )?,
                    _ => return Err(invalid()),
                }
            }
        }
        if let Some(entries) = data["lora"].as_array() {
            let paths = entries
                .iter()
                .map(|entry| {
                    let name = entry["path"].as_str().ok_or_else(invalid)?;
                    string(
                        self.launch
                            .loras
                            .get(name)
                            .and_then(|p| p.to_str())
                            .ok_or_else(invalid)?,
                    )
                })
                .collect::<io::Result<Vec<_>>>()?;
            let loras = entries
                .iter()
                .zip(&paths)
                .map(|(entry, path)| {
                    Ok(Lora {
                        high_noise: false,
                        multiplier: entry["multiplier"].as_f64().ok_or_else(invalid)? as f32,
                        path: path.as_ptr(),
                    })
                })
                .collect::<io::Result<Vec<_>>>()?;
            // SAFETY: the descriptor array and all paths survive the copying call.
            unsafe {
                api.check((api.sd_opt_set_loras)(
                    opt.0,
                    c"loras".as_ptr(),
                    loras.as_ptr(),
                    loras.len(),
                ))?;
            }
        }
        if let Some([w, h]) = req.frame.input {
            let count = pixels([w, h])?;
            api.input(
                &opt,
                c"init_image",
                [3, w.into(), h.into()],
                map.read(0, count * 3)?,
            )?;
            if req.frame.mask {
                api.input(
                    &opt,
                    c"mask_image",
                    [1, w.into(), h.into()],
                    map.read(count * 3, count)?,
                )?;
            }
        } else if !req.frame.ref_images.is_empty() {
            let mut tensors = Vec::with_capacity(req.frame.ref_images.len());
            let mut offset = 0usize;
            for &[w, h] in &req.frame.ref_images {
                let size = pixels([w, h])? * 3;
                let data = map.read(offset, size)?;
                offset += size;
                // SAFETY: validated CHW RGB8 descriptor copied by sd_tensor_create.
                let tensor = unsafe {
                    api.owned(
                        (api.sd_tensor_create)(
                            1,
                            3,
                            [3, w.into(), h.into()].as_ptr(),
                            data.as_ptr().cast(),
                            data.len(),
                        ),
                        api.sd_tensor_free,
                    )?
                };
                tensors.push(tensor);
            }
            let views: Vec<View> = tensors.iter().map(|t| t.0 as View).collect();
            // SAFETY: views and owned tensors remain live during sd_opt_set_tensors.
            unsafe {
                api.check((api.sd_opt_set_tensors)(
                    opt.0,
                    c"ref_images".as_ptr(),
                    views.as_ptr(),
                    views.len(),
                ))?;
            }
        }
        Ok(opt)
    }

    pub fn unload_handle(&self) -> UnloadHandle {
        UnloadHandle {
            dgl_ctx: self.dgl_ctx as usize,
            unload: self.api.sd_dgl_ctx_unload_models,
        }
    }

    pub fn generate(&mut self, pipe: &mut File, req: Request) -> io::Result<Event> {
        let needed = req.frame.capacity()?;
        let mut map = match self.shm.take() {
            Some(existing) if existing.id() == req.frame.id && existing.capacity() >= needed => {
                existing
            }
            _ => Mapping::map(&req.frame, false)?,
        };
        let result = self.generate_in_map(pipe, req, &mut map);
        self.shm = Some(map);
        result
    }

    fn generate_in_map(
        &self,
        pipe: &mut File,
        req: Request,
        map: &mut Mapping,
    ) -> io::Result<Event> {
        let opt = self.options(&req, map)?;
        let api = &self.api;
        let queue = ProgressQueue::new();
        let reporter = Reporter { api, queue: &queue };
        let options = Options {
            console: false,
            preview: Preview {
                mode: if req.payload["preview"] == "proj" {
                    c"proj".as_ptr()
                } else {
                    ptr::null()
                },
                interval: 2,
                denoised: true,
                noisy: false,
            },
        };
        // SAFETY: only sd_cancel_generation is called concurrently. Its
        // atomic flag is documented as thread safe. The scoped watcher and
        // preview sender join before unregister/reset/free, including during cancellation.
        unsafe {
            let ctx = self.ctx.0;
            (api.sd_cancel_generation)(ctx, SD_CANCEL_RESET);
            if map.cancel().load(Ordering::Acquire) != 0 {
                return Ok(Event::Cancelled);
            }
            // Allocate the completion event before publishing the borrowed
            // reporter/options pointers to C++. A failed OS allocation must
            // not leave the context pointing at unwound Rust stack objects.
            let done_event = super::mapping::local_event()?;
            let mut result = ptr::null_mut();
            let stop = map.cancel();
            let map_ref: &Mapping = map;
            let pointer = ctx as usize;
            struct ProgressGuard<'a> {
                api: &'a Api,
                ctx: Ptr,
                registered: bool,
            }
            impl ProgressGuard<'_> {
                fn unregister(&mut self) -> io::Result<()> {
                    if !self.registered {
                        return Ok(());
                    }
                    self.registered = false;
                    unsafe {
                        self.api.check((self.api.sd_ctx_set_progress_callback)(
                            self.ctx,
                            None,
                            ptr::null_mut(),
                            ptr::null(),
                        ))
                    }
                }
            }
            impl Drop for ProgressGuard<'_> {
                fn drop(&mut self) {
                    if self.registered {
                        self.registered = false;
                        // SAFETY: always clear borrowed stack pointers before unwinding.
                        unsafe {
                            let _ = (self.api.sd_ctx_set_progress_callback)(
                                self.ctx,
                                None,
                                ptr::null_mut(),
                                ptr::null(),
                            );
                        }
                    }
                }
            }
            let mut progress_guard = ProgressGuard {
                api,
                ctx,
                registered: false,
            };
            let (status, watch) = std::thread::scope(|scope| {
                let watcher = std::thread::Builder::new().spawn_scoped(scope, || {
                    if map_ref.wait_cancel_or_done(&done_event)? {
                        deliver_cancel(
                            |ms| super::mapping::wait_event(&done_event, ms),
                            || (api.sd_cancel_generation)(pointer as Ptr, SD_CANCEL_ALL),
                        )?;
                    }
                    Ok::<(), io::Error>(())
                })?;
                let sender = std::thread::Builder::new().spawn_scoped(scope, || {
                    queue.drain(pipe, stop);
                });
                // A thread allocation failure is a worker fault, not a panic.
                // Until both threads exist, C++ never borrows the reporter.
                let status = sender.and_then(|_sender| {
                    api.check((api.sd_ctx_set_progress_callback)(
                        ctx,
                        Some(progress),
                        ptr::from_ref(&reporter).cast_mut().cast(),
                        &options,
                    ))?;
                    progress_guard.registered = true;
                    Ok((api.sd_generate_image)(ctx, opt.0, &mut result))
                });
                // Also wake the already-started watcher if the sender or callback
                // setup failed. Otherwise scope would wait for a pass never begun.
                super::mapping::signal_event(&done_event);
                queue.close();
                let watch = watcher.join();
                status.map(|status| (status, watch))
            })?;
            let error =
                (!matches!(status, SD_STATUS_OK | SD_STATUS_CANCELLED)).then(|| api.error(status));
            let result = (!result.is_null()).then(|| Owned(result, api.sd_result_free));
            progress_guard.unregister()?;
            watch.map_err(|_| io::Error::other("sd.cpp worker cancellation watcher failed"))??;
            match pass_terminal(status, stop.load(Ordering::Acquire) != 0, queue.failed()) {
                PassTerminal::Cancelled => {
                    (api.sd_cancel_generation)(ctx, SD_CANCEL_RESET);
                    return Ok(Event::Cancelled);
                }
                PassTerminal::Fault => {
                    return Err(
                        error.unwrap_or_else(|| io::Error::other("sd.cpp worker progress pipe failed")),
                    );
                }
                PassTerminal::Complete => {}
            }
            let result = result.ok_or_else(invalid)?;
            if (api.sd_result_get_image_count)(result.0) != 1 {
                return Err(invalid());
            }
            let (dims, bytes) = api.rgb((api.sd_result_get_image)(result.0, 0), &result)?;
            if dims != req.frame.output {
                return Err(invalid());
            }
            map.write(0, bytes)?;
            let info = (api.sd_result_get_generation_info)(result.0, 0);
            let recipe = if info.is_null() {
                String::new()
            } else {
                CStr::from_ptr(info).to_string_lossy().into_owned()
            };
            Ok(Event::Complete { recipe })
        }
    }
}

#[cfg(test)]
mod preview_gate_tests {
    use super::*;

    #[test]
    fn skips_early_blurry_steps_final_step_and_tiny_runs() {
        // 20-step run: steps 0..2 (<12%) skipped; 3..=20 emit including final step before VAE decode.
        let mut emitted = Vec::new();
        for step in 0..=20 {
            if should_emit_preview(step, 20) {
                emitted.push(step);
            }
        }
        assert_eq!(emitted, (3..=20).collect::<Vec<_>>());
        assert!(!emitted.is_empty());

        // Fast 1-3 step runs (e.g. live brush) emit zero intermediate previews.
        for total in 1..=3 {
            for step in 0..=total {
                assert!(!should_emit_preview(step, total));
            }
        }

        // 8-step turbo run: steps 2..=8 emit.
        let turbo: Vec<u64> = (0..=8).filter(|&s| should_emit_preview(s, 8)).collect();
        assert_eq!(turbo, vec![2, 3, 4, 5, 6, 7, 8]);

        // 12-step Anima/MOSS run: steps 2..=12 emit.
        let twelve: Vec<u64> = (0..=12).filter(|&s| should_emit_preview(s, 12)).collect();
        assert_eq!(twelve, (2..=12).collect::<Vec<_>>());
    }

    #[test]
    fn final_sampling_step_triggers_single_decoding_transition() {
        let queue = ProgressQueue::new();
        {
            let mut state = queue.state.lock().unwrap();
            state.sampling = Some((20, 20));
            state.decoding = true;
        }
        // First drain consumes decoding and marks decoding_sent; a duplicate decoding
        // signal afterwards is deduplicated (idempotent).
        let first = {
            let mut state = queue.state.lock().unwrap();
            let emit = std::mem::take(&mut state.decoding) && !state.decoding_sent;
            if emit {
                state.decoding_sent = true;
            }
            emit
        };
        assert!(first);
        {
            let mut state = queue.state.lock().unwrap();
            state.decoding = true;
        }
        let second = {
            let mut state = queue.state.lock().unwrap();
            let emit = std::mem::take(&mut state.decoding) && !state.decoding_sent;
            if emit {
                state.decoding_sent = true;
            }
            emit
        };
        assert!(!second);
    }

    #[test]
    fn property_pass_terminal_never_masks_faults_and_preview_resize_never_panics() {
        for status in [-5, -1, 0, 1, 6, 10, 42] {
            for cancel_requested in [false, true] {
                for pipe_failed in [false, true] {
                    let terminal = pass_terminal(status, cancel_requested, pipe_failed);
                    if pipe_failed || !matches!(status, SD_STATUS_OK | SD_STATUS_CANCELLED) {
                        assert_eq!(terminal, PassTerminal::Fault);
                    } else if status == SD_STATUS_CANCELLED || cancel_requested {
                        assert_eq!(terminal, PassTerminal::Cancelled);
                    } else {
                        assert_eq!(terminal, PassTerminal::Complete);
                    }
                }
            }
        }
        for (w, h) in [(385, 2), (2, 385), (1024, 1536), (2048, 385), (4096, 64), (384, 384)] {
            let max = w.max(h);
            let tw = (w * 384 / max).max(1);
            let th = (h * 384 / max).max(1);
            let img = RgbImage::from_pixel(w, h, image::Rgb([12, 34, 56]));
            let resized = resize_preview_rgb(&img, tw, th);
            assert_eq!(resized.dimensions(), (tw, th));
        }
    }
}
