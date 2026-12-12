import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { STAGE_FRAMING_KEY } from '@/utils/storageKeys'

export type Framing = { zoom: number; x: number; y: number }

function savedFrames(): Record<string, Partial<Framing>> {
  return JSON.parse(localStorage.getItem(STAGE_FRAMING_KEY) || '{}')
}

export function readStageFrame(key: string) { return savedFrames()[key] }
export function saveStageFrame(key: string, frame: Framing) {
  localStorage.setItem(STAGE_FRAMING_KEY, JSON.stringify({ ...savedFrames(), [key]: frame }))
}
