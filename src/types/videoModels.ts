import type { VideoInputMode } from '../../types/videoPrompt'
import type { DrivingInput } from './generation'

export type WanResolution = 480 | 720
export type H3StepChoice = 'auto' | H3Steps
export type VideoMode = VideoInputMode
export type VideoQuality = 'fast' | 'standard' | 'fine'
export type VideoAttention = 'auto' | 'sdpa' | 'sage' | 'flash2' | 'h3-sol' | 'h3-sla' | 'h3-fused'
export type H3Steps = 2 | 4 | 8 | 20

export interface VideoModelStatus {
  id: string
  engine?: 'sd-cpp'
  label: string
  family: string
  tier: string
  summary: string
  executable: boolean
  available: boolean
  reason: string
  modes: VideoMode[]
  durations?: VideoDefaults['duration'][]
  qualities?: VideoQuality[]
  supportsNegative?: boolean
  supportsGeneratedAudio?: boolean
  drivingInput?: DrivingInput
  attentionModes?: VideoAttention[]
  turboSteps?: (2 | 4 | 8)[]
  h3LightVae?: boolean
  h3Dwd?: boolean
  h3StandardSteps?: 20
  h3HdCanvases?: Record<string, [number, number]>
  defaults?: { steps?: H3Steps }
  canvases?: Record<string, [number, number]> | null
  requirements: string[]
  missing: string[]
}

export interface VideoDefaults {
  modelId: string
  aspectRatio: 'landscape' | 'portrait' | 'square' | 'original'
  /** H3 额外支持 10s/15s 长镜（训练区间 124–362 帧，16GB 真机已验证）。 */
  duration: 2 | 3 | 5 | 10 | 15
  camera: 'still' | 'push' | 'pull' | 'pan' | 'orbit'
  motion: 'subtle' | 'natural' | 'expressive'
  quality: VideoQuality
}
