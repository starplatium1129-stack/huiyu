import { collectLiveLocalSettings, ARTWORK_HISTORY_KV_KEY, ARTWORK_PROJECTS_KV_KEY, TEMP_RESULT_KEY, VIDEO_CONTEXT_KEY, VIDEO_SHOTS_CONTEXT_KEY, VIDEO_DRAFT_KEY, VIDEO_SHOTS_DRAFT_KEY, BATCH_DRAW_PLAN_KEY } from './storageKeys.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export function readLocalImageReferences(storage: Parameters<typeof collectLiveLocalSettings>[0]): unknown[] {
  const values = Object.values(collectLiveLocalSettings(storage))
  for (const key of [ARTWORK_HISTORY_KV_KEY, ARTWORK_PROJECTS_KV_KEY]) {
    const raw = storage.getItem(key)
    if (raw) values.push(raw)
  }
  return values.map(value => {
    try { return JSON.parse(value) } catch {
      if (/^\s*[\[{]/.test(value)) throw new Error(tUtilsDrawing('localPrefsReadFailed'))
      return value
    }
  })
}

export function readSessionImageReferences(storage: Pick<Storage, 'getItem'>): unknown[] {
  return [TEMP_RESULT_KEY, VIDEO_CONTEXT_KEY, VIDEO_SHOTS_CONTEXT_KEY, VIDEO_DRAFT_KEY, VIDEO_SHOTS_DRAFT_KEY, BATCH_DRAW_PLAN_KEY].map(key => {
    const raw = storage.getItem(key)
    if (!raw) return null
    try { return JSON.parse(raw) } catch { throw new Error(tUtilsDrawing('localDraftReadFailed')) }
  })
}
