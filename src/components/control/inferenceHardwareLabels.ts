import type { AnimaAcceleration } from '@/types/anima'
import type { InferenceProbeResponse } from '@/types/generation'

export function accelerationShortLabel(value: AnimaAcceleration): string {
  switch (value) {
    case 'auto': return '自动优选'
    case 'compiled-fused-sage': return '极速 · LoRA融合'
    case 'compiled-fused': return '编译 · LoRA融合'
    case 'compiled-sage': return '编译 + Sage'
    case 'sage': return 'SageAttention'
    default: return '标准兼容'
  }
}

export function inferenceDeviceLabel(probe: InferenceProbeResponse | null): string {
  const value = probe?.probe
  const backend = value?.backend ?? (value?.cudaAvailable ? 'cuda' : undefined)
  if (!backend) return '未检测到可用显卡'
  const label = { cuda: 'CUDA', rocm: 'ROCm', xpu: 'XPU' }[backend]
  return `${label} · ${value?.deviceName || '未知设备'}`
}
