import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { LIVE2D_QUALITY_KEY, normalizeLive2DQuality } from '@/live2d/types'

export function readQuality() {
  try { return normalizeLive2DQuality(localStorage.getItem(LIVE2D_QUALITY_KEY)) } catch { return 'original' as const }
}

export function writeQuality(quality: ReturnType<typeof normalizeLive2DQuality>) {
  localStorage.setItem(LIVE2D_QUALITY_KEY, quality)
}
