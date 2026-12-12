import { loadInitialState, saveAffection, type AffectionStoreState } from '@/storage/companionAffection'
export { readCompanionAffectionActivity } from '@/storage/companionAffection'
import { ref } from 'vue'
import {
  COMPANION_AFFECTION_KEY,
} from '@/utils/storageKeys'
import {
  getAffectionLevel,
  pickAffectionMotion,
  type AffectionLevelInfo,
  type AffectionMotionEntry,
} from '@/utils/companionAffection'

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

  /**
   * 针对点击互动挑选合适的动作并应用好感度加成
   */
  function dispatchInteractiveMotion(character: string, group: string): {
    index: number
    entry?: AffectionMotionEntry
    bonusAwarded?: number
  } | null {
    const currentScore = getScore(character)
    const picked = pickAffectionMotion(character, group, currentScore)

    if (!picked) {
      return null
    }

    let bonusAwarded: number | undefined
    if (picked.entry.bonus && picked.entry.bonus > 0) {
      bonusAwarded = addScore(character, picked.entry.bonus)
    }

    return {
      index: picked.index,
      entry: picked.entry,
      bonusAwarded,
    }
  }

  return {
    getScore,
    getLevelInfo,
    addScore,
    dispatchInteractiveMotion,
  }
}
