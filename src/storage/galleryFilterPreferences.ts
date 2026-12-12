import { normalizeGalleryFilterSnapshot, type GalleryFilterSnapshot } from '@/application/artwork/galleryGenerationConditions'
import { writeProfileLocal, profileLocalStorage, type ProfileWriteReceipt } from '@/platform/web/profileStorage'
import { GALLERY_FILTER_PRESETS_KEY } from '@/utils/storageKeys'
import { decodeGalleryPresets, encodeGalleryPresets, GALLERY_FILTER_NAME_LIMIT, updateGalleryPreset } from './galleryFilterCodec'

export { GALLERY_FILTER_NAME_LIMIT, type GalleryFilterPreset } from './galleryFilterCodec'

const GALLERY_FILTER_PRESET_LIMIT = 24

function createGalleryFilterPreferences() {
  function load() {
    return decodeGalleryPresets(profileLocalStorage.getItem(GALLERY_FILTER_PRESETS_KEY))
  }
  function readState() {
    const { presets, skipped } = load()
    return { presets, skipped }
  }
  const read = () => readState().presets
  let receipt: ProfileWriteReceipt | null = null
  async function commit(change: (state: ReturnType<typeof load>) => void) {
    await receipt?.confirm()
    const state = load()
    change(state)
    receipt = writeProfileLocal(GALLERY_FILTER_PRESETS_KEY, encodeGalleryPresets(state.rows))
    await receipt.confirm()
    return read()
  }
  return {
    read,
    readState,
    save(name: string, filters: GalleryFilterSnapshot) {
      const title = name.trim()
      const snapshot = normalizeGalleryFilterSnapshot(filters)
      if (!title || title.length > GALLERY_FILTER_NAME_LIMIT) return Promise.reject(new Error(`组合名称需为 1–${GALLERY_FILTER_NAME_LIMIT} 个字。`))
      return commit(({ presets, rows }) => {
        const existing = presets.find(preset => preset.name === title)
        if (!existing && presets.length >= GALLERY_FILTER_PRESET_LIMIT) throw new Error(`最多保存 ${GALLERY_FILTER_PRESET_LIMIT} 个组合，请先移除不再使用的组合。`)
        updateGalleryPreset(rows, { id: existing?.id || crypto.randomUUID(), name: title, filters: snapshot })
      })
    },
    remove(id: string) {
      return commit(({ presets, rows }) => {
        if (!presets.some(preset => preset.id === id)) throw new Error('该组合已移除或无法读取，请刷新后重试。')
        delete rows[id]
      })
    },
  }
}
export const galleryFilterPreferences = createGalleryFilterPreferences()
