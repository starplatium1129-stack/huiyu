import { inferenceHardwareLabelsText } from '@/i18n/inferenceHardwareLabels'
import type { AnimaAcceleration } from '@/types/anima'
import type { InferenceProbeResponse } from '@/types/generation'

export function accelerationShortLabel(value: AnimaAcceleration): string {
  switch (value) {
    case 'auto': return inferenceHardwareLabelsText('auto')
    case 'compiled-fused-sage': return inferenceHardwareLabelsText('fast')
    case 'compiled-fused': return inferenceHardwareLabelsText('compiled')
    case 'compiled-sage': return inferenceHardwareLabelsText('compiledSage')
    case 'sage': return 'SageAttention'
    default: return inferenceHardwareLabelsText('standard')
  }
}

export function inferenceDeviceLabel(probe: InferenceProbeResponse | null): string {
  const value = probe?.probe
  const backend = value?.backend ?? (value?.cudaAvailable ? 'cuda' : undefined)
  if (!backend) return inferenceHardwareLabelsText('noGpu')
  const label = { cuda: 'CUDA', rocm: 'ROCm', xpu: 'XPU' }[backend]
  return `${label} · ${value?.deviceName || inferenceHardwareLabelsText('unknown')}`
}
