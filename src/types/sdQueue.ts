export interface SDQueueJob {
  attempt?: { key: string; submitted: boolean; cancelRequested?: boolean }
  removeRequested?: boolean
  context?: import('@/types/anima').AnimaResultContext
  id: string
  title: string
  prompt: string
  negative: string
  sceneId: string | null
  sceneTitle: string
  char: string
  story: string
  size: string
  seed: number
  cfg: number
  steps: number
  sampler: string
  scheduler: string
  checkpoint: string
  lora?: string
  hiresFix: boolean
  hiresScale: number
  hiresUpscaler: string
  hiresSteps: number
  denoisingStrength: number
  faceDetailer: boolean
}
