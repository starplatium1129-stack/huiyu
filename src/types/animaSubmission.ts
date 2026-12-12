import type { KreaStyleLoraSelection } from '@/types/generation'
import type { AnimaGenerationState, AnimaSketchControl, AnimaPromptRegion, AnimaResultContext } from './anima'

export interface AnimaRequest {
  prompt: string
  negative: string
  profileId: string
  modelId: string
  loraId: string | null
  loraStrength: number | null
  width: number
  height: number
  steps: number
  cfg: number
  sampler?: string
  scheduler?: string
  seed?: number
  character: string | null
  styleLoraId?: string
  styleLoraStrength?: number
  styleLoras?: KreaStyleLoraSelection[]
  hiresFix?: boolean
  hiresOnly?: boolean
  ultraSharpClassic?: boolean
  hiresScale?: number
  hiresDenoise?: number
  hiresSteps?: number
  hiresCfg?: number
  hiresUpscaler?: AnimaGenerationState['hiresUpscaler']
  /** Native: omitted is automatic, false disables, true requires a matching accepted profile. */
  teaCache?: boolean
  teaCacheThresh?: number
  initImage?: string
  maskImage?: string
  maskPrompt?: string
  maskThreshold?: number
  denoisingStrength?: number
  growMaskBy?: number
  sketchControl?: AnimaSketchControl
  regions?: AnimaPromptRegion[]
}

/** A detached submission recipe; preparing tools and hires never reread the form. */
export interface AnimaSubmission {
  family: 'anima' | 'krea2'
  request: AnimaRequest
  context: AnimaResultContext | null
}
