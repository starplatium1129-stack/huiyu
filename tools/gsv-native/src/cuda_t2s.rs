//! Zero-dependency native CUDA Driver API + CUDA Graph T2S engine for Japanese GPT-SoVITS.
//!
//! Dynamically loads `nvcuda.dll` (bundled with every NVIDIA Windows driver — no CUDA Toolkit
//! or extra DLLs required) and JIT-compiles embedded universal `compute_75` PTX kernels.
//! Falls back cleanly to DirectML / CPU on non-NVIDIA GPUs or when `AICS_GSV_T2S_CUDA=0`.

#![allow(non_camel_case_types)]

use crate::onnx_weights::{AudioEmbedTable, T2SModelWeights};
use std::{
    ffi::{CStr, CString, c_char, c_int, c_uint, c_void},
    ptr,
    sync::OnceLock,
    time::Instant,
};

const T2S_PTX: &str = concat!(include_str!("t2s_kernels.ptx"), "\0");

type CUresult = c_int;
type CUdevice = c_int;
type CUcontext = *mut c_void;
type CUmodule = *mut c_void;
type CUfunction = *mut c_void;
type CUstream = *mut c_void;
type CUgraph = *mut c_void;
type CUgraphExec = *mut c_void;
type CUevent = *mut c_void;
type CUdeviceptr = u64;

const CUDA_SUCCESS: CUresult = 0;
const CU_STREAM_NON_BLOCKING: c_uint = 1;
const CU_STREAM_CAPTURE_MODE_RELAXED: c_int = 2;
const CU_EVENT_DEFAULT: c_uint = 0;
const CU_MEMHOSTALLOC_PORTABLE: c_uint = 1;

#[cfg(windows)]
unsafe extern "system" {
    fn LoadLibraryA(lpLibFileName: *const c_char) -> *mut c_void;
    fn GetProcAddress(hModule: *mut c_void, lpProcName: *const c_char) -> *mut c_void;
}

struct CudaApi {
    cu_init: unsafe extern "system" fn(c_uint) -> CUresult,
    cu_device_get: unsafe extern "system" fn(*mut CUdevice, c_int) -> CUresult,
    cu_device_primary_ctx_retain: unsafe extern "system" fn(*mut CUcontext, CUdevice) -> CUresult,
    cu_device_primary_ctx_release: unsafe extern "system" fn(CUdevice) -> CUresult,
    cu_ctx_set_current: unsafe extern "system" fn(CUcontext) -> CUresult,
    cu_module_load_data: unsafe extern "system" fn(*mut CUmodule, *const c_void) -> CUresult,
    cu_module_unload: unsafe extern "system" fn(CUmodule) -> CUresult,
    cu_module_get_function: unsafe extern "system" fn(*mut CUfunction, CUmodule, *const c_char) -> CUresult,
    cu_mem_alloc: unsafe extern "system" fn(*mut CUdeviceptr, usize) -> CUresult,
    cu_mem_free: unsafe extern "system" fn(CUdeviceptr) -> CUresult,
    cu_mem_host_alloc: unsafe extern "system" fn(*mut *mut c_void, usize, c_uint) -> CUresult,
    cu_mem_free_host: unsafe extern "system" fn(*mut c_void) -> CUresult,
    cu_memcpy_htod: unsafe extern "system" fn(CUdeviceptr, *const c_void, usize) -> CUresult,
    cu_memcpy_htod_async: unsafe extern "system" fn(CUdeviceptr, *const c_void, usize, CUstream) -> CUresult,
    cu_memcpy_dtoh_async: unsafe extern "system" fn(*mut c_void, CUdeviceptr, usize, CUstream) -> CUresult,
    cu_stream_create: unsafe extern "system" fn(*mut CUstream, c_uint) -> CUresult,
    cu_stream_destroy: unsafe extern "system" fn(CUstream) -> CUresult,
    cu_stream_synchronize: unsafe extern "system" fn(CUstream) -> CUresult,
    cu_event_create: unsafe extern "system" fn(*mut CUevent, c_uint) -> CUresult,
    cu_event_destroy: unsafe extern "system" fn(CUevent) -> CUresult,
    cu_event_record: unsafe extern "system" fn(CUevent, CUstream) -> CUresult,
    cu_event_elapsed_time: unsafe extern "system" fn(*mut f32, CUevent, CUevent) -> CUresult,
    cu_launch_kernel: unsafe extern "system" fn(
        CUfunction,
        c_uint,
        c_uint,
        c_uint,
        c_uint,
        c_uint,
        c_uint,
        c_uint,
        CUstream,
        *mut *mut c_void,
        *mut *mut c_void,
    ) -> CUresult,
    cu_stream_begin_capture: unsafe extern "system" fn(CUstream, c_int) -> CUresult,
    cu_stream_end_capture: unsafe extern "system" fn(CUstream, *mut CUgraph) -> CUresult,
    cu_graph_instantiate_with_flags: unsafe extern "system" fn(*mut CUgraphExec, CUgraph, u64) -> CUresult,
    cu_graph_launch: unsafe extern "system" fn(CUgraphExec, CUstream) -> CUresult,
    cu_graph_exec_destroy: unsafe extern "system" fn(CUgraphExec) -> CUresult,
    cu_graph_destroy: unsafe extern "system" fn(CUgraph) -> CUresult,
}

unsafe impl Send for CudaApi {}
unsafe impl Sync for CudaApi {}

static CUDA_API: OnceLock<Result<CudaApi, String>> = OnceLock::new();

#[cfg(windows)]
unsafe fn load_sym<T>(hmod: *mut c_void, name: &'static CStr) -> Result<T, String> {
    let p = unsafe { GetProcAddress(hmod, name.as_ptr()) };
    if p.is_null() {
        return Err(format!("nvcuda.dll missing symbol {:?}", name));
    }
    Ok(unsafe { std::mem::transmute_copy(&p) })
}

fn get_cuda_api() -> Result<&'static CudaApi, String> {
    let res = CUDA_API.get_or_init(|| {
        #[cfg(not(windows))]
        {
            return Err("native CUDA T2S is only enabled on Windows".into());
        }
        #[cfg(windows)]
        unsafe {
            let hmod = LoadLibraryA(c"nvcuda.dll".as_ptr());
            if hmod.is_null() {
                return Err("nvcuda.dll not available".into());
            }
            let api = CudaApi {
                cu_init: load_sym(hmod, c"cuInit")?,
                cu_device_get: load_sym(hmod, c"cuDeviceGet")?,
                cu_device_primary_ctx_retain: load_sym(hmod, c"cuDevicePrimaryCtxRetain")?,
                cu_device_primary_ctx_release: load_sym(hmod, c"cuDevicePrimaryCtxRelease_v2")?,
                cu_ctx_set_current: load_sym(hmod, c"cuCtxSetCurrent")?,
                cu_module_load_data: load_sym(hmod, c"cuModuleLoadData")?,
                cu_module_unload: load_sym(hmod, c"cuModuleUnload")?,
                cu_module_get_function: load_sym(hmod, c"cuModuleGetFunction")?,
                cu_mem_alloc: load_sym(hmod, c"cuMemAlloc_v2")?,
                cu_mem_free: load_sym(hmod, c"cuMemFree_v2")?,
                cu_mem_host_alloc: load_sym(hmod, c"cuMemHostAlloc")?,
                cu_mem_free_host: load_sym(hmod, c"cuMemFreeHost")?,
                cu_memcpy_htod: load_sym(hmod, c"cuMemcpyHtoD_v2")?,
                cu_memcpy_htod_async: load_sym(hmod, c"cuMemcpyHtoDAsync_v2")?,
                cu_memcpy_dtoh_async: load_sym(hmod, c"cuMemcpyDtoHAsync_v2")?,
                cu_stream_create: load_sym(hmod, c"cuStreamCreate")?,
                cu_stream_destroy: load_sym(hmod, c"cuStreamDestroy_v2")?,
                cu_stream_synchronize: load_sym(hmod, c"cuStreamSynchronize")?,
                cu_event_create: load_sym(hmod, c"cuEventCreate")?,
                cu_event_destroy: load_sym(hmod, c"cuEventDestroy_v2")?,
                cu_event_record: load_sym(hmod, c"cuEventRecord")?,
                cu_event_elapsed_time: load_sym(hmod, c"cuEventElapsedTime")?,
                cu_launch_kernel: load_sym(hmod, c"cuLaunchKernel")?,
                cu_stream_begin_capture: load_sym(hmod, c"cuStreamBeginCapture_v2")?,
                cu_stream_end_capture: load_sym(hmod, c"cuStreamEndCapture")?,
                cu_graph_instantiate_with_flags: load_sym(hmod, c"cuGraphInstantiateWithFlags")?,
                cu_graph_launch: load_sym(hmod, c"cuGraphLaunch")?,
                cu_graph_exec_destroy: load_sym(hmod, c"cuGraphExecDestroy")?,
                cu_graph_destroy: load_sym(hmod, c"cuGraphDestroy")?,
            };
            let rc = (api.cu_init)(0);
            if rc != CUDA_SUCCESS {
                return Err(format!("cuInit failed with code {rc}"));
            }
            Ok(api)
        }
    });
    res.as_ref().map_err(Clone::clone)
}

fn cu_check(rc: CUresult, op: &str) -> Result<(), String> {
    if rc == CUDA_SUCCESS {
        Ok(())
    } else {
        Err(format!("CUDA {op} failed (err={rc})"))
    }
}

struct DevBuf {
    ptr: CUdeviceptr,
    api: &'static CudaApi,
}

impl DevBuf {
    fn alloc(api: &'static CudaApi, bytes: usize) -> Result<Self, String> {
        let mut ptr: CUdeviceptr = 0;
        let sz = bytes.max(16);
        cu_check(unsafe { (api.cu_mem_alloc)(&mut ptr, sz) }, "cuMemAlloc")?;
        Ok(Self { ptr, api })
    }

    fn upload_slice<T>(api: &'static CudaApi, data: &[T]) -> Result<Self, String> {
        let bytes = std::mem::size_of_val(data);
        let buf = Self::alloc(api, bytes)?;
        if bytes > 0 {
            cu_check(
                unsafe { (api.cu_memcpy_htod)(buf.ptr, data.as_ptr().cast(), bytes) },
                "cuMemcpyHtoD",
            )?;
        }
        Ok(buf)
    }
}

impl Drop for DevBuf {
    fn drop(&mut self) {
        if self.ptr != 0 {
            unsafe {
                let _ = (self.api.cu_mem_free)(self.ptr);
            }
            self.ptr = 0;
        }
    }
}

struct GpuLayer {
    qkv_w: DevBuf,
    qkv_b: DevBuf,
    out_w: DevBuf,
    out_b: DevBuf,
    norm1_w: DevBuf,
    norm1_b: DevBuf,
    w1: DevBuf,
    b1: DevBuf,
    w2: DevBuf,
    b2: DevBuf,
    norm2_w: DevBuf,
    norm2_b: DevBuf,
}

struct PrimaryCtxGuard {
    api: &'static CudaApi,
    device: CUdevice,
}

impl Drop for PrimaryCtxGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.api.cu_device_primary_ctx_release)(self.device);
        }
    }
}

pub struct CudaT2S {
    api: &'static CudaApi,
    ctx: CUcontext,
    module: CUmodule,
    stream: CUstream,
    // Kernels
    fn_f32_to_f16: CUfunction,
    fn_audio_embed_step: CUfunction,
    fn_gemv_bias: CUfunction,
    fn_gemv_bias_large_k: CUfunction,
    fn_gemv_bias_relu: CUfunction,
    fn_gemv_logits: CUfunction,
    fn_gemm_prefill_bias: CUfunction,
    fn_gemm_prefill_bias_relu: CUfunction,
    fn_prefill_scatter_kv: CUfunction,
    fn_prefill_attn: CUfunction,
    fn_decode_step_attn: CUfunction,
    fn_ln1: CUfunction,
    fn_ln2: CUfunction,
    // Model params
    num_layers: usize,
    num_heads: usize,
    hidden_dim: usize,
    ffn_dim: usize,
    vocab_size: usize,
    max_seq: usize,
    prefill_cap: usize,
    ln_eps: f32,
    attn_scale: f32,
    audio_x_scale: f32,
    audio_alpha: f32,
    audio_vocab: usize,
    audio_pe_len: usize,
    // Weights
    layers: Vec<GpuLayer>,
    predict_w: DevBuf,
    predict_b: Option<DevBuf>,
    audio_word_emb: DevBuf,
    audio_pe: DevBuf,
    // KV cache & working scratch
    k_cache: DevBuf,
    v_cache: DevBuf,
    d_x_f32_in: DevBuf, // [prefill_cap, H] f32
    d_x_h: DevBuf,      // [prefill_cap, H] f16
    d_x_f: DevBuf,      // [prefill_cap, H] f32
    d_qkv: DevBuf,      // [prefill_cap, 3*H] f16
    d_attn: DevBuf,     // [prefill_cap, H] f16
    d_proj: DevBuf,     // [prefill_cap, H] f16
    d_mlp1: DevBuf,     // [prefill_cap, FFN] f16
    d_logits: DevBuf,   // [vocab] f32
    d_params: DevBuf,   // [3] i32: [token_id, y_pos, cache_pos]
    // Captured CUDA Graph for single-token decode + pinned host buffers
    step_graph: CUgraph,
    step_graph_exec: CUgraphExec,
    h_params: *mut i32,
    h_logits: *mut f32,
    ev_start: CUevent,
    ev_end: CUevent,
    profile_enabled: bool,
    // Must be last so all DevBuf fields drop before releasing the CUDA primary context.
    _ctx_guard: PrimaryCtxGuard,
}

impl CudaT2S {
    pub fn new(
        weights: &T2SModelWeights,
        audio_embed: &AudioEmbedTable,
        num_heads: usize,
        head_dim: usize,
        prefill_cap: usize,
        max_seq: usize,
    ) -> Result<Self, String> {
        if head_dim != 32
            || weights.hidden_dim != num_heads * 32
            || !weights.hidden_dim.is_multiple_of(512)
            || !weights.ffn_dim.is_multiple_of(512)
            || max_seq > 2048
        {
            return Err(format!(
                "unsupported T2S geometry for CUDA fast path (heads={num_heads}, head_dim={head_dim}, hidden={})",
                weights.hidden_dim
            ));
        }
        let t0 = Instant::now();
        let api = get_cuda_api()?;

        let mut device: CUdevice = 0;
        cu_check(unsafe { (api.cu_device_get)(&mut device, 0) }, "cuDeviceGet")?;
        let mut ctx: CUcontext = ptr::null_mut();
        cu_check(
            unsafe { (api.cu_device_primary_ctx_retain)(&mut ctx, device) },
            "cuDevicePrimaryCtxRetain",
        )?;
        cu_check(unsafe { (api.cu_ctx_set_current)(ctx) }, "cuCtxSetCurrent")?;

        let mut module: CUmodule = ptr::null_mut();
        cu_check(
            unsafe { (api.cu_module_load_data)(&mut module, T2S_PTX.as_ptr().cast()) },
            "cuModuleLoadData",
        )?;

        let get_fn = |name: &str| -> Result<CUfunction, String> {
            let cname = CString::new(name).unwrap();
            let mut f: CUfunction = ptr::null_mut();
            cu_check(
                unsafe { (api.cu_module_get_function)(&mut f, module, cname.as_ptr()) },
                name,
            )?;
            Ok(f)
        };

        let fn_f32_to_f16 = get_fn("f32_to_f16")?;
        let fn_audio_embed_step = get_fn("audio_embed_step")?;
        let fn_gemv_bias = get_fn("gemv_f16_bias")?;
        let fn_gemv_bias_large_k = get_fn("gemv_f16_bias_large_k")?;
        let fn_gemv_bias_relu = get_fn("gemv_f16_bias_relu")?;
        let fn_gemv_logits = get_fn("gemv_logits_f32")?;
        let fn_gemm_prefill_bias = get_fn("gemm_f16_prefill_bias")?;
        let fn_gemm_prefill_bias_relu = get_fn("gemm_f16_prefill_bias_relu")?;
        let fn_prefill_scatter_kv = get_fn("prefill_scatter_kv")?;
        let fn_prefill_attn = get_fn("prefill_attn")?;
        let fn_decode_step_attn = get_fn("decode_step_attn")?;
        let fn_ln1 = get_fn("layernorm1_f16_res")?;
        let fn_ln2 = get_fn("layernorm2_f32_f16")?;

        let mut stream: CUstream = ptr::null_mut();
        cu_check(
            unsafe { (api.cu_stream_create)(&mut stream, CU_STREAM_NON_BLOCKING) },
            "cuStreamCreate",
        )?;

        // Upload all 24 layers
        let mut layers = Vec::with_capacity(weights.num_layers);
        for l in &weights.layers {
            layers.push(GpuLayer {
                qkv_w: DevBuf::upload_slice(api, &l.qkv_w)?,
                qkv_b: DevBuf::upload_slice(api, &l.qkv_b)?,
                out_w: DevBuf::upload_slice(api, &l.out_w)?,
                out_b: DevBuf::upload_slice(api, &l.out_b)?,
                norm1_w: DevBuf::upload_slice(api, &l.norm1_w)?,
                norm1_b: DevBuf::upload_slice(api, &l.norm1_b)?,
                w1: DevBuf::upload_slice(api, &l.w1)?,
                b1: DevBuf::upload_slice(api, &l.b1)?,
                w2: DevBuf::upload_slice(api, &l.w2)?,
                b2: DevBuf::upload_slice(api, &l.b2)?,
                norm2_w: DevBuf::upload_slice(api, &l.norm2_w)?,
                norm2_b: DevBuf::upload_slice(api, &l.norm2_b)?,
            });
        }
        let predict_w = DevBuf::upload_slice(api, &weights.predict_w)?;
        let predict_b = match &weights.predict_b {
            Some(b) => Some(DevBuf::upload_slice(api, b)?),
            None => None,
        };
        let audio_word_emb = DevBuf::upload_slice(api, &audio_embed.word_embeddings)?;
        let audio_pe = DevBuf::upload_slice(api, &audio_embed.pe)?;

        let h = weights.hidden_dim;
        let ffn = weights.ffn_dim;
        let kv_bytes = weights.num_layers * num_heads * max_seq * head_dim * 2;
        let k_cache = DevBuf::alloc(api, kv_bytes)?;
        let v_cache = DevBuf::alloc(api, kv_bytes)?;
        let d_x_f32_in = DevBuf::alloc(api, prefill_cap * h * 4)?;
        let d_x_h = DevBuf::alloc(api, prefill_cap * h * 2)?;
        let d_x_f = DevBuf::alloc(api, prefill_cap * h * 4)?;
        let d_qkv = DevBuf::alloc(api, prefill_cap * h * 3 * 2)?;
        let d_attn = DevBuf::alloc(api, prefill_cap * h * 2)?;
        let d_proj = DevBuf::alloc(api, prefill_cap * h * 2)?;
        let d_mlp1 = DevBuf::alloc(api, prefill_cap * ffn * 2)?;
        let d_logits = DevBuf::alloc(api, weights.vocab_size * 4)?;
        let d_params = DevBuf::alloc(api, 16)?;

        let mut h_params_raw: *mut c_void = ptr::null_mut();
        cu_check(
            unsafe { (api.cu_mem_host_alloc)(&mut h_params_raw, 64, CU_MEMHOSTALLOC_PORTABLE) },
            "cuMemHostAlloc params",
        )?;
        let mut h_logits_raw: *mut c_void = ptr::null_mut();
        cu_check(
            unsafe {
                (api.cu_mem_host_alloc)(
                    &mut h_logits_raw,
                    weights.vocab_size * 4,
                    CU_MEMHOSTALLOC_PORTABLE,
                )
            },
            "cuMemHostAlloc logits",
        )?;
        let mut ev_start: CUevent = ptr::null_mut();
        let mut ev_end: CUevent = ptr::null_mut();
        cu_check(unsafe { (api.cu_event_create)(&mut ev_start, CU_EVENT_DEFAULT) }, "cuEventCreate")?;
        cu_check(unsafe { (api.cu_event_create)(&mut ev_end, CU_EVENT_DEFAULT) }, "cuEventCreate")?;
        let profile_enabled = std::env::var("HUIYU_GSV_PROFILE").as_deref() == Ok("1");

        let mut engine = Self {
            api,
            ctx,
            module,
            stream,
            fn_f32_to_f16,
            fn_audio_embed_step,
            fn_gemv_bias,
            fn_gemv_bias_large_k,
            fn_gemv_bias_relu,
            fn_gemv_logits,
            fn_gemm_prefill_bias,
            fn_gemm_prefill_bias_relu,
            fn_prefill_scatter_kv,
            fn_prefill_attn,
            fn_decode_step_attn,
            fn_ln1,
            fn_ln2,
            num_layers: weights.num_layers,
            num_heads,
            hidden_dim: h,
            ffn_dim: ffn,
            vocab_size: weights.vocab_size,
            max_seq,
            prefill_cap,
            ln_eps: weights.ln_eps,
            attn_scale: 1.0f32 / (head_dim as f32).sqrt(),
            audio_x_scale: audio_embed.x_scale,
            audio_alpha: audio_embed.alpha,
            audio_vocab: audio_embed.vocab,
            audio_pe_len: audio_embed.max_len,
            layers,
            predict_w,
            predict_b,
            audio_word_emb,
            audio_pe,
            k_cache,
            v_cache,
            d_x_f32_in,
            d_x_h,
            d_x_f,
            d_qkv,
            d_attn,
            d_proj,
            d_mlp1,
            d_logits,
            d_params,
            step_graph: ptr::null_mut(),
            step_graph_exec: ptr::null_mut(),
            h_params: h_params_raw.cast(),
            h_logits: h_logits_raw.cast(),
            ev_start,
            ev_end,
            profile_enabled,
            _ctx_guard: PrimaryCtxGuard { api, device },
        };

        engine.capture_step_graph()?;
        eprintln!(
            "[huiyu-gsv] initialized native CUDA Graph T2S ({} layers, max_seq={}) in {:.0}ms",
            engine.num_layers,
            engine.max_seq,
            t0.elapsed().as_secs_f64() * 1000.0
        );
        Ok(engine)
    }

    fn bind_ctx(&self) -> Result<(), String> {
        cu_check(unsafe { (self.api.cu_ctx_set_current)(self.ctx) }, "cuCtxSetCurrent")
    }

    #[allow(clippy::too_many_arguments)]
    fn launch(
        &self,
        func: CUfunction,
        grid: (u32, u32, u32),
        block: (u32, u32, u32),
        params: &mut [*mut c_void],
    ) -> Result<(), String> {
        cu_check(
            unsafe {
                (self.api.cu_launch_kernel)(
                    func,
                    grid.0,
                    grid.1,
                    grid.2,
                    block.0,
                    block.1,
                    block.2,
                    0,
                    self.stream,
                    params.as_mut_ptr(),
                    ptr::null_mut(),
                )
            },
            "cuLaunchKernel",
        )
    }

    fn enqueue_decode_step_kernels(&self) -> Result<(), String> {
        let mut h = self.hidden_dim as c_int;
        let mut h3 = (self.hidden_dim * 3) as c_int;
        let mut ffn = self.ffn_dim as c_int;
        let mut vocab = self.vocab_size as c_int;
        let mut num_heads = self.num_heads as c_int;
        let mut max_seq = self.max_seq as c_int;
        let mut scale = self.attn_scale;
        let mut eps = self.ln_eps;
        let mut audio_x_scale = self.audio_x_scale;
        let mut audio_alpha = self.audio_alpha;
        let mut audio_vocab = self.audio_vocab as c_int;
        let mut audio_pe_len = self.audio_pe_len as c_int;

        // 0. On-GPU single-token audio embedding -> d_x_h [512] fp16
        {
            let mut p_emb = self.audio_word_emb.ptr;
            let mut p_pe = self.audio_pe.ptr;
            let mut p_params = self.d_params.ptr;
            let mut p_out = self.d_x_h.ptr;
            let mut args: [*mut c_void; 9] = [
                ptr::addr_of_mut!(p_emb).cast(),
                ptr::addr_of_mut!(p_pe).cast(),
                ptr::addr_of_mut!(audio_x_scale).cast(),
                ptr::addr_of_mut!(audio_alpha).cast(),
                ptr::addr_of_mut!(p_params).cast(),
                ptr::addr_of_mut!(p_out).cast(),
                ptr::addr_of_mut!(h).cast(),
                ptr::addr_of_mut!(audio_vocab).cast(),
                ptr::addr_of_mut!(audio_pe_len).cast(),
            ];
            let blocks = (self.hidden_dim as u32).div_ceil(256);
            self.launch(self.fn_audio_embed_step, (blocks, 1, 1), (256, 1, 1), &mut args)?;
        }

        let kv_layer_bytes = (self.num_heads * self.max_seq * 32 * 2) as u64;
        let gemv_blocks = |n: usize| -> u32 { (n as u32).div_ceil(2) };
        let logits_blocks = (self.vocab_size as u32).div_ceil(4);

        for (i, layer) in self.layers.iter().enumerate() {
            let mut p_x_h = self.d_x_h.ptr;
            let mut p_x_f = self.d_x_f.ptr;
            let mut p_qkv = self.d_qkv.ptr;
            let mut p_attn = self.d_attn.ptr;
            let mut p_proj = self.d_proj.ptr;
            let mut p_mlp1 = self.d_mlp1.ptr;
            let mut p_params = self.d_params.ptr;

            // 1. QKV GEMV [512] -> [1536]
            {
                let mut pw = layer.qkv_w.ptr;
                let mut pb = layer.qkv_b.ptr;
                let mut args: [*mut c_void; 6] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_qkv).cast(),
                    ptr::addr_of_mut!(h3).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemv_bias,
                    (gemv_blocks(self.hidden_dim * 3), 1, 1),
                    (32, 1, 1),
                    &mut args,
                )?;
            }

            // 2. In-place KV cache write + exact attention over 0..=cache_pos
            {
                let mut pk = self.k_cache.ptr + (i as u64) * kv_layer_bytes;
                let mut pv = self.v_cache.ptr + (i as u64) * kv_layer_bytes;
                let mut args: [*mut c_void; 8] = [
                    ptr::addr_of_mut!(p_qkv).cast(),
                    ptr::addr_of_mut!(pk).cast(),
                    ptr::addr_of_mut!(pv).cast(),
                    ptr::addr_of_mut!(p_attn).cast(),
                    ptr::addr_of_mut!(p_params).cast(),
                    ptr::addr_of_mut!(num_heads).cast(),
                    ptr::addr_of_mut!(max_seq).cast(),
                    ptr::addr_of_mut!(scale).cast(),
                ];
                self.launch(
                    self.fn_decode_step_attn,
                    (self.num_heads as u32, 1, 1),
                    (512, 1, 1),
                    &mut args,
                )?;
            }

            // 3. Out proj GEMV [512] -> [512]
            {
                let mut pw = layer.out_w.ptr;
                let mut pb = layer.out_b.ptr;
                let mut args: [*mut c_void; 6] = [
                    ptr::addr_of_mut!(p_attn).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemv_bias,
                    (gemv_blocks(self.hidden_dim), 1, 1),
                    (32, 1, 1),
                    &mut args,
                )?;
            }

            // 4. Residual + LayerNorm 1: x_f = LN((x_h + proj).float()), x_h = half(x_f)
            {
                let mut pg = layer.norm1_w.ptr;
                let mut pb = layer.norm1_b.ptr;
                let mut args: [*mut c_void; 8] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(pg).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_x_f).cast(),
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(eps).cast(),
                ];
                self.launch(self.fn_ln1, (1, 1, 1), (256, 1, 1), &mut args)?;
            }

            // 5. MLP1 GEMV + fused ReLU [512] -> [2048]
            {
                let mut pw = layer.w1.ptr;
                let mut pb = layer.b1.ptr;
                let mut args: [*mut c_void; 6] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_mlp1).cast(),
                    ptr::addr_of_mut!(ffn).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemv_bias_relu,
                    (gemv_blocks(self.ffn_dim), 1, 1),
                    (32, 1, 1),
                    &mut args,
                )?;
            }

            // 6. MLP2 GEMV [2048] -> [512] (1 row/block, 64 threads = 512 blocks saturating all SMs)
            {
                let mut pw = layer.w2.ptr;
                let mut pb = layer.b2.ptr;
                let mut args: [*mut c_void; 6] = [
                    ptr::addr_of_mut!(p_mlp1).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(ffn).cast(),
                ];
                self.launch(
                    self.fn_gemv_bias_large_k,
                    (self.hidden_dim as u32, 1, 1),
                    (64, 1, 1),
                    &mut args,
                )?;
            }

            // 7. Residual + LayerNorm 2: x_h = half(LN(x_f + mlp2.float()))
            {
                let mut pg = layer.norm2_w.ptr;
                let mut pb = layer.norm2_b.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_x_f).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(pg).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(eps).cast(),
                ];
                self.launch(self.fn_ln2, (1, 1, 1), (256, 1, 1), &mut args)?;
            }
        }

        // 8. Final FP32 logits head [512] -> [1025]
        {
            let mut p_x_h = self.d_x_h.ptr;
            let mut pw = self.predict_w.ptr;
            let mut pb = self.predict_b.as_ref().map_or(0u64, |b| b.ptr);
            let mut p_out = self.d_logits.ptr;
            let mut args: [*mut c_void; 6] = [
                ptr::addr_of_mut!(p_x_h).cast(),
                ptr::addr_of_mut!(pw).cast(),
                ptr::addr_of_mut!(pb).cast(),
                ptr::addr_of_mut!(p_out).cast(),
                ptr::addr_of_mut!(vocab).cast(),
                ptr::addr_of_mut!(h).cast(),
            ];
            self.launch(
                self.fn_gemv_logits,
                (logits_blocks, 1, 1),
                (128, 1, 1),
                &mut args,
            )?;
        }
        Ok(())
    }

    fn capture_step_graph(&mut self) -> Result<(), String> {
        self.bind_ctx()?;
        cu_check(
            unsafe { (self.api.cu_stream_begin_capture)(self.stream, CU_STREAM_CAPTURE_MODE_RELAXED) },
            "cuStreamBeginCapture",
        )?;
        let res = self.enqueue_decode_step_kernels();
        let mut graph: CUgraph = ptr::null_mut();
        let end_rc = unsafe { (self.api.cu_stream_end_capture)(self.stream, &mut graph) };
        res?;
        cu_check(end_rc, "cuStreamEndCapture")?;

        let mut exec: CUgraphExec = ptr::null_mut();
        let inst_rc = unsafe { (self.api.cu_graph_instantiate_with_flags)(&mut exec, graph, 0) };
        if inst_rc != CUDA_SUCCESS {
            unsafe {
                let _ = (self.api.cu_graph_destroy)(graph);
            }
            return cu_check(inst_rc, "cuGraphInstantiateWithFlags").map(|_| ());
        }
        self.step_graph = graph;
        self.step_graph_exec = exec;
        Ok(())
    }

    /// Run exact unpadded prefill over `src_len = x_len + y_len` tokens and return logits for the last token.
    pub fn prefill(&mut self, xy_pos: &[f32], x_len: usize, src_len: usize) -> Result<Vec<f32>, String> {
        if src_len == 0 || src_len > self.prefill_cap || src_len > self.max_seq || x_len > src_len {
            return Err(format!(
                "单句输入长度超限 (x_len={x_len}, src_len={src_len}, cap={})，请缩短参考音频或分段合成",
                self.prefill_cap.min(self.max_seq)
            ));
        }
        let total_elems = src_len
            .checked_mul(self.hidden_dim)
            .ok_or_else(|| "prefill 输入尺寸溢出".to_string())?;
        if xy_pos.len() < total_elems {
            return Err(format!(
                "prefill 输入缓冲不足 ({} < {total_elems})",
                xy_pos.len()
            ));
        }
        self.bind_ctx()?;
        cu_check(
            unsafe {
                (self.api.cu_memcpy_htod_async)(
                    self.d_x_f32_in.ptr,
                    xy_pos.as_ptr().cast(),
                    total_elems * 4,
                    self.stream,
                )
            },
            "prefill HtoD",
        )?;

        // Convert f32 -> f16
        {
            let mut p_in = self.d_x_f32_in.ptr;
            let mut p_out = self.d_x_h.ptr;
            let mut n = total_elems as c_int;
            let mut args: [*mut c_void; 3] = [
                ptr::addr_of_mut!(p_in).cast(),
                ptr::addr_of_mut!(p_out).cast(),
                ptr::addr_of_mut!(n).cast(),
            ];
            let blocks = (total_elems as u32).div_ceil(256);
            self.launch(self.fn_f32_to_f16, (blocks, 1, 1), (256, 1, 1), &mut args)?;
        }

        let mut m = src_len as c_int;
        let mut x_len_i = x_len as c_int;
        let mut h = self.hidden_dim as c_int;
        let mut h3 = (self.hidden_dim * 3) as c_int;
        let mut ffn = self.ffn_dim as c_int;
        let mut vocab = self.vocab_size as c_int;
        let mut num_heads = self.num_heads as c_int;
        let mut max_seq = self.max_seq as c_int;
        let mut scale = self.attn_scale;
        let mut eps = self.ln_eps;
        let kv_layer_bytes = (self.num_heads * self.max_seq * 32 * 2) as u64;
        let grid_m = (src_len as u32).div_ceil(32);

        for (i, layer) in self.layers.iter().enumerate() {
            let mut p_x_h = self.d_x_h.ptr;
            let mut p_x_f = self.d_x_f.ptr;
            let mut p_qkv = self.d_qkv.ptr;
            let mut p_attn = self.d_attn.ptr;
            let mut p_proj = self.d_proj.ptr;
            let mut p_mlp1 = self.d_mlp1.ptr;
            let mut pk = self.k_cache.ptr + (i as u64) * kv_layer_bytes;
            let mut pv = self.v_cache.ptr + (i as u64) * kv_layer_bytes;

            // 1. QKV GEMM [M, 512] -> [M, 1536]
            {
                let mut pw = layer.qkv_w.ptr;
                let mut pb = layer.qkv_b.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_qkv).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(h3).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemm_prefill_bias,
                    ((self.hidden_dim * 3) as u32 / 32, grid_m, 1),
                    (16, 16, 1),
                    &mut args,
                )?;
            }

            // 2. Scatter K, V into layer KV cache
            {
                let mut args: [*mut c_void; 6] = [
                    ptr::addr_of_mut!(p_qkv).cast(),
                    ptr::addr_of_mut!(pk).cast(),
                    ptr::addr_of_mut!(pv).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(num_heads).cast(),
                    ptr::addr_of_mut!(max_seq).cast(),
                ];
                let blocks = ((src_len * self.hidden_dim) as u32).div_ceil(256);
                self.launch(self.fn_prefill_scatter_kv, (blocks, 1, 1), (256, 1, 1), &mut args)?;
            }

            // 3. Exact prefill attention (bidirectional on 0..x_len, causal on x_len..src_len)
            {
                let mut args: [*mut c_void; 9] = [
                    ptr::addr_of_mut!(p_qkv).cast(),
                    ptr::addr_of_mut!(pk).cast(),
                    ptr::addr_of_mut!(pv).cast(),
                    ptr::addr_of_mut!(p_attn).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(x_len_i).cast(),
                    ptr::addr_of_mut!(num_heads).cast(),
                    ptr::addr_of_mut!(max_seq).cast(),
                    ptr::addr_of_mut!(scale).cast(),
                ];
                self.launch(
                    self.fn_prefill_attn,
                    (src_len as u32, self.num_heads as u32, 1),
                    (32, 1, 1),
                    &mut args,
                )?;
            }

            // 4. Out proj GEMM [M, 512] -> [M, 512]
            {
                let mut pw = layer.out_w.ptr;
                let mut pb = layer.out_b.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_attn).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemm_prefill_bias,
                    ((self.hidden_dim as u32).div_ceil(32), grid_m, 1),
                    (16, 16, 1),
                    &mut args,
                )?;
            }

            // 5. Residual + LayerNorm 1
            {
                let mut pg = layer.norm1_w.ptr;
                let mut pb = layer.norm1_b.ptr;
                let mut args: [*mut c_void; 8] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(pg).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_x_f).cast(),
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(eps).cast(),
                ];
                self.launch(self.fn_ln1, (src_len as u32, 1, 1), (256, 1, 1), &mut args)?;
            }

            // 6. MLP1 GEMM + ReLU [M, 512] -> [M, 2048]
            {
                let mut pw = layer.w1.ptr;
                let mut pb = layer.b1.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_mlp1).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(ffn).cast(),
                    ptr::addr_of_mut!(h).cast(),
                ];
                self.launch(
                    self.fn_gemm_prefill_bias_relu,
                    ((self.ffn_dim as u32).div_ceil(32), grid_m, 1),
                    (16, 16, 1),
                    &mut args,
                )?;
            }

            // 7. MLP2 GEMM [M, 2048] -> [M, 512]
            {
                let mut pw = layer.w2.ptr;
                let mut pb = layer.b2.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_mlp1).cast(),
                    ptr::addr_of_mut!(pw).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(m).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(ffn).cast(),
                ];
                self.launch(
                    self.fn_gemm_prefill_bias,
                    ((self.hidden_dim as u32).div_ceil(32), grid_m, 1),
                    (16, 16, 1),
                    &mut args,
                )?;
            }

            // 8. Residual + LayerNorm 2
            {
                let mut pg = layer.norm2_w.ptr;
                let mut pb = layer.norm2_b.ptr;
                let mut args: [*mut c_void; 7] = [
                    ptr::addr_of_mut!(p_x_f).cast(),
                    ptr::addr_of_mut!(p_proj).cast(),
                    ptr::addr_of_mut!(pg).cast(),
                    ptr::addr_of_mut!(pb).cast(),
                    ptr::addr_of_mut!(p_x_h).cast(),
                    ptr::addr_of_mut!(h).cast(),
                    ptr::addr_of_mut!(eps).cast(),
                ];
                self.launch(self.fn_ln2, (src_len as u32, 1, 1), (256, 1, 1), &mut args)?;
            }
        }

        // 9. Logits for last token (row src_len - 1)
        {
            let mut p_last = self.d_x_h.ptr + ((src_len - 1) * self.hidden_dim * 2) as u64;
            let mut pw = self.predict_w.ptr;
            let mut pb = self.predict_b.as_ref().map_or(0u64, |b| b.ptr);
            let mut p_out = self.d_logits.ptr;
            let mut args: [*mut c_void; 6] = [
                ptr::addr_of_mut!(p_last).cast(),
                ptr::addr_of_mut!(pw).cast(),
                ptr::addr_of_mut!(pb).cast(),
                ptr::addr_of_mut!(p_out).cast(),
                ptr::addr_of_mut!(vocab).cast(),
                ptr::addr_of_mut!(h).cast(),
            ];
            let blocks = (self.vocab_size as u32).div_ceil(4);
            self.launch(self.fn_gemv_logits, (blocks, 1, 1), (128, 1, 1), &mut args)?;
        }

        let mut logits = vec![0.0f32; self.vocab_size];
        cu_check(
            unsafe {
                (self.api.cu_memcpy_dtoh_async)(
                    logits.as_mut_ptr().cast(),
                    self.d_logits.ptr,
                    self.vocab_size * 4,
                    self.stream,
                )
            },
            "prefill DtoH",
        )?;
        cu_check(unsafe { (self.api.cu_stream_synchronize)(self.stream) }, "prefill sync")?;
        Ok(logits)
    }

    /// Run 1 captured CUDA Graph decode step for `(token_id, y_pos, cache_pos)`.
    pub fn decode_step(
        &mut self,
        token_id: i64,
        y_pos: usize,
        cache_pos: usize,
        logits_out: &mut [f32],
    ) -> Result<f32, String> {
        if cache_pos >= self.max_seq {
            return Err(format!(
                "T2S 解码缓存位置越界 ({cache_pos} >= {})",
                self.max_seq
            ));
        }
        if logits_out.len() < self.vocab_size {
            return Err(format!(
                "T2S logits 输出缓冲不足 ({} < {})",
                logits_out.len(),
                self.vocab_size
            ));
        }
        self.bind_ctx()?;
        unsafe {
            *self.h_params.add(0) = token_id as i32;
            *self.h_params.add(1) = y_pos as i32;
            *self.h_params.add(2) = cache_pos as i32;
        }
        cu_check(
            unsafe {
                (self.api.cu_memcpy_htod_async)(
                    self.d_params.ptr,
                    self.h_params.cast(),
                    12,
                    self.stream,
                )
            },
            "step params HtoD",
        )?;
        if self.profile_enabled {
            unsafe {
                let _ = (self.api.cu_event_record)(self.ev_start, self.stream);
            }
        }
        cu_check(
            unsafe { (self.api.cu_graph_launch)(self.step_graph_exec, self.stream) },
            "cuGraphLaunch",
        )?;
        if self.profile_enabled {
            unsafe {
                let _ = (self.api.cu_event_record)(self.ev_end, self.stream);
            }
        }
        cu_check(
            unsafe {
                (self.api.cu_memcpy_dtoh_async)(
                    self.h_logits.cast(),
                    self.d_logits.ptr,
                    self.vocab_size * 4,
                    self.stream,
                )
            },
            "step logits DtoH",
        )?;
        cu_check(unsafe { (self.api.cu_stream_synchronize)(self.stream) }, "step sync")?;
        unsafe {
            ptr::copy_nonoverlapping(self.h_logits, logits_out.as_mut_ptr(), self.vocab_size);
        }
        let mut gpu_ms = 0.0f32;
        if self.profile_enabled {
            unsafe {
                let _ = (self.api.cu_event_elapsed_time)(&mut gpu_ms, self.ev_start, self.ev_end);
            }
        }
        Ok(gpu_ms)
    }
}

impl Drop for CudaT2S {
    fn drop(&mut self) {
        unsafe {
            let _ = (self.api.cu_ctx_set_current)(self.ctx);
            if !self.ev_start.is_null() {
                let _ = (self.api.cu_event_destroy)(self.ev_start);
            }
            if !self.ev_end.is_null() {
                let _ = (self.api.cu_event_destroy)(self.ev_end);
            }
            if !self.h_params.is_null() {
                let _ = (self.api.cu_mem_free_host)(self.h_params.cast());
            }
            if !self.h_logits.is_null() {
                let _ = (self.api.cu_mem_free_host)(self.h_logits.cast());
            }
            if !self.step_graph_exec.is_null() {
                let _ = (self.api.cu_graph_exec_destroy)(self.step_graph_exec);
            }
            if !self.step_graph.is_null() {
                let _ = (self.api.cu_graph_destroy)(self.step_graph);
            }
            if !self.stream.is_null() {
                let _ = (self.api.cu_stream_destroy)(self.stream);
            }
            if !self.module.is_null() {
                let _ = (self.api.cu_module_unload)(self.module);
            }
        }
    }
}
