import slotModes from '#contracts/video-prompts.json?slot-modes'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
import { videoPromptModes, type VideoPromptMode, type VideoPromptRecipe, type VideoVisualSlot } from '../../../types/videoPrompt'

export const videoPromptGuidance: Record<VideoPromptMode, string> = {
  get text() { return t('guidanceText') },
  get image() { return t('guidanceImage') },
  get 'first-last-frame'() { return t('guidanceFirstLastFrame') },
  get 'motion-driver'() { return t('guidanceMotionDriver') },
  get 'voice-driver'() { return t('guidanceVoiceDriver') },
}

// The route can validate a restored recipe immediately, even before its optional
// editor loads. The tiny slot/mode index is derived from the compiler's same JSON.
export function hasVideoPromptContent(mode: VideoPromptMode, recipe: VideoPromptRecipe, description: string): boolean {
  if (description.trim()) return true
  const slots: readonly VideoVisualSlot[] = mode === 'text' ? ['subject', 'action', 'atmosphere']
    : ['action', 'camera', 'atmosphere', 'ending']
  const bit = 1 << videoPromptModes.indexOf(mode)
  return slots.some(slot => {
    const id = recipe[slot]
    return !!id && !!(slotModes[slot][id] & bit)
  })
}
