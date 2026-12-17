import slotModes from '#contracts/video-prompts.json?slot-modes'
import { videoPromptModes, type VideoPromptMode, type VideoPromptRecipe, type VideoVisualSlot } from '../../../types/videoPrompt'

export const videoPromptGuidance: Record<VideoPromptMode, string> = {
  text: '交代谁在什么地方，再写一个清楚的动作和收尾。',
  image: '从首帧接着写，描述接下来怎么动。',
  'first-last-frame': '写清姿态、机位或光线怎么从首帧过渡到尾帧。',
  'motion-driver': '动作由参考视频决定。可以补充光影、画风和神态。',
  'voice-driver': '口型跟随配音。可以补充说话时的情绪、眼神和光影。',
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
