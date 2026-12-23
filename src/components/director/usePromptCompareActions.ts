import { onBeforeUnmount, reactive, ref } from 'vue'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { downloadDrawingPng } from '@/utils/drawingImage'
import type { CompareSide, ResultSnapshot } from '@/composables/prompt/usePromptResultActions'
import { drawingComparisonText } from '@/i18n/drawingComparison'

/** Both views operate on the same requests, saved-state receipts and transient feedback. */
export function usePromptCompareActions(
  isSaving: (side: CompareSide) => boolean,
  save: (side: CompareSide) => void,
  applySeed: (seed: number, side: CompareSide) => void,
) {
  const downloading = reactive<Record<CompareSide, boolean>>({
    previous: false,
    current: false,
  })
  const lockedSeedSide = ref<CompareSide | null>(null)
  const downloadedSide = ref<CompareSide | null>(null)
  let seedTimer: ReturnType<typeof setTimeout> | undefined
  let downloadTimer: ReturnType<typeof setTimeout> | undefined

  let mounted = true
  onBeforeUnmount(() => {
    mounted = false
    clearTimeout(seedTimer)
    clearTimeout(downloadTimer)
  })

  function onApplySeed(seed: number, side: CompareSide) {
    applySeed(seed, side)
    lockedSeedSide.value = side
    clearTimeout(seedTimer)
    seedTimer = setTimeout(() => {
      if (lockedSeedSide.value === side) lockedSeedSide.value = null
    }, 1800)
  }

  async function onDownload(snap: ResultSnapshot, side: CompareSide) {
    if (downloading[side] || !snap.url) return
    downloading[side] = true
    try {
      const response = await runtimeFetch(snap.url, { cache: 'no-store' })
      if (!response.ok) return
      const blob = await response.blob()
      if (!blob.size) return
      const tag = side === 'previous' ? drawingComparisonText('previous') : drawingComparisonText('current')
      const suffix = snap.seed !== null ? String(snap.seed) : 'snapshot'
      const saved = await downloadDrawingPng(blob, drawingComparisonText('compareFilename', { side: tag, suffix }))
      if (saved && mounted) {
        downloadedSide.value = side
        clearTimeout(downloadTimer)
        downloadTimer = setTimeout(() => {
          if (downloadedSide.value === side) downloadedSide.value = null
        }, 1800)
      }
    } catch (error) {
      console.warn('[compare-download]', error)
    } finally {
      downloading[side] = false
    }
  }

  return { isSaving, save, onApplySeed, onDownload, downloading, lockedSeedSide, downloadedSide }
}

export type PromptCompareActions = ReturnType<typeof usePromptCompareActions>
