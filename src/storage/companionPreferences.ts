import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { COMPANION_BEHAVIOR_KEY, COMPANION_LIVE2D_KEY } from '../utils/storageKeys.ts'
import { normalizeCompanionConfig } from '../utils/companionBehavior.ts'

export function readBehaviorConfig() {
  try {
    return normalizeCompanionConfig(JSON.parse(localStorage.getItem(COMPANION_BEHAVIOR_KEY) || 'null'))
  } catch {
    return normalizeCompanionConfig(null)
  }
}

export function saveBehaviorConfig(config: Readonly<ReturnType<typeof normalizeCompanionConfig>>) {
  localStorage.setItem(COMPANION_BEHAVIOR_KEY, JSON.stringify(config))
}

export function readLive2dOverride() {
  const value = localStorage.getItem(COMPANION_LIVE2D_KEY)
  return value == null ? null : value === 'true'
}

export function saveLive2dOverride(enabled: boolean) {
  localStorage.setItem(COMPANION_LIVE2D_KEY, String(enabled))
}
