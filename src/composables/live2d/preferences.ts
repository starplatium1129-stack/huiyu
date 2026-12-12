import { readQuality, writeQuality } from '@/storage/live2dPreferences'
import { onMounted, onUnmounted, ref } from 'vue'
import { LIVE2D_QUALITY_KEY, normalizeLive2DQuality } from '@/live2d/types'

const quality = ref(readQuality())

export function useLive2DPreferences() {
  function onStorage(event: StorageEvent) {
    if (event.key === LIVE2D_QUALITY_KEY || event.key === null) quality.value = readQuality()
  }
  onMounted(() => window.addEventListener('storage', onStorage))
  onUnmounted(() => window.removeEventListener('storage', onStorage))
  return {
    quality,
    setQuality(value: unknown) {
      quality.value = normalizeLive2DQuality(value)
      try { writeQuality(quality.value) } catch { /* session-only in restricted storage */ }
    },
  }
}
