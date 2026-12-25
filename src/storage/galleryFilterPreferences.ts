import { normalizeGalleryFilterSnapshot, type GalleryFilterSnapshot } from '@/application/artwork/galleryGenerationConditions'
import { writeProfileLocal, profileLocalStorage } from '@/platform/web/profileStorage'
import { GALLERY_FILTER_PRESETS_KEY } from '@/utils/storageKeys'
import { decodeGalleryPresets, encodeGalleryPresets, GALLERY_FILTER_NAME_LIMIT, updateGalleryPreset } from './galleryFilterCodec'
import { tStorageRuntime } from '@/i18n/storageRuntime'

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
  let tail: Promise<unknown> = Promise.resolve()
  function commit(change: (state: ReturnType<typeof load>) => void) {
    const run = tail.catch(() => {}).then(async () => {
      const state = load()
      change(state)
      await writeProfileLocal(GALLERY_FILTER_PRESETS_KEY, encodeGalleryPresets(state.rows))
      return read()
    })
    tail = run
    return run
  }
  return {
    read,
    readState,
    save(name: string, filters: GalleryFilterSnapshot) {
      const title = name.trim()
      const snapshot = normalizeGalleryFilterSnapshot(filters)
      if (!title || title.length > GALLERY_FILTER_NAME_LIMIT) return Promise.reject(new Error(tStorageRuntime('filterPresetNameLength', { limit: GALLERY_FILTER_NAME_LIMIT })))
      return commit(({ presets, rows }) => {
        const existing = presets.find(preset => preset.name === title)
        if (!existing && presets.length >= GALLERY_FILTER_PRESET_LIMIT) throw new Error(tStorageRuntime('filterPresetLimit', { limit: GALLERY_FILTER_PRESET_LIMIT }))
        updateGalleryPreset(rows, { id: existing?.id || crypto.randomUUID(), name: title, filters: snapshot })
      })
    },
    remove(id: string) {
      return commit(({ presets, rows }) => {
        if (!presets.some(preset => preset.id === id)) throw new Error(tStorageRuntime('filterPresetMissing'))
        delete rows[id]
      })
    },
  }
}
export const galleryFilterPreferences = createGalleryFilterPreferences()
