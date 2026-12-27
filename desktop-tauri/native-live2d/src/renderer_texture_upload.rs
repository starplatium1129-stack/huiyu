use bytemuck::{Pod, Zeroable};
use wgpu::util::{BufferInitDescriptor, DeviceExt};

use super::{COLOR_TEXTURE_FORMAT, Renderer, Texture};

const COMPUTE_SHADER: &str = include_str!("texture_compute.wgsl");
const UNIFORM_ALIGN: usize = 256;
const BC7_BLOCK_BYTES: u32 = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum TextureMipFormat {
    Rgba8UnormSrgb = 0,
    Bc7RgbaUnormSrgb = 1,
}

impl TextureMipFormat {
    pub fn from_u8(value: u8) -> Option<Self> {
        match value {
            0 => Some(Self::Rgba8UnormSrgb),
            1 => Some(Self::Bc7RgbaUnormSrgb),
            _ => None,
        }
    }

    pub fn wgpu_format(self) -> wgpu::TextureFormat {
        match self {
            Self::Rgba8UnormSrgb => COLOR_TEXTURE_FORMAT,
            Self::Bc7RgbaUnormSrgb => wgpu::TextureFormat::Bc7RgbaUnormSrgb,
        }
    }
}

pub struct EncodedTextureMips {
    pub width: u32,
    pub height: u32,
    pub mip_count: u8,
    pub format: TextureMipFormat,
    pub data: Vec<u8>,
}

pub fn mip_level_count(width: u32, height: u32) -> u32 {
    width.max(height).max(1).ilog2() + 1
}

pub fn mip_dimensions(width: u32, height: u32, level: u32) -> (u32, u32) {
    ((width >> level).max(1), (height >> level).max(1))
}

pub fn mip_byte_size(width: u32, height: u32, format: TextureMipFormat) -> u64 {
    match format {
        TextureMipFormat::Rgba8UnormSrgb => u64::from(width) * u64::from(height) * 4,
        TextureMipFormat::Bc7RgbaUnormSrgb => {
            u64::from(width.div_ceil(4)) * u64::from(height.div_ceil(4)) * u64::from(BC7_BLOCK_BYTES)
        }
    }
}

pub fn total_mip_bytes(width: u32, height: u32, mip_count: u32, format: TextureMipFormat) -> Option<usize> {
    let mut total = 0u64;
    for level in 0..mip_count {
        let (mw, mh) = mip_dimensions(width, height, level);
        total = total.checked_add(mip_byte_size(mw, mh, format))?;
    }
    usize::try_from(total).ok()
}

pub fn can_use_bc7(supports_bc7: bool, width: u32, height: u32) -> bool {
    supports_bc7 && width >= 4 && height >= 4 && width % 4 == 0 && height % 4 == 0
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct DownsampleParams {
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Bc7Params {
    mip_w: u32,
    mip_h: u32,
    blocks_x: u32,
    blocks_y: u32,
    out_offset_blocks: u32,
    out_stride_blocks: u32,
    _pad0: u32,
    _pad1: u32,
}

pub(super) struct GpuTexturePipelines {
    downsample_layout: wgpu::BindGroupLayout,
    downsample_pipeline: wgpu::ComputePipeline,
    bc7_layout: wgpu::BindGroupLayout,
    bc7_pipeline: wgpu::ComputePipeline,
}

impl GpuTexturePipelines {
    fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("live2d-texture-compute"),
            source: wgpu::ShaderSource::Wgsl(COMPUTE_SHADER.into()),
        });

        let downsample_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("live2d-downsample-layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: wgpu::BufferSize::new(
                            std::mem::size_of::<DownsampleParams>() as u64,
                        ),
                    },
                    count: None,
                },
            ],
        });
        let downsample_pipeline_layout =
            device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("live2d-downsample-pipeline-layout"),
                bind_group_layouts: &[&downsample_layout],
                push_constant_ranges: &[],
            });
        let downsample_pipeline =
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("live2d-downsample-mip"),
                layout: Some(&downsample_pipeline_layout),
                module: &module,
                entry_point: Some("downsample_mip"),
                compilation_options: Default::default(),
                cache: None,
            });

        let bc7_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("live2d-bc7-layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: wgpu::BufferSize::new(
                            std::mem::size_of::<Bc7Params>() as u64,
                        ),
                    },
                    count: None,
                },
            ],
        });
        let bc7_pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("live2d-bc7-pipeline-layout"),
            bind_group_layouts: &[&bc7_layout],
            push_constant_ranges: &[],
        });
        let bc7_pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("live2d-bc7-mode6-encode"),
            layout: Some(&bc7_pipeline_layout),
            module: &module,
            entry_point: Some("encode_bc7_mode6"),
            compilation_options: Default::default(),
            cache: None,
        });

        Self {
            downsample_layout,
            downsample_pipeline,
            bc7_layout,
            bc7_pipeline,
        }
    }
}

struct MipBufferSpan {
    level: u32,
    mw: u32,
    mh: u32,
    blocks_x: u32,
    blocks_y: u32,
    unpadded_bpr: u32,
    padded_bpr: u32,
    offset_bytes: u64,
}

fn align_copy_bpr(unpadded_bpr: u32) -> u32 {
    let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
    unpadded_bpr.div_ceil(align) * align
}

impl Renderer {
    fn ensure_texture_compute(&mut self) {
        if self.texture_compute.is_none() {
            self.texture_compute = Some(GpuTexturePipelines::new(&self.device));
        }
    }

    /// Upload an RGBA texture as-is (straight alpha), generating hardware mipmaps
    /// (and BC7 Mode 6 compression when supported) on the GPU.
    pub fn load_texture(&mut self, rgba: &[u8], width: u32, height: u32) -> Texture {
        match self.load_texture_gpu_mips(rgba, width, height, width, height, false) {
            Ok((texture, _)) => texture,
            Err(_) => self.load_texture_plain_mip0(rgba, width, height),
        }
    }

    fn load_texture_plain_mip0(&mut self, rgba: &[u8], width: u32, height: u32) -> Texture {
        let size = wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("live2d-texture"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: COLOR_TEXTURE_FORMAT,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let row_size = width as usize * 4;
        assert_eq!(
            rgba.len(),
            row_size * height as usize,
            "texture RGBA byte length mismatch"
        );
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width * 4),
                rows_per_image: Some(height),
            },
            size,
        );
        self.textures_pending = true;
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        Texture {
            width,
            height,
            view,
        }
    }

    /// Upload pre-encoded mipmap chain (BC7 Mode 6 or RGBA8) directly from disk
    /// cache, skipping PNG decoding and GPU compute work completely.
    pub fn load_compressed_texture_mips(
        &mut self,
        mips: &EncodedTextureMips,
    ) -> Result<Texture, String> {
        let mip_count = u32::from(mips.mip_count);
        if mips.width == 0
            || mips.height == 0
            || mip_count == 0
            || mip_count != mip_level_count(mips.width, mips.height)
        {
            return Err("invalid cached texture mip dimensions".into());
        }
        if mips.format == TextureMipFormat::Bc7RgbaUnormSrgb
            && !can_use_bc7(self.supports_bc7, mips.width, mips.height)
        {
            return Err("cached BC7 texture incompatible with device or dimensions".into());
        }
        let expected_bytes = total_mip_bytes(mips.width, mips.height, mip_count, mips.format)
            .ok_or_else(|| "cached texture mip byte size overflow".to_string())?;
        if mips.data.len() != expected_bytes {
            return Err("cached texture mip payload length mismatch".into());
        }

        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(match mips.format {
                TextureMipFormat::Bc7RgbaUnormSrgb => "live2d-texture-bc7",
                TextureMipFormat::Rgba8UnormSrgb => "live2d-texture-rgba8-mips",
            }),
            size: wgpu::Extent3d {
                width: mips.width,
                height: mips.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: mip_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: mips.format.wgpu_format(),
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let mut offset = 0usize;
        for level in 0..mip_count {
            let (mw, mh) = mip_dimensions(mips.width, mips.height, level);
            let byte_len = mip_byte_size(mw, mh, mips.format) as usize;
            let slice = &mips.data[offset..offset + byte_len];
            offset += byte_len;

            let (copy_w, copy_h, bytes_per_row, rows_per_image) = match mips.format {
                TextureMipFormat::Rgba8UnormSrgb => (mw, mh, mw * 4, mh),
                TextureMipFormat::Bc7RgbaUnormSrgb => {
                    let bx = mw.div_ceil(4);
                    let by = mh.div_ceil(4);
                    (bx * 4, by * 4, bx * BC7_BLOCK_BYTES, by)
                }
            };
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &texture,
                    mip_level: level,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                slice,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(bytes_per_row),
                    rows_per_image: Some(rows_per_image),
                },
                wgpu::Extent3d {
                    width: copy_w,
                    height: copy_h,
                    depth_or_array_layers: 1,
                },
            );
        }

        self.textures_pending = true;
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        Ok(Texture {
            width: mips.width,
            height: mips.height,
            view,
        })
    }

    /// Downsample full-res straight-alpha RGBA8 to `dst_w x dst_h` on GPU,
    /// generate the full mipmap chain in premultiplied-linear space (no dark
    /// edge halos), and encode into BC7 Mode 6 when supported (or keep
    /// `Rgba8UnormSrgb` with GPU mipmaps otherwise).
    ///
    /// When `readback` is true, reads back compact unpadded mip bytes for
    /// async v2 disk caching.
    pub fn load_texture_gpu_mips(
        &mut self,
        rgba: &[u8],
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
        readback: bool,
    ) -> Result<(Texture, Option<EncodedTextureMips>), String> {
        let expected_src = (src_w as usize)
            .checked_mul(src_h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| "source texture dimensions overflow".to_string())?;
        if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 || rgba.len() != expected_src {
            return Err("invalid source RGBA texture dimensions".into());
        }
        let limits = self.device.limits();
        let max_dim = limits.max_texture_dimension_2d;
        if src_w > max_dim || src_h > max_dim || dst_w > max_dim || dst_h > max_dim {
            return Err("Live2D texture exceeds device max_texture_dimension_2d".into());
        }

        self.ensure_texture_compute();
        let mip_count = mip_level_count(dst_w, dst_h);

        // Working Rgba8Unorm mipchain texture (STORAGE_BINDING requires non-sRGB format;
        // our WGSL compute shaders perform exact sRGB <-> linear conversion).
        let mipchain = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("live2d-mipchain-work"),
            size: wgpu::Extent3d {
                width: dst_w,
                height: dst_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: mip_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let needs_downsample = src_w != dst_w || src_h != dst_h;
        let src_full_texture = if needs_downsample {
            let tex = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("live2d-src-full"),
                size: wgpu::Extent3d {
                    width: src_w,
                    height: src_h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(src_w * 4),
                    rows_per_image: Some(src_h),
                },
                wgpu::Extent3d {
                    width: src_w,
                    height: src_h,
                    depth_or_array_layers: 1,
                },
            );
            Some(tex)
        } else {
            self.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &mipchain,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(dst_w * 4),
                    rows_per_image: Some(dst_h),
                },
                wgpu::Extent3d {
                    width: dst_w,
                    height: dst_h,
                    depth_or_array_layers: 1,
                },
            );
            None
        };

        let mip_views: Vec<wgpu::TextureView> = (0..mip_count)
            .map(|level| {
                mipchain.create_view(&wgpu::TextureViewDescriptor {
                    label: Some("live2d-mip-view"),
                    base_mip_level: level,
                    mip_level_count: Some(1),
                    ..Default::default()
                })
            })
            .collect();

        // Build all downsample + mipmap dispatch uniforms in one 256B-aligned buffer.
        let mut ds_jobs: Vec<(&wgpu::TextureView, &wgpu::TextureView, DownsampleParams)> =
            Vec::with_capacity(mip_count as usize);
        let src_full_view = src_full_texture
            .as_ref()
            .map(|t| t.create_view(&wgpu::TextureViewDescriptor::default()));
        if let Some(full_view) = src_full_view.as_ref() {
            ds_jobs.push((
                full_view,
                &mip_views[0],
                DownsampleParams {
                    src_w,
                    src_h,
                    dst_w,
                    dst_h,
                },
            ));
        }
        for level in 1..mip_count {
            let (pw, ph) = mip_dimensions(dst_w, dst_h, level - 1);
            let (cw, ch) = mip_dimensions(dst_w, dst_h, level);
            ds_jobs.push((
                &mip_views[(level - 1) as usize],
                &mip_views[level as usize],
                DownsampleParams {
                    src_w: pw,
                    src_h: ph,
                    dst_w: cw,
                    dst_h: ch,
                },
            ));
        }

        let compute = self
            .texture_compute
            .as_ref()
            .expect("texture compute pipelines initialized");

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("live2d-texture-gpu-mips"),
            });

        if !ds_jobs.is_empty() {
            let mut ds_uniform_bytes = vec![0u8; ds_jobs.len() * UNIFORM_ALIGN];
            for (slot, (_, _, params)) in ds_jobs.iter().enumerate() {
                let raw = bytemuck::bytes_of(params);
                ds_uniform_bytes[slot * UNIFORM_ALIGN..slot * UNIFORM_ALIGN + raw.len()]
                    .copy_from_slice(raw);
            }
            let ds_uniform_buf = self.device.create_buffer_init(&BufferInitDescriptor {
                label: Some("live2d-downsample-uniforms"),
                contents: &ds_uniform_bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
            for (slot, (src_view, dst_view, params)) in ds_jobs.iter().enumerate() {
                let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("live2d-downsample-bg"),
                    layout: &compute.downsample_layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(src_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(dst_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &ds_uniform_buf,
                                offset: 0,
                                size: wgpu::BufferSize::new(
                                    std::mem::size_of::<DownsampleParams>() as u64,
                                ),
                            }),
                        },
                    ],
                });
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("live2d-downsample-pass"),
                    timestamp_writes: None,
                });
                pass.set_pipeline(&compute.downsample_pipeline);
                pass.set_bind_group(0, &bg, &[(slot * UNIFORM_ALIGN) as u32]);
                pass.dispatch_workgroups(params.dst_w.div_ceil(8), params.dst_h.div_ceil(8), 1);
            }
        }

        // Compute BC7 buffer layout and check device limits before choosing BC7.
        let mut bc7_spans = Vec::with_capacity(mip_count as usize);
        let mut bc7_total_bytes = 0u64;
        if can_use_bc7(self.supports_bc7, dst_w, dst_h) {
            for level in 0..mip_count {
                let (mw, mh) = mip_dimensions(dst_w, dst_h, level);
                let blocks_x = mw.div_ceil(4);
                let blocks_y = mh.div_ceil(4);
                let unpadded_bpr = blocks_x * BC7_BLOCK_BYTES;
                let padded_bpr = align_copy_bpr(unpadded_bpr);
                bc7_spans.push(MipBufferSpan {
                    level,
                    mw,
                    mh,
                    blocks_x,
                    blocks_y,
                    unpadded_bpr,
                    padded_bpr,
                    offset_bytes: bc7_total_bytes,
                });
                bc7_total_bytes = bc7_total_bytes
                    .saturating_add(u64::from(padded_bpr) * u64::from(blocks_y));
            }
        }
        let use_bc7 = !bc7_spans.is_empty()
            && bc7_total_bytes > 0
            && bc7_total_bytes <= u64::from(limits.max_storage_buffer_binding_size)
            && bc7_total_bytes <= limits.max_buffer_size;

        if use_bc7 {
            let bc7_buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("live2d-bc7-encoded-buf"),
                size: bc7_total_bytes,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let mut bc7_uniform_bytes = vec![0u8; bc7_spans.len() * UNIFORM_ALIGN];
            for (slot, span) in bc7_spans.iter().enumerate() {
                let params = Bc7Params {
                    mip_w: span.mw,
                    mip_h: span.mh,
                    blocks_x: span.blocks_x,
                    blocks_y: span.blocks_y,
                    out_offset_blocks: (span.offset_bytes / u64::from(BC7_BLOCK_BYTES)) as u32,
                    out_stride_blocks: span.padded_bpr / BC7_BLOCK_BYTES,
                    _pad0: 0,
                    _pad1: 0,
                };
                let raw = bytemuck::bytes_of(&params);
                bc7_uniform_bytes[slot * UNIFORM_ALIGN..slot * UNIFORM_ALIGN + raw.len()]
                    .copy_from_slice(raw);
            }
            let bc7_uniform_buf = self.device.create_buffer_init(&BufferInitDescriptor {
                label: Some("live2d-bc7-uniforms"),
                contents: &bc7_uniform_bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });

            for (slot, span) in bc7_spans.iter().enumerate() {
                let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("live2d-bc7-bg"),
                    layout: &compute.bc7_layout,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(
                                &mip_views[span.level as usize],
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: bc7_buffer.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &bc7_uniform_buf,
                                offset: 0,
                                size: wgpu::BufferSize::new(
                                    std::mem::size_of::<Bc7Params>() as u64,
                                ),
                            }),
                        },
                    ],
                });
                let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("live2d-bc7-pass"),
                    timestamp_writes: None,
                });
                pass.set_pipeline(&compute.bc7_pipeline);
                pass.set_bind_group(0, &bg, &[(slot * UNIFORM_ALIGN) as u32]);
                pass.dispatch_workgroups(span.blocks_x.div_ceil(8), span.blocks_y.div_ceil(8), 1);
            }

            let final_texture = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("live2d-texture-bc7"),
                size: wgpu::Extent3d {
                    width: dst_w,
                    height: dst_h,
                    depth_or_array_layers: 1,
                },
                mip_level_count: mip_count,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Bc7RgbaUnormSrgb,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            for span in &bc7_spans {
                encoder.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: &bc7_buffer,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: span.offset_bytes,
                            bytes_per_row: Some(span.padded_bpr),
                            rows_per_image: Some(span.blocks_y),
                        },
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &final_texture,
                        mip_level: span.level,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::Extent3d {
                        width: span.blocks_x * 4,
                        height: span.blocks_y * 4,
                        depth_or_array_layers: 1,
                    },
                );
            }

            let readback_buf = if readback {
                let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("live2d-bc7-readback"),
                    size: bc7_total_bytes,
                    usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                    mapped_at_creation: false,
                });
                encoder.copy_buffer_to_buffer(&bc7_buffer, 0, &staging, 0, bc7_total_bytes);
                Some(staging)
            } else {
                None
            };

            let submission = self.queue.submit(std::iter::once(encoder.finish()));
            let cached = if let Some(staging) = readback_buf {
                self.readback_compact_mips(
                    &staging,
                    submission,
                    dst_w,
                    dst_h,
                    mip_count,
                    TextureMipFormat::Bc7RgbaUnormSrgb,
                    &bc7_spans,
                )
                .ok()
            } else {
                None
            };
            let view = final_texture.create_view(&wgpu::TextureViewDescriptor::default());
            return Ok((
                Texture {
                    width: dst_w,
                    height: dst_h,
                    view,
                },
                cached,
            ));
        }

        // Fallback: Rgba8UnormSrgb with GPU-generated mipmap chain.
        let final_texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("live2d-texture-rgba8-mips"),
            size: wgpu::Extent3d {
                width: dst_w,
                height: dst_h,
                depth_or_array_layers: 1,
            },
            mip_level_count: mip_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: COLOR_TEXTURE_FORMAT,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let mut rgba_spans = Vec::with_capacity(mip_count as usize);
        let mut rgba_total_bytes = 0u64;
        for level in 0..mip_count {
            let (mw, mh) = mip_dimensions(dst_w, dst_h, level);
            encoder.copy_texture_to_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &mipchain,
                    mip_level: level,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyTextureInfo {
                    texture: &final_texture,
                    mip_level: level,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::Extent3d {
                    width: mw,
                    height: mh,
                    depth_or_array_layers: 1,
                },
            );
            let unpadded_bpr = mw * 4;
            let padded_bpr = align_copy_bpr(unpadded_bpr);
            rgba_spans.push(MipBufferSpan {
                level,
                mw,
                mh,
                blocks_x: mw,
                blocks_y: mh,
                unpadded_bpr,
                padded_bpr,
                offset_bytes: rgba_total_bytes,
            });
            rgba_total_bytes =
                rgba_total_bytes.saturating_add(u64::from(padded_bpr) * u64::from(mh));
        }

        let readback_buf = if readback && rgba_total_bytes <= limits.max_buffer_size {
            let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("live2d-rgba8-mips-readback"),
                size: rgba_total_bytes,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            for span in &rgba_spans {
                encoder.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: &mipchain,
                        mip_level: span.level,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: &staging,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: span.offset_bytes,
                            bytes_per_row: Some(span.padded_bpr),
                            rows_per_image: Some(span.mh),
                        },
                    },
                    wgpu::Extent3d {
                        width: span.mw,
                        height: span.mh,
                        depth_or_array_layers: 1,
                    },
                );
            }
            Some(staging)
        } else {
            None
        };

        let submission = self.queue.submit(std::iter::once(encoder.finish()));
        let cached = if let Some(staging) = readback_buf {
            self.readback_compact_mips(
                &staging,
                submission,
                dst_w,
                dst_h,
                mip_count,
                TextureMipFormat::Rgba8UnormSrgb,
                &rgba_spans,
            )
            .ok()
        } else {
            None
        };
        let view = final_texture.create_view(&wgpu::TextureViewDescriptor::default());
        Ok((
            Texture {
                width: dst_w,
                height: dst_h,
                view,
            },
            cached,
        ))
    }

    fn readback_compact_mips(
        &self,
        staging: &wgpu::Buffer,
        submission: wgpu::SubmissionIndex,
        width: u32,
        height: u32,
        mip_count: u32,
        format: TextureMipFormat,
        spans: &[MipBufferSpan],
    ) -> Result<EncodedTextureMips, String> {
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = tx.send(result);
        });
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(submission),
                timeout: Some(std::time::Duration::from_secs(10)),
            })
            .map_err(|error| format!("texture readback poll failed: {error:?}"))?;
        rx.recv()
            .map_err(|error| format!("texture readback channel closed: {error}"))?
            .map_err(|error| format!("texture readback map failed: {error}"))?;
        let mapped = slice.get_mapped_range();
        let compact_total = total_mip_bytes(width, height, mip_count, format)
            .ok_or_else(|| "compact mip byte count overflow".to_string())?;
        let mut data = Vec::with_capacity(compact_total);
        for span in spans {
            let row_count = span.blocks_y as usize;
            let padded_bpr = span.padded_bpr as usize;
            let unpadded_bpr = span.unpadded_bpr as usize;
            let start = span.offset_bytes as usize;
            if padded_bpr == unpadded_bpr {
                data.extend_from_slice(&mapped[start..start + row_count * unpadded_bpr]);
            } else {
                for row in 0..row_count {
                    let row_start = start + row * padded_bpr;
                    data.extend_from_slice(&mapped[row_start..row_start + unpadded_bpr]);
                }
            }
        }
        drop(mapped);
        staging.unmap();
        Ok(EncodedTextureMips {
            width,
            height,
            mip_count: mip_count as u8,
            format,
            data,
        })
    }

    /// Submit all pending texture writes together. The GPU queue keeps them
    /// ordered with subsequent draws and releases its staging after completion.
    pub fn release_texture_uploads(&mut self) {
        if std::mem::take(&mut self.textures_pending) {
            self.queue.submit([]);
        }
    }
}

/// Exact bit-packing mirror of `texture_compute.wgsl::pack_bc7_mode6`, shared
/// for deterministic unit verification against a reference BC7 Mode 6 decoder.
#[cfg(test)]
pub(crate) fn pack_bc7_mode6_cpu(
    mut c0: [u32; 4],
    mut c1: [u32; 4],
    mut p0: u32,
    mut p1: u32,
    mut idx: [u32; 16],
) -> [u8; 16] {
    for ch in 0..4 {
        c0[ch] &= 0x7F;
        c1[ch] &= 0x7F;
    }
    p0 &= 1;
    p1 &= 1;
    if idx[0] >= 8 {
        std::mem::swap(&mut c0, &mut c1);
        std::mem::swap(&mut p0, &mut p1);
        for v in &mut idx {
            *v = 15 - (*v & 0xF);
        }
    }
    let w0: u32 = (1u32 << 6)
        | (c0[0] << 7)
        | (c1[0] << 14)
        | (c0[1] << 21)
        | ((c1[1] & 0x0F) << 28);
    let w1: u32 = ((c1[1] >> 4) & 0x07)
        | (c0[2] << 3)
        | (c1[2] << 10)
        | (c0[3] << 17)
        | (c1[3] << 24)
        | (p0 << 31);
    let w2: u32 = p1
        | ((idx[0] & 0x07) << 1)
        | ((idx[1] & 0x0F) << 4)
        | ((idx[2] & 0x0F) << 8)
        | ((idx[3] & 0x0F) << 12)
        | ((idx[4] & 0x0F) << 16)
        | ((idx[5] & 0x0F) << 20)
        | ((idx[6] & 0x0F) << 24)
        | ((idx[7] & 0x0F) << 28);
    let w3: u32 = (idx[8] & 0x0F)
        | ((idx[9] & 0x0F) << 4)
        | ((idx[10] & 0x0F) << 8)
        | ((idx[11] & 0x0F) << 12)
        | ((idx[12] & 0x0F) << 16)
        | ((idx[13] & 0x0F) << 20)
        | ((idx[14] & 0x0F) << 24)
        | ((idx[15] & 0x0F) << 28);
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&w0.to_le_bytes());
    out[4..8].copy_from_slice(&w1.to_le_bytes());
    out[8..12].copy_from_slice(&w2.to_le_bytes());
    out[12..16].copy_from_slice(&w3.to_le_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const BC7_WEIGHT4: [u32; 16] = [
        0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64,
    ];

    /// Independent bit-by-bit reference BC7 Mode 6 software decoder following
    /// Microsoft DirectX / Khronos Data Format Specification section 22.1.
    fn extract_bits(block: &[u8; 16], bit_offset: usize, count: usize) -> u32 {
        let mut val = 0u32;
        for i in 0..count {
            let bit = bit_offset + i;
            let byte = block[bit / 8];
            let b = u32::from((byte >> (bit % 8)) & 1);
            val |= b << i;
        }
        val
    }

    fn decode_bc7_mode6_reference(block: &[u8; 16]) -> Result<[[u8; 4]; 16], String> {
        let mode_bits = extract_bits(block, 0, 7);
        if mode_bits != 0b100_0000 {
            return Err(format!("expected BC7 mode 6 (0x40), got 0x{mode_bits:02x}"));
        }
        let r0 = extract_bits(block, 7, 7);
        let r1 = extract_bits(block, 14, 7);
        let g0 = extract_bits(block, 21, 7);
        let g1 = extract_bits(block, 28, 7);
        let b0 = extract_bits(block, 35, 7);
        let b1 = extract_bits(block, 42, 7);
        let a0 = extract_bits(block, 49, 7);
        let a1 = extract_bits(block, 56, 7);
        let p0 = extract_bits(block, 63, 1);
        let p1 = extract_bits(block, 64, 1);

        let ep0 = [(r0 << 1) | p0, (g0 << 1) | p0, (b0 << 1) | p0, (a0 << 1) | p0];
        let ep1 = [(r1 << 1) | p1, (g1 << 1) | p1, (b1 << 1) | p1, (a1 << 1) | p1];

        let mut indices = [0u32; 16];
        indices[0] = extract_bits(block, 65, 3);
        for i in 1..16 {
            indices[i] = extract_bits(block, 68 + (i - 1) * 4, 4);
        }

        let mut out = [[0u8; 4]; 16];
        for i in 0..16 {
            let w = BC7_WEIGHT4[indices[i] as usize];
            for ch in 0..4 {
                out[i][ch] = (((64 - w) * ep0[ch] + w * ep1[ch] + 32) >> 6) as u8;
            }
        }
        Ok(out)
    }

    #[test]
    fn bc7_mode6_bit_packing_matches_reference_decoder() {
        // 1. Solid color (odd and even channels via shared p-bit).
        let solid_even = pack_bc7_mode6_cpu([60, 100, 120, 127], [60, 100, 120, 127], 0, 0, [0; 16]);
        let dec = decode_bc7_mode6_reference(&solid_even).unwrap();
        for px in dec {
            assert_eq!(px, [120, 200, 240, 254]);
        }
        let solid_odd = pack_bc7_mode6_cpu([60, 100, 120, 127], [60, 100, 120, 127], 1, 1, [0; 16]);
        let dec = decode_bc7_mode6_reference(&solid_odd).unwrap();
        for px in dec {
            assert_eq!(px, [121, 201, 241, 255]);
        }

        // 2. Smooth 16-step RGBA gradient across all 4 channels (idx0 = 0 < 8).
        let idx_grad: [u32; 16] = std::array::from_fn(|i| i as u32);
        let grad_block = pack_bc7_mode6_cpu([0, 10, 20, 0], [127, 110, 90, 127], 0, 1, idx_grad);
        let dec_grad = decode_bc7_mode6_reference(&grad_block).unwrap();
        assert_eq!(dec_grad[0], [0, 20, 40, 0]);
        assert_eq!(dec_grad[15], [255, 221, 181, 255]);
        for i in 1..16 {
            assert!(dec_grad[i][0] >= dec_grad[i - 1][0]);
            assert!(dec_grad[i][3] >= dec_grad[i - 1][3]);
        }

        // 3. Alpha=0 / Alpha=255 transition.
        let mut alpha_idx = [0u32; 16];
        for v in alpha_idx.iter_mut().skip(8) {
            *v = 15;
        }
        let alpha_block = pack_bc7_mode6_cpu([127, 0, 0, 0], [127, 0, 0, 127], 0, 1, alpha_idx);
        let dec_alpha = decode_bc7_mode6_reference(&alpha_block).unwrap();
        for px in &dec_alpha[..8] {
            assert_eq!(px[3], 0);
        }
        for px in &dec_alpha[8..] {
            assert_eq!(px[3], 255);
        }

        // 4. Anchor index0 >= 8 MUST swap endpoints and invert all 16 indices,
        // producing bit-for-bit identical decoded pixels while storing idx0 < 8!
        let idx_flipped: [u32; 16] = std::array::from_fn(|i| (15 - i) as u32);
        assert!(idx_flipped[0] >= 8);
        let block_flipped = pack_bc7_mode6_cpu([0, 10, 20, 0], [127, 110, 90, 127], 0, 1, idx_flipped);
        assert!(
            extract_bits(&block_flipped, 65, 3) < 8,
            "anchor index 0 must be 3 bits (<8)"
        );
        let dec_flipped = decode_bc7_mode6_reference(&block_flipped).unwrap();
        for i in 0..16 {
            assert_eq!(dec_flipped[i], dec_grad[15 - i]);
        }
    }

    #[test]
    fn mip_chain_size_and_bc7_eligibility_math() {
        assert_eq!(mip_level_count(2048, 2048), 12);
        assert_eq!(mip_level_count(4096, 2048), 13);
        assert_eq!(mip_level_count(1, 1), 1);
        assert_eq!(mip_dimensions(8, 4, 0), (8, 4));
        assert_eq!(mip_dimensions(8, 4, 1), (4, 2));
        assert_eq!(mip_dimensions(8, 4, 2), (2, 1));
        assert_eq!(mip_dimensions(8, 4, 3), (1, 1));

        // 8x4 BC7: mips 8x4 (2x1=2 blk), 4x2 (1x1=1 blk), 2x1 (1x1=1 blk), 1x1 (1x1=1 blk) = 5*16 = 80B.
        assert_eq!(
            total_mip_bytes(8, 4, 4, TextureMipFormat::Bc7RgbaUnormSrgb),
            Some(80)
        );
        assert!(can_use_bc7(true, 4, 4));
        assert!(!can_use_bc7(false, 4, 4));
        assert!(!can_use_bc7(true, 6, 4));
        assert!(!can_use_bc7(true, 2, 2));
    }

    #[test]
    fn gpu_compute_downsample_straight_alpha_and_bc7_roundtrip() {
        // Exercises the real WGSL compute shaders on DX12 when an adapter is available.
        let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
            backends: wgpu::Backends::DX12,
            ..Default::default()
        });
        let Ok(adapter) = pollster_block_on_sync(instance.request_adapter(
            &wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::LowPower,
                compatible_surface: None,
                force_fallback_adapter: false,
            },
        )) else {
            return;
        };
        let supports_bc7 = adapter
            .features()
            .contains(wgpu::Features::TEXTURE_COMPRESSION_BC);
        let required_features = if supports_bc7 {
            wgpu::Features::TEXTURE_COMPRESSION_BC
        } else {
            wgpu::Features::empty()
        };
        let Ok((device, queue)) = pollster_block_on_sync(adapter.request_device(
            &wgpu::DeviceDescriptor {
                label: Some("live2d-test-device"),
                required_features,
                required_limits: wgpu::Limits::default(),
                experimental_features: wgpu::ExperimentalFeatures::disabled(),
                memory_hints: wgpu::MemoryHints::default(),
                trace: wgpu::Trace::Off,
            },
        )) else {
            return;
        };
        let mut renderer = Renderer::new(
            Arc::new(device),
            Arc::new(queue),
            wgpu::TextureFormat::Rgba8UnormSrgb,
        );
        assert_eq!(renderer.supports_bc7, supports_bc7);

        // 16x16 straight-alpha test image: top half opaque bright red (255,0,0,255),
        // bottom half transparent black (0,0,0,0) to verify zero dark halo on downsampling.
        let mut src = vec![0u8; 16 * 16 * 4];
        for y in 0..8 {
            for x in 0..16 {
                let off = (y * 16 + x) * 4;
                src[off] = 255;
                src[off + 1] = 0;
                src[off + 2] = 0;
                src[off + 3] = 255;
            }
        }
        let (_tex, encoded_opt) = renderer
            .load_texture_gpu_mips(&src, 16, 16, 8, 8, true)
            .expect("GPU downsample + mip + BC7 should succeed");
        let encoded = encoded_opt.expect("readback should return encoded mips");
        assert_eq!(encoded.width, 8);
        assert_eq!(encoded.height, 8);
        assert_eq!(encoded.mip_count, 4);

        if supports_bc7 {
            assert_eq!(encoded.format, TextureMipFormat::Bc7RgbaUnormSrgb);
            // Verify every encoded BC7 block across all 4 mips decodes cleanly as Mode 6.
            let mut offset = 0usize;
            for level in 0..4u32 {
                let (mw, mh) = mip_dimensions(8, 8, level);
                let blocks = (mw.div_ceil(4) * mh.div_ceil(4)) as usize;
                for b in 0..blocks {
                    let blk: [u8; 16] = encoded.data[offset + b * 16..offset + (b + 1) * 16]
                        .try_into()
                        .unwrap();
                    let pixels = decode_bc7_mode6_reference(&blk)
                        .expect("GPU BC7 block must decode as valid Mode 6");
                    if level == 3 {
                        // 1x1 mip: 50% red + 50% transparent => straight-alpha red (~255,0,0,~128), NOT darkened (~128,0,0,~128)!
                        assert!(pixels[0][0] >= 245, "straight-alpha edge must stay bright red, got {:?}", pixels[0]);
                        assert!((120..=136).contains(&pixels[0][3]), "expected ~50% alpha, got {:?}", pixels[0]);
                    }
                }
                offset += blocks * 16;
            }
            // Also verify direct disk-cache upload path works without error.
            let _cached_tex = renderer
                .load_compressed_texture_mips(&encoded)
                .expect("compressed mip upload should succeed");
        } else {
            assert_eq!(encoded.format, TextureMipFormat::Rgba8UnormSrgb);
        }
    }

    fn pollster_block_on_sync<F: std::future::Future>(fut: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn noop(_: *const ()) {}
        fn clone(p: *const ()) -> RawWaker {
            RawWaker::new(p, &VTABLE)
        }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = std::pin::pin!(fut);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(out) => return out,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }
}
