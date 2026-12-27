//! Full-resolution single-channel mask allocation.
use super::*;

impl Renderer {
    pub(super) fn ensure_mask_resource(&mut self, channel_index: usize, width: u32, height: u32) {
        if self.model_cache.as_ref().expect("model GPU cache").channels[channel_index].gpu.is_some() {
            return;
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("live2d-mask"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: MASK_TEXTURE_FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("live2d-mask-bg"),
            layout: &self.tex_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.mask_sampler),
                },
            ],
        });
        let cache = self.model_cache.as_mut().expect("model GPU cache");
        cache.channels[channel_index].gpu = Some(MaskGpuResources {
            _texture: texture,
            view,
            bind_group,
        });
    }
}
