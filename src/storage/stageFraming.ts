import { profileLocalStorage, subscribeProfileKey } from '../platform/web/profileStorage.ts'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { STAGE_FRAMING_KEY } from '@/utils/storageKeys'

export type Framing = { zoom: number; x: number; y: number }

function savedFrames(): Record<string, Partial<Framing>> {
  const value: unknown = JSON.parse(profileLocalStorage.getItem(STAGE_FRAMING_KEY) || '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tStorageRuntime('framingUnreadable'))
  return value as Record<string, Partial<Framing>>
}

export function readStageFrame(key: string) { return savedFrames()[key] }
export const watchStageFrames = (change: () => void) => subscribeProfileKey(STAGE_FRAMING_KEY, change)

/** Retain just this axis when another window edits the same role or another surface. */
export function saveStageFrame(key: string, axis: keyof Framing, value: number) {
  const frames = savedFrames(), record = frames[key]
  const previous = record && typeof record === 'object' && !Array.isArray(record) ? record : undefined
  if (previous?.[axis] === value) return
  profileLocalStorage.setItem(STAGE_FRAMING_KEY, JSON.stringify({ ...frames, [key]: { ...previous, [axis]: value } }))
}
export function resetStageFrame(key: string) {
  const frames = savedFrames()
  if (!Object.hasOwn(frames, key)) return
  delete frames[key]
  profileLocalStorage.setItem(STAGE_FRAMING_KEY, JSON.stringify(frames))
}
