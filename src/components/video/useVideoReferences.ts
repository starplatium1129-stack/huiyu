import { onActivated, onDeactivated, onScopeDispose, ref, type Ref } from 'vue'
import { uploadVideoImage } from '@/api/videoApi'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { artworkRepository } from '@/storage/artworkRepository'
import { withArtworkStaging } from '@/storage/artworkSession'
import type { VideoReferenceImage } from '@/stores/videoStore'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'

export const MAX_VIDEO_REFERENCES = 9
const imageTypes = ['image/png', 'image/jpeg', 'image/webp']

export function useVideoReferences(images: Ref<VideoReferenceImage[]>) {
  const busy = ref(false), error = ref('')
  const owner = tempResultOwner()
  const active = ref(true)
  let disposed = false
  onActivated(() => { active.value = true })
  onDeactivated(() => { active.value = false })
  onScopeDispose(() => { active.value = false; disposed = true })

  function choose(event: Event) {
    const input = event.target as HTMLInputElement
    const files = Array.from(input.files ?? [])
    input.value = ''
    return add(files)
  }

  async function add(files: File[]) {
    if (!files.length || busy.value || !active.value || !sameTempResultOwner(owner)) return
    error.value = ''
    if (images.value.length + files.length > MAX_VIDEO_REFERENCES) {
      error.value = t('refsMaxExceeded', { max: MAX_VIDEO_REFERENCES })
      return
    }
    if (files.some(file => !imageTypes.includes(file.type) || file.size === 0 || file.size > 20 * 1024 ** 2)) {
      error.value = t('refsInvalidFile')
      return
    }
    // A cached route still owns the local selection. Finish its writes, but
    // never append a late receipt to a replaced draft or a different session.
    const repository = artworkRepository, session = imageMediaSession()
    let expected = images.value
    const current = () => !disposed && images.value === expected && sameTempResultOwner(owner)
      && repository === artworkRepository && session === imageMediaSession()
    busy.value = true
    try {
      await withArtworkStaging(async () => {
        for (const file of files) {
          if (!current()) return
          const imageId = await repository.putImage(file)
          if (!current()) return
          if (!images.value.some(image => image.imageId === imageId)) {
            if (images.value.length >= MAX_VIDEO_REFERENCES) throw new Error(t('refsMaxReached', { max: MAX_VIDEO_REFERENCES }))
            images.value = [...images.value, { imageId, name: file.name }]
            expected = images.value
          }
        }
      })
    } catch (cause) {
      if (current()) error.value = cause instanceof Error ? cause.message : t('refsSaveFailed')
    } finally {
      busy.value = false
    }
  }

  function remove(imageId: string) {
    images.value = images.value.filter(image => image.imageId !== imageId)
    error.value = ''
  }

  function move(index: number, by: -1 | 1) {
    const target = index + by
    if (busy.value || !images.value[index] || !images.value[target]) return false
    const next = [...images.value]
    const [image] = next.splice(index, 1)
    if (!image) return false
    next.splice(target, 0, image)
    images.value = next
    return true
  }

  async function resolve(signal: AbortSignal) {
    const sources = images.value, repository = artworkRepository, session = imageMediaSession()
    const check = () => {
      signal.throwIfAborted()
      if (!active.value || !sameTempResultOwner(owner) || sources !== images.value
        || session !== imageMediaSession() || repository !== artworkRepository) throw new Error(t('refsChanged'))
    }
    const references: string[] = []
    for (const { imageId, name } of sources) {
      check()
      const blob = await repository.getImage(imageId, signal)
      check()
      if (!blob?.size) throw new Error(t('refsReadFailed', { name }))
      const { name: uploaded } = await uploadVideoImage(blob, 'reference', signal)
      if (references.includes(uploaded)) throw new Error(t('refsDuplicate'))
      references.push(uploaded)
    }
    check()
    return { references }
  }

  return { active, busy, error, add, choose, move, remove, resolve }
}
