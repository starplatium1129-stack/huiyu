import type { ArtworkCastSnapshot, DraftReferenceInput } from '@/types/prompt'

export interface ArtworkRecord extends ArtworkCastSnapshot {
  referenceInput?: DraftReferenceInput | null
  storyOrigin?: import('./scene').StoryOrigin
  id: string | number
  engine?: string
  subject?: string
  characterId?: string
  outfitId?: string
  blueprintId?: string | null
  preview?: boolean
  timestamp?: string | number
  character?: string
  scene?: string | null
  sceneTitle?: string | null
  story?: string
  prompt?: string
  size?: string
  rating?: Record<string, unknown>
  lora?: string | null
  checkpoint?: string
  seed?: string | number
  sampler?: string
  favorite?: boolean
  reviewState?: 'candidate' | 'preferred' | 'rejected'
  version?: string | number
  width?: string | number | null
  height?: string | number | null
  image_width?: string | number | null
  image_height?: string | number | null
  actual?: { width?: string | number; height?: string | number }
  image_id?: string
  image_url?: string
  image_data?: string
  project?: string
  [key: string]: unknown
}

export interface ArtworkSearchSummary {
  id: string | number
  title?: unknown
  sceneTitle?: unknown
  scene?: unknown
  timestamp?: unknown
  size?: unknown
}
