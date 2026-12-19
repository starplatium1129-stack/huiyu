//! Best-effort DX12 passes. Keep only the device and pipelines between jobs.
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use wgpu::{BufferUsages as Usage, util::DeviceExt};

struct Compute {
    device: wgpu::Device,
    queue: wgpu::Queue,
    rcas: wgpu::ComputePipeline,
    screen: wgpu::ComputePipeline,
    failed: Arc<AtomicBool>,
}

static GPU: OnceLock<Mutex<Option<Compute>>> = OnceLock::new();

fn device() -> &'static Mutex<Option<Compute>> {
    GPU.get_or_init(|| Mutex::new(std::panic::catch_unwind(Compute::new).ok().flatten()))
}

pub(super) async fn prepare_sharpening() {
    if GPU.get().is_some()
        || std::env::var_os("HUIYU_ANIMA_DX12_PREPARE").as_deref() == Some(std::ffi::OsStr::new("0"))
        || super::sd_cpp::cuda_free_bytes("cuda0").is_none_or(|bytes| bytes < 10 << 30)
        || huiyu_core::host_memory::host_memory_snapshot()
            .is_none_or(|m| m.avail_phys.min(m.avail_commit) < 4 << 30)
    {
        return;
    }
    if let Err(error) = tokio::task::spawn_blocking(|| { device(); }).await {
        eprintln!("DX12 sharpening preparation failed: {error}");
    }
}

impl Compute {
    fn new() -> Option<Self> {
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
            backends: wgpu::Backends::DX12,
            ..Default::default()
        });
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))
        .ok()?;
        if adapter.get_info().device_type == wgpu::DeviceType::Cpu {
            return None;
        }
        let (device, queue) =
            pollster::block_on(adapter.request_device(&Default::default())).ok()?;
        let failed = Arc::new(AtomicBool::new(false));
        let error = failed.clone();
        device.on_uncaptured_error(Arc::new(move |e| {
            error.store(true, Ordering::Release);
            eprintln!("Image compute: {e}");
        }));
        let lost = failed.clone();
        device.set_device_lost_callback(move |_, _| lost.store(true, Ordering::Release));
        let pipeline = |label, source: &'static str| {
            let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(label),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            });
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(label),
                layout: None,
                module: &module,
                entry_point: Some("main"),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let rcas = pipeline("RCAS", include_str!("rcas.wgsl"));
        let screen = pipeline("MangaScreen", include_str!("screen.wgsl"));
        if failed.load(Ordering::Acquire) {
            return None;
        }
        Some(Self {
            device,
            queue,
            rcas,
            screen,
            failed,
        })
    }

    fn dispatch(
        &self,
        pipeline: &wgpu::ComputePipeline,
        input: &[u8],
        params: &[u32],
        bytes: usize,
    ) -> Option<Vec<u8>> {
        let device = &self.device;
        let upload = |contents| {
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: None,
                contents,
                usage: Usage::STORAGE,
            })
        };
        let src = upload(input);
        let args = upload(bytemuck::cast_slice(params));
        let buffer = |usage| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: bytes as u64,
                usage,
                mapped_at_creation: false,
            })
        };
        let dst = buffer(Usage::STORAGE | Usage::COPY_SRC);
        let staging = buffer(Usage::COPY_DST | Usage::MAP_READ);
        if self.failed.load(Ordering::Acquire) {
            return None;
        }
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: src.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: args.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: dst.as_entire_binding(),
                },
            ],
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(params[0].div_ceil(32), params[1].div_ceil(8), 1);
        }
        encoder.copy_buffer_to_buffer(&dst, 0, &staging, 0, bytes as u64);
        let index = self.queue.submit([encoder.finish()]);
        let (tx, rx) = mpsc::channel();
        staging
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                let _ = tx.send(result);
            });
        device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(index),
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .ok()?;
        rx.try_recv().ok()?.ok()?;
        if self.failed.load(Ordering::Acquire) {
            return None;
        }
        let data = staging.slice(..).get_mapped_range().to_vec();
        staging.unmap();
        Some(data)
    }
}

pub(super) fn eligible(w: usize, h: usize) -> bool {
    w.is_multiple_of(4) && h >= 2 && w.max(h) <= 16384 && (262144..=16777216).contains(&(w * h))
}

fn run(f: impl FnOnce(&Compute) -> Option<Vec<u8>>) -> Option<Vec<u8>> {
    // Serialize temporary allocations. On device failure discard the context.
    let mut slot = device().lock().ok()?;
    let gpu = slot.as_ref()?;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(gpu)))
        .ok()
        .flatten();
    if result.is_none() {
        slot.take();
    }
    result
}

pub(super) fn sharpen(
    input: &[u8],
    w: usize,
    h: usize,
    channels: usize,
    strength: f32,
) -> Option<Vec<u8>> {
    if !eligible(w, h) || !matches!(channels, 3 | 4) || input.len() != w * h * channels {
        return None;
    }
    let args = [w as u32, h as u32, channels as u32, strength.to_bits()];
    run(|gpu| gpu.dispatch(&gpu.rcas, input, &args, input.len()))
}

pub(super) fn screen(cover: &[f32], params: &[u32]) -> Option<Vec<u8>> {
    run(|gpu| {
        gpu.dispatch(
            &gpu.screen,
            bytemuck::cast_slice(cover),
            params,
            cover.len(),
        )
    })
}
