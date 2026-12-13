use libloading::Library;
use std::{
    ffi::{CStr, c_char, c_double, c_int, c_ulong, c_void},
    path::Path,
    ptr,
    sync::{Arc, Mutex, OnceLock},
};

type ImagePtr = *mut c_void;
type Unary = unsafe extern "C" fn(ImagePtr, *mut ImagePtr, ...) -> c_int;
type IntUnary = unsafe extern "C" fn(ImagePtr, *mut ImagePtr, c_int, ...) -> c_int;
type Getter = unsafe extern "C" fn(ImagePtr) -> c_int;
type LoadFile = unsafe extern "C" fn(*const c_char, *mut ImagePtr, ...) -> c_int;
type SaveBuffer = unsafe extern "C" fn(ImagePtr, *mut *mut c_void, *mut usize, ...) -> c_int;

pub(crate) struct Api {
    _library: Library,
    pub new_file: unsafe extern "C" fn(*const c_char, ...) -> ImagePtr,
    pub jpeg_file: LoadFile,
    pub webp_file: LoadFile,
    pub svg_file: LoadFile,
    pub pdf_file: LoadFile,
    pub jpeg_save: SaveBuffer,
    pub webp_save: SaveBuffer,
    pub width: Getter,
    pub height: Getter,
    pub format: Getter,
    pub interpretation: Getter,
    pub has_alpha: Getter,
    pub typeof_field: unsafe extern "C" fn(ImagePtr, *const c_char) -> usize,
    pub get_int: unsafe extern "C" fn(ImagePtr, *const c_char, *mut c_int) -> c_int,
    pub get_string: unsafe extern "C" fn(ImagePtr, *const c_char, *mut *const c_char) -> c_int,
    pub copy_memory: unsafe extern "C" fn(ImagePtr) -> ImagePtr,
    pub is_sequential: Getter,
    pub remove: unsafe extern "C" fn(ImagePtr, *const c_char) -> c_int,
    pub copy: Unary,
    pub cast: IntUnary,
    pub colourspace: IntUnary,
    pub autorot: Unary,
    pub premultiply: Unary,
    pub unpremultiply: Unary,
    pub flatten: Unary,
    pub resize: unsafe extern "C" fn(ImagePtr, *mut ImagePtr, c_double, ...) -> c_int,
    pub crop:
        unsafe extern "C" fn(ImagePtr, *mut ImagePtr, c_int, c_int, c_int, c_int, ...) -> c_int,
    pub icc: unsafe extern "C" fn(ImagePtr, *mut ImagePtr, *const c_char, ...) -> c_int,
    pub unref: unsafe extern "C" fn(*mut c_void),
    pub free: unsafe extern "C" fn(*mut c_void),
    pub realloc: unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void,
    pub progress: unsafe extern "C" fn(ImagePtr, c_int),
    pub kill: unsafe extern "C" fn(ImagePtr, c_int),
    pub signal: unsafe extern "C" fn(
        ImagePtr,
        *const c_char,
        unsafe extern "C" fn(),
        *mut c_void,
        *const c_void,
        c_int,
    ) -> c_ulong,
    pub disconnect: unsafe extern "C" fn(ImagePtr, c_ulong),
    error: unsafe extern "C" fn() -> *const c_char,
    error_copy: Option<unsafe extern "C" fn() -> *mut c_char>,
    clear_error: unsafe extern "C" fn(),
    error_lock: Mutex<()>,
    pub srgb: c_int,
    pub rgb16: c_int,
    pub grey16: c_int,
    pub labs: c_int,
    pub cmyk: c_int,
    pub background: c_int,
    pub lanczos3: c_int,
}

pub(crate) fn get(path: &Path) -> std::result::Result<Arc<Api>, String> {
    // GLib registers process-wide types and callbacks into this DLL. Keep the
    // module mapped for the process lifetime; individual images are still freed.
    static API: OnceLock<(std::path::PathBuf, Arc<Api>)> = OnceLock::new();
    static LOADING: Mutex<()> = Mutex::new(());
    let key = crate::file_paths::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let matches_loaded = |(loaded, api): &(std::path::PathBuf, Arc<Api>)| {
        let same = if cfg!(windows) {
            loaded.to_string_lossy().eq_ignore_ascii_case(&key.to_string_lossy())
        } else {
            *loaded == key
        };
        if same {
            Ok(api.clone())
        } else {
            Err("libvips is already initialized from a different library path".into())
        }
    };
    if let Some(entry) = API.get() {
        return matches_loaded(entry);
    }
    let _loading = LOADING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = API.get() {
        return matches_loaded(entry);
    }
    let api = Arc::new(Api::load(path)?);
    let _ = API.set((key, api.clone()));
    Ok(api)
}
impl Api {
    fn load(path: &Path) -> std::result::Result<Self, String> {
        let library = super::library::open(path)?;
        macro_rules! symbol {
            ($name:literal, $ty:ty) => {
                unsafe {
                    *library
                        .get::<$ty>(concat!($name, "\0").as_bytes())
                        .map_err(|_| format!("Missing native symbol {}", $name))?
                }
            };
        }
        // Resolve every required symbol BEFORE calling vips_init so a missing
        // symbol fails cleanly before GLib registers process-global types.
        let init = symbol!("vips_init", unsafe extern "C" fn(*const c_char) -> c_int);
        let cache = symbol!("vips_cache_set_max", unsafe extern "C" fn(c_int));
        let concurrency = symbol!("vips_concurrency_set", unsafe extern "C" fn(c_int));
        let nick = symbol!(
            "vips_enum_from_nick",
            unsafe extern "C" fn(*const c_char, usize, *const c_char) -> c_int
        );
        let interpretation = symbol!(
            "vips_interpretation_get_type",
            unsafe extern "C" fn() -> usize
        );
        let extend = symbol!("vips_extend_get_type", unsafe extern "C" fn() -> usize);
        let kernel = symbol!("vips_kernel_get_type", unsafe extern "C" fn() -> usize);
        let new_file = symbol!(
            "vips_image_new_from_file",
            unsafe extern "C" fn(*const c_char, ...) -> ImagePtr
        );
        let jpeg_file = symbol!("vips_jpegload", LoadFile);
        let webp_file = symbol!("vips_webpload", LoadFile);
        let svg_file = symbol!("vips_svgload", LoadFile);
        let pdf_file = symbol!("vips_pdfload", LoadFile);
        let jpeg_save = symbol!("vips_jpegsave_buffer", SaveBuffer);
        let webp_save = symbol!("vips_webpsave_buffer", SaveBuffer);
        let width = symbol!("vips_image_get_width", Getter);
        let height = symbol!("vips_image_get_height", Getter);
        let format = symbol!("vips_image_get_format", Getter);
        let image_interpretation = symbol!("vips_image_get_interpretation", Getter);
        let has_alpha = symbol!("vips_image_hasalpha", Getter);
        let typeof_field = symbol!(
            "vips_image_get_typeof",
            unsafe extern "C" fn(ImagePtr, *const c_char) -> usize
        );
        let get_int = symbol!(
            "vips_image_get_int",
            unsafe extern "C" fn(ImagePtr, *const c_char, *mut c_int) -> c_int
        );
        let get_string = symbol!(
            "vips_image_get_string",
            unsafe extern "C" fn(ImagePtr, *const c_char, *mut *const c_char) -> c_int
        );
        let copy_memory = symbol!(
            "vips_image_copy_memory",
            unsafe extern "C" fn(ImagePtr) -> ImagePtr
        );
        let is_sequential = symbol!("vips_image_is_sequential", Getter);
        let remove = symbol!(
            "vips_image_remove",
            unsafe extern "C" fn(ImagePtr, *const c_char) -> c_int
        );
        let copy = symbol!("vips_copy", Unary);
        let cast = symbol!("vips_cast", IntUnary);
        let colourspace = symbol!("vips_colourspace", IntUnary);
        let autorot = symbol!("vips_autorot", Unary);
        let premultiply = symbol!("vips_premultiply", Unary);
        let unpremultiply = symbol!("vips_unpremultiply", Unary);
        let flatten = symbol!("vips_flatten", Unary);
        let resize = symbol!(
            "vips_resize",
            unsafe extern "C" fn(ImagePtr, *mut ImagePtr, c_double, ...) -> c_int
        );
        let crop = symbol!(
            "vips_extract_area",
            unsafe extern "C" fn(
                ImagePtr,
                *mut ImagePtr,
                c_int,
                c_int,
                c_int,
                c_int,
                ...
            ) -> c_int
        );
        let icc = symbol!(
            "vips_icc_transform",
            unsafe extern "C" fn(ImagePtr, *mut ImagePtr, *const c_char, ...) -> c_int
        );
        let unref = symbol!("g_object_unref", unsafe extern "C" fn(*mut c_void));
        let free = symbol!("g_free", unsafe extern "C" fn(*mut c_void));
        let realloc = symbol!(
            "g_realloc",
            unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void
        );
        let progress = symbol!(
            "vips_image_set_progress",
            unsafe extern "C" fn(ImagePtr, c_int)
        );
        let kill = symbol!("vips_image_set_kill", unsafe extern "C" fn(ImagePtr, c_int));
        let signal = symbol!(
            "g_signal_connect_data",
            unsafe extern "C" fn(
                ImagePtr,
                *const c_char,
                unsafe extern "C" fn(),
                *mut c_void,
                *const c_void,
                c_int,
            ) -> c_ulong
        );
        let disconnect = symbol!(
            "g_signal_handler_disconnect",
            unsafe extern "C" fn(ImagePtr, c_ulong)
        );
        let error = symbol!("vips_error_buffer", unsafe extern "C" fn() -> *const c_char);
        let error_copy = unsafe {
            library
                .get::<unsafe extern "C" fn() -> *mut c_char>(b"vips_error_buffer_copy\0")
                .ok()
                .map(|sym| *sym)
        };
        let clear_error = symbol!("vips_error_clear", unsafe extern "C" fn());

        if unsafe { init(c"huiyu-runtime".as_ptr()) } != 0 {
            return Err("libvips initialization failed".into());
        }
        // Disabling operation caching prevents graphs from retaining temporary
        // input files after a request ends.
        unsafe {
            cache(0);
            concurrency(
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(1)
                    .min(4) as c_int,
            );
        }
        let enum_value = |kind: unsafe extern "C" fn() -> usize, name: &CStr| unsafe {
            nick(c"huiyu".as_ptr(), kind(), name.as_ptr())
        };
        let result = Self {
            new_file,
            jpeg_file,
            webp_file,
            svg_file,
            pdf_file,
            jpeg_save,
            webp_save,
            width,
            height,
            format,
            interpretation: image_interpretation,
            has_alpha,
            typeof_field,
            get_int,
            get_string,
            copy_memory,
            is_sequential,
            remove,
            copy,
            cast,
            colourspace,
            autorot,
            premultiply,
            unpremultiply,
            flatten,
            resize,
            crop,
            icc,
            unref,
            free,
            realloc,
            progress,
            kill,
            signal,
            disconnect,
            error,
            error_copy,
            clear_error,
            error_lock: Mutex::new(()),
            srgb: enum_value(interpretation, c"srgb"),
            rgb16: enum_value(interpretation, c"rgb16"),
            grey16: enum_value(interpretation, c"grey16"),
            labs: enum_value(interpretation, c"labs"),
            cmyk: enum_value(interpretation, c"cmyk"),
            background: enum_value(extend, c"background"),
            lanczos3: enum_value(kernel, c"lanczos3"),
            _library: library,
        };
        if [
            result.srgb,
            result.rgb16,
            result.grey16,
            result.labs,
            result.cmyk,
            result.background,
            result.lanczos3,
        ]
        .iter()
        .any(|n| *n < 0)
        {
            // vips_init already registered process-wide GLib types into this DLL;
            // keep it mapped rather than unloading active GLib type tables.
            std::mem::forget(result._library);
            return Err("Unsupported libvips enum API".into());
        }
        Ok(result)
    }
    pub fn failure(&self) -> String {
        if let Some(copy_fn) = self.error_copy {
            // vips_error_buffer_copy atomically copies and clears the global buffer
            // under libvips's internal error mutex, returning a caller-owned buffer.
            let pointer = unsafe { copy_fn() };
            if pointer.is_null() {
                return "libvips operation failed".into();
            }
            let message = unsafe { CStr::from_ptr(pointer).to_string_lossy().into_owned() };
            unsafe {
                (self.free)(pointer.cast());
            }
            return if message.is_empty() {
                "libvips operation failed".into()
            } else {
                message
            };
        }
        let _guard = self.error_lock.lock().unwrap_or_else(|e| e.into_inner());
        let message = unsafe {
            let pointer = (self.error)();
            if pointer.is_null() {
                "libvips operation failed".into()
            } else {
                CStr::from_ptr(pointer).to_string_lossy().into_owned()
            }
        };
        unsafe {
            (self.clear_error)();
        }
        message
    }
    pub fn image(
        &self,
        work: impl FnOnce(*mut ImagePtr) -> c_int,
    ) -> std::result::Result<Image<'_>, String> {
        let mut out = ptr::null_mut();
        if work(&mut out) != 0 || out.is_null() {
            if !out.is_null() {
                unsafe {
                    (self.unref)(out);
                }
            }
            return Err(self.failure());
        }
        Ok(Image {
            pointer: out,
            api: self,
        })
    }
    pub fn wrap(&self, pointer: ImagePtr) -> std::result::Result<Image<'_>, String> {
        if pointer.is_null() {
            Err(self.failure())
        } else {
            Ok(Image { pointer, api: self })
        }
    }
}
pub(crate) struct Image<'a> {
    pub pointer: ImagePtr,
    pub api: &'a Api,
}
impl Drop for Image<'_> {
    fn drop(&mut self) {
        unsafe {
            (self.api.unref)(self.pointer);
        }
    }
}
