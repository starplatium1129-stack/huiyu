import { loadInitialState, saveAffection, type AffectionStoreState } from '@/storage/companionAffection'
export { readCompanionAffectionActivity } from '@/storage/companionAffection'
import { ref } from 'vue'
import {
  COMPANION_AFFECTION_KEY,
} from '@/utils/storageKeys'
import {
  getAffectionLevel,
  type AffectionLevelInfo,
} from '@/utils/companionAffectionLevels'

const DEFAULT_SCORES: Record<string, number> = {
  natsume: 15,
  nene: 25,
}

const state = ref<AffectionStoreState>(loadInitialState())

if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === null || event.key === COMPANION_AFFECTION_KEY) state.value = loadInitialState()
})

export function useCompanionAffection() {
  function getScore(character: string): number {
    return state.value[character]?.score ?? DEFAULT_SCORES[character] ?? 10
  }

  function getLevelInfo(character: string): AffectionLevelInfo {
    return getAffectionLevel(getScore(character))
  }

  function addScore(character: string, delta: number): number {
    try { state.value = loadInitialState(true) } catch { return 0 }
    const current = getScore(character)
    if (!Number.isFinite(delta)) return 0
    const previous = state.value
    const next = Math.max(0, Math.min(100, current + delta))

    state.value = {
      ...state.value,
      [character]: {
        score: next,
        lastInteractedAt: Date.now(),
      },
    }
    if (!saveAffection(state.value)) {
      state.value = previous
      return 0
    }

    return next - current
  }

  return {
    getScore,
    getLevelInfo,
    addScore,
  }
}
