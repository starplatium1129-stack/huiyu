//! Opaque upscaler ABI from stable-diffusion.h at 6f3aac6.
#![cfg(any(windows, test))]

use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

const IDLE: Duration = Duration::from_secs(300);
const SD_TENSOR_U8: i32 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Key {
    pub runtime_dir: PathBuf,
    pub backend: String,
    pub model: PathBuf,
    pub sha256: String,
    pub tile: u32,
    pub direct: bool,
}

struct Resident<T> {
    key: Key,
    last_used: Instant,
    value: T,
}

fn evict_if_stale<T>(slot: &mut Option<Resident<T>>, key: Option<&Key>, now: Instant) {
    if slot.as_ref().is_some_and(|entry| {
        now.duration_since(entry.last_used) >= IDLE || key.is_some_and(|key| *key != entry.key)
    }) {
        *slot = None;
    }
}

fn tensor_size(kind: i32, shape: &[i64], bytes: usize, width: u32, height: u32) -> Option<usize> {
    let expected = (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(3)?;
    (kind == SD_TENSOR_U8
        && shape == [3, i64::from(width), i64::from(height)]
        && bytes == expected
        && expected > 0
        && expected <= isize::MAX as usize)
        .then_some(expected)
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::protocol_error;
    use huiyu_runtime_distribution::sd_cpp_files::FileLease;
    use huiyu_core::error::{ApiError, Result};
    use image::RgbImage;
    use libloading::os::windows::{
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
    };
    use std::{
        collections::HashMap,
        ffi::{CStr, CString, c_char, c_int, c_void},
        path::Path,
        ptr::NonNull,
        sync::{Arc, LazyLock, Mutex},
    };
    use tokio_util::sync::CancellationToken;
    use windows_sys::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetModuleHandleW, GetProcAddress,
    };

    const SD_STATUS_OK: c_int = 0;
    const SD_STATUS_OUT_OF_MEMORY: c_int = 6;

    macro_rules! opaque {
        ($($name:ident),+ $(,)?) => {$(
            #[repr(C)]
            struct $name { _opaque: [u8; 0] }
        )+};
    }
    opaque!(Tensor, Opt, Upscaler, Images);

    macro_rules! symbols {
        ($($name:ident: $ty:ty),+ $(,)?) => {
            struct Api { $($name: $ty),+ }
            impl Api {
                fn load(library: &Library) -> Option<Self> {
                    // SAFETY: the pinned library's C ABI declares each signature below.
                    unsafe { Some(Self { $($name: *library.get::<$ty>(concat!(stringify!($name), "\0").as_bytes()).ok()?),+ }) }
                }
            }
        };
    }

    symbols! {
        sd_get_last_error: unsafe extern "C" fn() -> *const c_char,
        sd_tensor_create: unsafe extern "C" fn(i32, usize, *const i64, *const c_void, usize) -> *mut Tensor,
        sd_tensor_free: unsafe extern "C" fn(*mut Tensor),
        sd_tensor_type: unsafe extern "C" fn(*const Tensor) -> i32,
        sd_tensor_rank: unsafe extern "C" fn(*const Tensor) -> usize,
        sd_tensor_dim: unsafe extern "C" fn(*const Tensor, usize) -> i64,
        sd_tensor_byte_size: unsafe extern "C" fn(*const Tensor) -> usize,
        sd_tensor_data: unsafe extern "C" fn(*const Tensor) -> *const c_void,
        sd_upscaler_opt_create: unsafe extern "C" fn() -> *mut Opt,
        sd_upscale_opt_create: unsafe extern "C" fn() -> *mut Opt,
        sd_opt_free: unsafe extern "C" fn(*mut Opt),
        sd_opt_set_string: unsafe extern "C" fn(*mut Opt, *const c_char, *const c_char) -> c_int,
        sd_opt_set_int: unsafe extern "C" fn(*mut Opt, *const c_char, i64) -> c_int,
        sd_opt_set_bool: unsafe extern "C" fn(*mut Opt, *const c_char, bool) -> c_int,
        sd_opt_set_tensor: unsafe extern "C" fn(*mut Opt, *const c_char, *const Tensor) -> c_int,
        sd_upscaler_create: unsafe extern "C" fn(*const Opt, *mut *mut Upscaler) -> c_int,
        sd_upscaler_free: unsafe extern "C" fn(*mut Upscaler),
        sd_upscale: unsafe extern "C" fn(*mut Upscaler, *const Opt, *mut *mut Images) -> c_int,
        sd_upscaler_get_scale: unsafe extern "C" fn(*const Upscaler) -> c_int,
        sd_result_get_image_count: unsafe extern "C" fn(*const Images) -> usize,
        sd_result_get_image: unsafe extern "C" fn(*const Images, usize) -> *const Tensor,
        sd_result_free: unsafe extern "C" fn(*mut Images),
    }

    struct Dll {
        api: Api,
        registered_backends: Mutex<std::collections::HashSet<String>>,
        _library: Library,
        backends: Mutex<Vec<Library>>,
        runtime_leases: Mutex<Vec<FileLease>>,
    }

    impl Dll {
        fn ensure_backend(
            &self,
            dir: &Path,
            backend: &str,
            leases: &mut Vec<FileLease>,
        ) -> bool {
            let mut registered = self
                .registered_backends
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if registered.contains(backend) {
                return true;
            }
            if !dll_names_unambiguous(leases) {
                return false;
            }
            let Some((loaded, ready)) = register_backends(dir, backend, leases) else {
                return false;
            };
            self.backends
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .extend(loaded);
            self.runtime_leases
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .extend(std::mem::take(leases));
            if ready {
                registered.insert(backend.to_owned());
            }
            ready
        }
    }

    fn open_library(path: &Path) -> Option<Library> {
        // SAFETY: production callers provide an absolute DLL path verified and pinned
        // by verify_runtime_dir. Dependencies are restricted to that directory and System32.
        unsafe {
            Library::load_with_flags(
                path,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        }
        .ok()
    }

    fn load_library(path: &Path) -> Option<(Library, Api)> {
        let library = open_library(path)?;
        let api = Api::load(&library)?;
        Some((library, api))
    }

    fn dll_names_unambiguous(leases: &[FileLease]) -> bool {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        leases
            .iter()
            .filter(|lease| {
                lease
                    .path()
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("dll"))
            })
            .all(|lease| {
                let name: Vec<_> = lease
                    .path()
                    .file_name()
                    .unwrap()
                    .encode_wide()
                    .chain([0])
                    .collect();
                let mut filename = vec![0; 32768];
                // SAFETY: valid NUL-terminated DLL name and bounded output buffer.
                unsafe {
                    let handle = GetModuleHandleW(name.as_ptr());
                    if handle.is_null() {
                        return true;
                    }
                    let length =
                        GetModuleFileNameW(handle, filename.as_mut_ptr(), filename.len() as u32)
                            as usize;
                    length > 0
                        && length < filename.len()
                        && PathBuf::from(std::ffi::OsString::from_wide(&filename[..length]))
                            .canonicalize()
                            .ok()
                            .zip(lease.path().canonicalize().ok())
                            .is_some_and(|(loaded, expected)| loaded == expected)
                }
            })
    }

    fn register_backends(
        dir: &Path,
        backend: &str,
        leases: &[FileLease],
    ) -> Option<(Vec<Library>, bool)> {
        // The release uses dynamic GGML backends. Its default discovery scans the
        // executable directory, cwd and GGML_BACKEND_PATH. Register the verified
        // CPU and accelerator before invoking sd_upscaler_create so it skips that scan.
        let cpu_dll = if std::is_x86_feature_detected!("avx2")
            && std::is_x86_feature_detected!("fma")
            && leases.iter().any(|lease| {
                lease
                    .path()
                    .file_name()
                    .is_some_and(|name| name == "ggml-cpu-haswell.dll")
            })
        {
            "ggml-cpu-haswell.dll"
        } else {
            "ggml-cpu-x64.dll"
        };
        let names = [
            "ggml.dll",
            cpu_dll,
            match backend {
                "cuda0" => "ggml-cuda.dll",
                "vulkan0" => "ggml-vulkan.dll",
                _ => return None,
            },
        ];
        let mut libraries = Vec::new();
        let mut paths = Vec::new();
        for name in names {
            let path = dir.join(name);
            if !leases
                .iter()
                .any(|lease| lease.path().file_name() == path.file_name())
            {
                return None;
            }
            paths.push(CString::new(path.to_str()?).ok()?);
            libraries.push(open_library(&path)?);
        }
        let handle = libraries.remove(0).into_raw();
        // SAFETY: resolve the independent GGML registration entry point on the
        // pinned ggml.dll handle. No GGML structs cross the boundary. Each module
        // is already loaded with restricted flags and its path remains leased.
        let ready = unsafe {
            let register =
                GetProcAddress(handle as *mut c_void, c"ggml_backend_load".as_ptr().cast());
            libraries.push(Library::from_raw(handle));
            let register: unsafe extern "C" fn(*const c_char) -> *mut c_void =
                std::mem::transmute(register?);
            paths[1..]
                .iter()
                .all(|path| !register(path.as_ptr()).is_null())
        };
        // Even on partial registration, GGML may have retained a module. Keep
        // its leases alongside the loaded library for the lifetime of the process.
        Some((libraries, ready))
    }

    struct Owned<T>(NonNull<T>, unsafe extern "C" fn(*mut T));

    impl<T> Owned<T> {
        fn new(ptr: *mut T, free: unsafe extern "C" fn(*mut T)) -> Option<Self> {
            Some(Self(NonNull::new(ptr)?, free))
        }

        fn ptr(&self) -> *mut T {
            self.0.as_ptr()
        }
    }

    impl<T> Drop for Owned<T> {
        fn drop(&mut self) {
            // SAFETY: constructed only from a newly owned handle and its corresponding destructor.
            unsafe { (self.1)(self.ptr()) }
        }
    }

    struct Model {
        upscaler: Owned<Upscaler>,
        dll: Arc<Dll>,
        _model_lease: Arc<FileLease>,
        idle: CancellationToken,
    }

    // SAFETY: the global mutex serializes all access, including destruction. No
    // thread-local API state or borrowed C buffers travel with the upscaler.
    unsafe impl Send for Model {}

    impl Drop for Model {
        fn drop(&mut self) {
            self.idle.cancel();
        }
    }

    static RESIDENT: Mutex<Option<Resident<Model>>> = Mutex::new(None);
    static LIBRARIES: LazyLock<Mutex<HashMap<PathBuf, Arc<Dll>>>> = LazyLock::new(Mutex::default);

    pub fn evict_resident() {
        *RESIDENT.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }

    pub fn active_or_resident() -> bool {
        RESIDENT.try_lock().map_or(true, |slot| slot.is_some())
    }

    fn arm_idle_timer(entry: &mut Resident<Model>) {
        entry.last_used = Instant::now();
        entry.value.idle.cancel();
        let deadline = tokio::time::Instant::now() + IDLE;
        let idle = CancellationToken::new();
        entry.value.idle = idle.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = idle.cancelled() => return,
                _ = tokio::time::sleep_until(deadline) => {}
            }
            let _ = tokio::task::spawn_blocking(move || {
                let mut slot = RESIDENT.lock().unwrap_or_else(|error| error.into_inner());
                if !idle.is_cancelled() {
                    evict_if_stale(&mut slot, None, Instant::now());
                }
            })
            .await;
        });
    }

    pub enum Run {
        FfiFallback,
        Completed {
            image: RgbImage,
            cache_hit: bool,
            tile: u32,
            direct: bool,
        },
    }

    struct Failure {
        status: c_int,
        diagnostic: String,
    }

    impl Api {
        fn failure(&self, status: c_int) -> Failure {
            // SAFETY: the diagnostic is a thread-local C string, copied before another API call.
            let diagnostic = unsafe {
                let message = (self.sd_get_last_error)();
                if message.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr(message)
                        .to_string_lossy()
                        .chars()
                        .take(350)
                        .collect()
                }
            };
            Failure { status, diagnostic }
        }

        fn check(&self, status: c_int) -> std::result::Result<(), Failure> {
            if status == SD_STATUS_OK {
                Ok(())
            } else {
                Err(self.failure(status))
            }
        }

        fn model(
            &self,
            path: &CStr,
            backend: &CStr,
            tile: u32,
            direct: bool,
        ) -> std::result::Result<Owned<Upscaler>, Failure> {
            // SAFETY: options and return handles are owned here and freed by their C destructors.
            unsafe {
                let opt = Owned::new((self.sd_upscaler_opt_create)(), self.sd_opt_free)
                    .ok_or_else(|| self.failure(SD_STATUS_OUT_OF_MEMORY))?;
                self.check((self.sd_opt_set_string)(
                    opt.ptr(),
                    c"model_path".as_ptr(),
                    path.as_ptr(),
                ))?;
                self.check((self.sd_opt_set_string)(
                    opt.ptr(),
                    c"backend".as_ptr(),
                    backend.as_ptr(),
                ))?;
                self.check((self.sd_opt_set_int)(
                    opt.ptr(),
                    c"tile_size".as_ptr(),
                    i64::from(tile),
                ))?;
                if direct {
                    self.check((self.sd_opt_set_bool)(opt.ptr(), c"conv_direct".as_ptr(), true))?;
                }
                let mut ptr = std::ptr::null_mut();
                let status = (self.sd_upscaler_create)(opt.ptr(), &mut ptr);
                let model = Owned::new(ptr, self.sd_upscaler_free);
                self.check(status)?;
                model.ok_or_else(|| self.failure(status))
            }
        }

        fn upscale(
            &self,
            model: &Owned<Upscaler>,
            input: &RgbImage,
            target: Option<(u32, u32)>,
            cancel: &CancellationToken,
        ) -> std::result::Result<RgbImage, Failure> {
            // SAFETY: all pointed-to inputs remain valid during these calls. The result
            // owns its image tensor until after the validated byte slice is copied.
            unsafe {
                let scale = (self.sd_upscaler_get_scale)(model.ptr());
                if scale != 4 {
                    return Err(self.failure(SD_STATUS_OK));
                }
                let shape = [3, i64::from(input.width()), i64::from(input.height())];
                let pixels = input.as_raw();
                let tensor = Owned::new(
                    (self.sd_tensor_create)(
                        SD_TENSOR_U8,
                        3,
                        shape.as_ptr(),
                        pixels.as_ptr().cast(),
                        pixels.len(),
                    ),
                    self.sd_tensor_free,
                )
                .ok_or_else(|| self.failure(SD_STATUS_OUT_OF_MEMORY))?;
                let opt = Owned::new((self.sd_upscale_opt_create)(), self.sd_opt_free)
                    .ok_or_else(|| self.failure(SD_STATUS_OUT_OF_MEMORY))?;
                self.check((self.sd_opt_set_tensor)(
                    opt.ptr(),
                    c"image".as_ptr(),
                    tensor.ptr(),
                ))?;
                drop(tensor);
                let mut ptr = std::ptr::null_mut();
                let status = (self.sd_upscale)(model.ptr(), opt.ptr(), &mut ptr);
                let result = Owned::new(ptr, self.sd_result_free);
                self.check(status)?;
                let invalid = || Failure {
                    status: SD_STATUS_OK,
                    diagnostic: "Invalid 4× RGB upscaler output".into(),
                };
                let result = result.ok_or_else(invalid)?;
                if (self.sd_result_get_image_count)(result.ptr()) != 1 {
                    return Err(invalid());
                }
                let image = (self.sd_result_get_image)(result.ptr(), 0);
                if image.is_null() || (self.sd_tensor_rank)(image) != 3 {
                    return Err(invalid());
                }
                let shape = [0, 1, 2].map(|axis| (self.sd_tensor_dim)(image, axis));
                let width = input
                    .width()
                    .checked_mul(scale as u32)
                    .ok_or_else(invalid)?;
                let height = input
                    .height()
                    .checked_mul(scale as u32)
                    .ok_or_else(invalid)?;
                let size = tensor_size(
                    (self.sd_tensor_type)(image),
                    &shape,
                    (self.sd_tensor_byte_size)(image),
                    width,
                    height,
                )
                .ok_or_else(invalid)?;
                let data = (self.sd_tensor_data)(image).cast::<u8>();
                if data.is_null() {
                    return Err(invalid());
                }
                let raw = std::slice::from_raw_parts(data, size);
                if let Some((dst_w, dst_h)) = target {
                    let resized = huiyu_core::image_resize::resize_raw::<3>(
                        raw,
                        (width, height),
                        (dst_w, dst_h),
                        huiyu_core::image_resize::Filter::Lanczos3,
                        huiyu_core::image_resize::Workers::Parallel,
                        cancel,
                    )
                    .ok_or_else(|| Failure {
                        status: SD_STATUS_CANCELLED,
                        diagnostic: "Cancelled during Lanczos resize".into(),
                    })?;
                    RgbImage::from_raw(dst_w, dst_h, resized).ok_or_else(invalid)
                } else {
                    RgbImage::from_raw(width, height, raw.to_vec()).ok_or_else(invalid)
                }
            }
        }
    }

    const SD_STATUS_CANCELLED: c_int = -1;

    /// Call from a blocking worker with leases from the managed sd.cpp runtime.
    pub fn run(
        key: Key,
        input: &RgbImage,
        runtime_leases: &mut Vec<FileLease>,
        model_lease: &Arc<FileLease>,
        cancel: &CancellationToken,
    ) -> Result<Run> {
        run_impl(key, input, None, runtime_leases, model_lease, cancel)
    }

    /// Runs ESRGAN 4x and Lanczos-resizes directly from the C tensor slice,
    /// avoiding a 49-113 MiB intermediate full-resolution RGB heap copy.
    pub fn run_resized(
        key: Key,
        input: &RgbImage,
        target: (u32, u32),
        runtime_leases: &mut Vec<FileLease>,
        model_lease: &Arc<FileLease>,
        cancel: &CancellationToken,
    ) -> Result<Run> {
        run_impl(key, input, Some(target), runtime_leases, model_lease, cancel)
    }

    fn run_impl(
        mut key: Key,
        input: &RgbImage,
        target: Option<(u32, u32)>,
        runtime_leases: &mut Vec<FileLease>,
        model_lease: &Arc<FileLease>,
        cancel: &CancellationToken,
    ) -> Result<Run> {
        let mut slot = RESIDENT.lock().unwrap_or_else(|error| error.into_inner());
        huiyu_runtime_distribution::verified_file::stopped(cancel)?;
        let path = key.runtime_dir.join("stable-diffusion.dll");
        let same_path = |a: &Path, b: &Path| {
            a == b || a.canonicalize().ok().zip(b.canonicalize().ok()).is_some_and(|(a, b)| a == b)
        };
        if !runtime_leases.iter().all(FileLease::valid) || !model_lease.valid()
            || !same_path(&key.model, model_lease.path())
            || !runtime_leases.iter().all(|lease| {
                lease.path().parent().is_some_and(|dir| same_path(dir, &key.runtime_dir))
            })
        {
            *slot = None;
            return Err(ApiError::new(
                503,
                "MODEL_INVALID",
                "ESRGAN files changed during verification",
            ));
        }
        if !runtime_leases.iter().any(|lease| same_path(lease.path(), &path)) {
            *slot = None;
            return Ok(Run::FfiFallback);
        }
        let mut libraries = LIBRARIES.lock().unwrap_or_else(|error| error.into_inner());
        let dll = if let Some(dll) = libraries.get(&path) {
            Some(dll.clone())
        } else if dll_names_unambiguous(runtime_leases)
            && let Some((library, api)) = load_library(&path)
        {
            let dll = Arc::new(Dll {
                api,
                registered_backends: Mutex::default(),
                _library: library,
                backends: Mutex::default(),
                runtime_leases: Mutex::default(),
            });
            libraries.insert(path, dll.clone());
            Some(dll)
        } else {
            None
        };
        drop(libraries);
        let Some(dll) = dll.filter(|dll| dll.ensure_backend(&key.runtime_dir, &key.backend, runtime_leases)) else {
            *slot = None;
            return Ok(Run::FfiFallback);
        };
        let model_path = CString::new(key.model.to_str().ok_or_else(protocol_error)?)
            .map_err(|_| protocol_error())?;
        let backend = CString::new(key.backend.as_str()).map_err(|_| protocol_error())?;
        // Retain a working 128px context on subsequent requests after a 256px OOM.
        evict_if_stale(&mut slot, None, Instant::now());
        if let Some(entry) = slot.as_ref().filter(|entry| entry.key.tile == 128) {
            key.tile = 128;
            if key != entry.key {
                key.tile = 256;
            }
        }
        loop {
            huiyu_runtime_distribution::verified_file::stopped(cancel)?;
            evict_if_stale(&mut slot, Some(&key), Instant::now());
            let cache_hit = slot.is_some();
            let value = (|| {
                if slot.is_none() {
                    let upscaler = dll.api.model(&model_path, &backend, key.tile, key.direct)?;
                    *slot = Some(Resident {
                        key: key.clone(),
                        last_used: Instant::now(),
                        value: Model {
                            upscaler,
                            dll: dll.clone(),
                            _model_lease: model_lease.clone(),
                            idle: CancellationToken::new(),
                        },
                    });
                }
                let entry = slot.as_mut().unwrap();
                let image = entry.value.dll.api.upscale(&entry.value.upscaler, input, target, cancel)?;
                arm_idle_timer(entry);
                Ok(image)
            })();
            match value {
                Ok(image) => {
                    huiyu_runtime_distribution::verified_file::stopped(cancel)?;
                    return Ok(Run::Completed {
                        image,
                        cache_hit,
                        tile: key.tile,
                        direct: key.direct,
                    });
                }
                Err(Failure {
                    status: SD_STATUS_CANCELLED,
                    ..
                }) => {
                    return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
                }
                Err(failure) if key.direct && !matches!(failure.status, SD_STATUS_OUT_OF_MEMORY | SD_STATUS_OK) => {
                    // Older backends may decline the direct convolution graph.
                    *slot = None;
                    key.direct = false;
                }
                Err(Failure {
                    status: SD_STATUS_OUT_OF_MEMORY,
                    ..
                }) if key.tile == 256 => {
                    *slot = None;
                    key.tile = 128;
                }
                Err(failure) => {
                    *slot = None;
                    let (status, code) = if failure.status == SD_STATUS_OUT_OF_MEMORY {
                        (503, "OUT_OF_MEMORY")
                    } else if failure.status == SD_STATUS_OK {
                        (502, "INVALID_MODEL_OUTPUT")
                    } else {
                        (502, "NATIVE_UPSCALE_FAILED")
                    };
                    return Err(ApiError::new(
                        status,
                        code,
                        format!("ESRGAN: {}", failure.diagnostic),
                    ));
                }
            }
        }
    }

    #[cfg(test)]
    #[test]
    fn falls_back_when_library_is_invalid_or_symbols_are_missing() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("stable-diffusion.dll");
        assert!(load_library(&path).is_none());
        std::fs::write(&path, b"not a PE DLL").unwrap();
        assert!(load_library(&path).is_none());
        let system = Library::open_already_loaded("kernel32.dll").unwrap();
        assert!(Api::load(&system).is_none());
    }

    #[tokio::test]
    #[ignore = "requires pinned CUDA/Vulkan runtime and Remacri under AICS_M5_ESRGAN_MODELS"]
    async fn real_esrgan_reuses_weights_and_releases_the_resident_model() {
        use huiyu_media::resources;
        use huiyu_runtime_distribution::sd_cpp_runtime as adapters;
        use huiyu_runtime_distribution::{sd_cpp_files::acquire_hashed_lease, sd_cpp_runtime::verify_runtime_dir};
        use image::Rgb;

        let root = PathBuf::from(std::env::var_os("AICS_M5_ESRGAN_MODELS").unwrap());
        tokio::task::spawn_blocking(move || {
            let cancel = CancellationToken::new();
            let variant = adapters::detect_sd_cpp_runtime(&root).expect("pinned runtime");
            let dir = root.join(&variant.directory);
            let model = root
                .join("upscale_models")
                .join(resources::REMACRI_FILE)
                .canonicalize()
                .unwrap();
            let image = RgbImage::from_fn(97, 71, |x, y| Rgb([x as u8, y as u8, (x + y) as u8]));
            let mut first = None;
            for expected_hit in [false, true] {
                let (runner, mut leases) =
                    verify_runtime_dir(&dir, &variant, "stable-diffusion.dll", &cancel).unwrap();
                let (model_lease, sha256) =
                    acquire_hashed_lease(&model, None, Some(256 * 1024 * 1024), &cancel).unwrap();
                let key = Key {
                    runtime_dir: runner.parent().unwrap().to_owned(),
                    backend: variant.backend.clone(),
                    model: model.clone(),
                    sha256,
                    tile: 256,
                    direct: false,
                };
                let Run::Completed {
                    image: raw,
                    cache_hit,
                    tile,
                    direct: false,
                } = run(key, &image, &mut leases, &Arc::new(model_lease), &cancel).unwrap()
                else {
                    panic!("pinned runtime fell back to the CLI");
                };
                assert_eq!(raw.dimensions(), (388, 284));
                assert_eq!(cache_hit, expected_hit);
                assert_eq!(tile, 256);
                assert!(active_or_resident());
                if let Some(first) = first.as_ref() {
                    assert_eq!(&raw, first);
                }
                first = Some(raw);
            }
            evict_resident();
            assert!(!active_or_resident());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires pinned CUDA/Vulkan runtime and MoSR under AICS_M5_ESRGAN_MODELS"]
    async fn real_mosr_upscales_with_direct_and_standard_conv() {
        use huiyu_media::resources;
        use huiyu_runtime_distribution::sd_cpp_runtime as adapters;
        use huiyu_runtime_distribution::{sd_cpp_files::acquire_hashed_lease, sd_cpp_runtime::verify_runtime_dir};
        use image::Rgb;

        let root = PathBuf::from(std::env::var_os("AICS_M5_ESRGAN_MODELS").unwrap());
        tokio::task::spawn_blocking(move || {
            let cancel = CancellationToken::new();
            let variant = adapters::detect_sd_cpp_runtime(&root).expect("pinned runtime");
            let dir = root.join(&variant.directory);
            let model = root
                .join("upscale_models")
                .join(resources::MOSR_FILE)
                .canonicalize()
                .unwrap();
            let image = RgbImage::from_fn(97, 71, |x, y| Rgb([(x * 2) as u8, (y * 3) as u8, (x + y) as u8]));
            let mut outputs = Vec::new();
            for direct in [true, false] {
                let (runner, mut leases) =
                    verify_runtime_dir(&dir, &variant, "stable-diffusion.dll", &cancel).unwrap();
                let (model_lease, sha256) =
                    acquire_hashed_lease(&model, None, Some(256 * 1024 * 1024), &cancel).unwrap();
                let key = Key {
                    runtime_dir: runner.parent().unwrap().to_owned(),
                    backend: variant.backend.clone(),
                    model: model.clone(),
                    sha256,
                    tile: 256,
                    direct,
                };
                let Run::Completed {
                    image: raw,
                    tile,
                    direct: actual_direct,
                    ..
                } = run_resized(key, &image, (144, 112), &mut leases, &Arc::new(model_lease), &cancel).unwrap()
                else {
                    panic!("pinned runtime fell back to the CLI for MoSR");
                };
                assert_eq!(raw.dimensions(), (144, 112));
                assert_eq!(tile, 256);
                let max_val = raw.as_raw().iter().copied().max().unwrap_or(0);
                assert!(max_val > 20, "MoSR output appears blank (max={max_val})");
                eprintln!("MoSR FFI ok: requested_direct={direct} actual_direct={actual_direct} max_val={max_val}");
                outputs.push(raw);
            }
            let max_diff = outputs[0]
                .as_raw()
                .iter()
                .zip(outputs[1].as_raw().iter())
                .map(|(&a, &b)| a.abs_diff(b))
                .max()
                .unwrap_or(0);
            eprintln!("MoSR direct vs standard max_diff={max_diff}");
            assert!(max_diff <= 4, "MoSR direct vs standard diverged: max_diff={max_diff}");
            evict_resident();
            assert!(!active_or_resident());
        })
        .await
        .unwrap();
    }
}

#[cfg(windows)]
pub use windows::{Run, run, run_resized};
#[cfg(windows)]
pub use windows::{active_or_resident, evict_resident};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_interleaved_rgb_shape_and_exact_byte_count() {
        assert_eq!(tensor_size(1, &[3, 12, 8], 288, 12, 8), Some(288));
        assert_eq!(tensor_size(1, &[12, 8, 3], 288, 12, 8), None);
        assert_eq!(tensor_size(1, &[3, 12, 8, 1], 288, 12, 8), None);
        assert_eq!(tensor_size(1, &[3, 12, 8], 287, 12, 8), None);
        assert_eq!(tensor_size(4, &[3, 12, 8], 288, 12, 8), None);
    }

    #[test]
    fn evicts_on_key_change_and_at_five_minutes() {
        let key = |backend: &str, tile| Key {
            runtime_dir: "runtime".into(),
            backend: backend.into(),
            model: "weights".into(),
            sha256: "sha256".into(),
            tile,
            direct: false,
        };
        let now = Instant::now();
        let resident = || {
            Some(Resident {
                key: key("cuda0", 256),
                last_used: now,
                value: 1,
            })
        };
        let mut slot = resident();
        evict_if_stale(
            &mut slot,
            Some(&key("cuda0", 256)),
            now + IDLE - Duration::from_secs(1),
        );
        assert_eq!(slot.as_ref().map(|entry| entry.value), Some(1));
        evict_if_stale(&mut slot, None, now + IDLE);
        assert!(slot.is_none());
        for different in [key("cuda0", 128), key("vulkan0", 256)] {
            let mut slot = resident();
            evict_if_stale(&mut slot, Some(&different), now);
            assert!(slot.is_none());
        }
    }
}
