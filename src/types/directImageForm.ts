import type { MossAcceleration, MossMemoryMode, MossSampler } from '../config/directImageModels'

export interface DirectImageDraftForm {
  modelId: string; prompt: string; negative: string; width: number; height: number; steps: number; cfg: number; seed: number
  mossAcceleration?: MossAcceleration; mossMemoryMode?: MossMemoryMode; mossTextPrecision?: 'auto' | 'bf16' | 'fp8' | 'int8'; mossCompile?: boolean
  mossSpectrumFlexWindow?: number
  mossSampler?: MossSampler
  mossWeightPrecision?: 'auto' | 'fp16' | 'int8'
  mossLayout?: string
  mossLayoutContext?: string
  mossUseTaskPrompt?: boolean
}

// Legacy drafts can omit controls. The editor fills them before submission.
export type DirectImageForm = DirectImageDraftForm & Required<Pick<DirectImageDraftForm,
  'mossAcceleration' | 'mossMemoryMode' | 'mossTextPrecision' | 'mossCompile' | 'mossSpectrumFlexWindow' | 'mossSampler' | 'mossWeightPrecision'>>
