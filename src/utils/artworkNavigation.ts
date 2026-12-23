import type { ArtworkRecord } from '@/types/artwork'
import type { StoryOrigin } from '@/types/scene'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export function quickCreateUrl(sceneId: unknown): string {
  return `/prompt-builder?scene=${encodeURIComponent(String(sceneId || ''))}&quick=1`
}

const continueLabelKeys = {
  mossJob: 'navMossJob',
  qwenJob: 'navQwenJob',
  qwenEdit: 'navQwenEdit',
  remix: 'navRemix',
  continueArtwork: 'navContinueArtwork',
  galleryItem: 'navGalleryItem',
} as const

export function artworkContinueTarget(item: ArtworkRecord, mode: 'regen' | 'remix' = 'regen',
  translate: (key: keyof typeof continueLabelKeys) => string = key => tUtilsDrawing(continueLabelKeys[key])) {
  if (item.engine === 'moss-image' && typeof item.taskId === 'string' && item.taskId.trim())
    return { to: `/prompt-builder?engine=moss&job=${encodeURIComponent(item.taskId)}`, label: translate('mossJob') }
  if (item.engine === 'qwen-image') {
    if (typeof item.taskId === 'string' && item.taskId.trim())
      return { to: `/prompt-builder?editor=qwen&job=${encodeURIComponent(item.taskId)}`, label: translate('qwenJob') }
    if (item.image_id) return { to: `/prompt-builder?editor=qwen&artwork=${encodeURIComponent(item.id)}`, label: translate('qwenEdit') }
  } else if (!item.engine || ['sd', 'anima', 'krea2'].includes(item.engine)) {
    return { to: `/prompt-builder?${mode}=${encodeURIComponent(item.id)}`, label: mode === 'remix' ? translate('remix') : translate('continueArtwork') }
  }
  const title = String(item.sceneTitle || item.title || item.scene || '')
  return { to: `/gallery?q=${encodeURIComponent(title)}&fromArtwork=${encodeURIComponent(item.id)}`, label: translate('galleryItem') }
}

export function readStoryOrigin(value: unknown): StoryOrigin | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  if (!['scenarioId', 'actId', 'title', 'characterId'].every(key => typeof v[key] === 'string' && v[key] && (v[key] as string).length <= 200)) return
  return { scenarioId: v.scenarioId as string, actId: v.actId as string, title: v.title as string,
    characterId: v.characterId as string, ...(typeof v.outfitId === 'string' && v.outfitId.length <= 200 ? { outfitId: v.outfitId } : {}),
    ...(typeof v.outfitProse === 'string' && v.outfitProse.length <= 2000 ? { outfitProse: v.outfitProse } : {}) }
}

export function storyOriginRoute(origin: StoryOrigin) {
  return { path: '/prompt-builder', query: { scenario: origin.scenarioId, act: origin.actId,
    ...(['nene','natsume'].includes(origin.characterId) ? { char: origin.characterId } : { cast: origin.characterId, outfit: origin.outfitId }) } }
}
