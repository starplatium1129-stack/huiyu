import { readStoryOrigin } from '@/utils/artworkNavigation'
import { withArtworkStaging } from '@/storage/artworkSession'
import { useVideoStore, type VideoCtxPayload } from '@/stores/videoStore'
import type { ArtworkRepository } from '@/storage/artworkRepository'
import { VIDEO_CONTEXT_KEY, VIDEO_SHOTS_CONTEXT_KEY } from '@/utils/storageKeys'
import { sameTempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { tComposablesRoot } from '@/i18n/composablesRoot'

export type VideoTransferImage = Readonly<Omit<VideoCtxPayload, 'imageId'> & { blob: Blob }>
export interface VideoTransferOwner {
  repository: ArtworkRepository
  logicalOwner: TempResultOwner
  signal: AbortSignal
  current(): boolean
}
export function checkVideoTransfer(owner: VideoTransferOwner) {
  owner.signal.throwIfAborted()
  if (!owner.current()) throw new Error(tComposablesRoot('vbSourceChanged'))
}
export function readShotsCount(): number { return useVideoStore().pendingShotCtxs.length }

const VIDEO_DROP_TAG = /^(safe|score_\d+|best quality|high quality|masterpiece|absurdres|highres|newest|ultra[- ]detailed|amateur|official art|rating:\S+|source:\S+)$/i
const VIDEO_SUBJECT_PHRASE: Record<string, string> = {
  '1girl': 'a girl', '2girls': 'two girls', '1boy': 'a boy', '2boys': 'two boys',
  '1woman': 'a woman', '1man': 'a man', 'solo': 'solo', 'no_humans': 'no humans',
}
const VIDEO_CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

function normalizeVideoToken(token: string): string {
  let value = token.trim().replace(/^\((.+):\d+(?:\.\d+)?\)$/, '$1')
  if (/^\(.+\)$/.test(value) && (value.match(/\(/g) || []).length === (value.match(/\)/g) || []).length) {
    value = value.slice(1, -1)
  }
  return value.replace(/_/g, ' ').trim()
}

function looksLikeTagStream(prompt: string): boolean {
  const tokens = prompt.split(',').map(token => token.trim()).filter(Boolean)
  if (tokens.length < 5) return false
  if (tokens.some(token => Object.prototype.hasOwnProperty.call(VIDEO_SUBJECT_PHRASE, normalizeVideoToken(token).toLowerCase()))) return true
  return tokens.reduce((sum, token) => sum + token.length, 0) / tokens.length <= 25
}

/** 词条流 → 视频提示词自然语言；已像自然语言的输入原样返回。 */
export function tagsToVideoProse(prompt: string): string {
  const input = String(prompt || '').trim()
  if (!input || VIDEO_CJK_RE.test(input) || !looksLikeTagStream(input)) return input
  const tokens = input.split(',').map(token => token.trim()).filter(Boolean)
  const kept: string[] = []
  let subject = '', hair = '', eyes = ''
  for (const token of tokens) {
    const normalized = normalizeVideoToken(token)
    const lower = normalized.toLowerCase()
    if (!normalized || VIDEO_DROP_TAG.test(normalized)) continue
    if (Object.prototype.hasOwnProperty.call(VIDEO_SUBJECT_PHRASE, lower) && !subject) { subject = VIDEO_SUBJECT_PHRASE[lower]; continue }
    if (/hair$/i.test(lower) && !hair) { hair = normalized; continue }
    if (/eyes?$/i.test(lower) && !eyes) { eyes = normalized; continue }
    kept.push(normalized)
  }
  const looks = [hair, eyes].filter(Boolean)
  const head = subject
    ? `${subject}${looks.length ? ' with ' + looks.join(' and ') : ''}`
    : looks.length ? `a figure with ${looks.join(' and ')}` : ''
  return [head, ...kept].filter(Boolean).join(', ')
}

/** Media I/O and acknowledgement belong to this lazy bridge, never the Store.
 * A published ctx is already a recovery source; unknown flushes retain its alias. */
export function createVideoTransfer() {
  type Destination = 'video' | 'shots'
  let pending: { ctx: VideoCtxPayload; destination: Destination; logicalOwner: TempResultOwner } | null = null

  async function confirm(owner: VideoTransferOwner) {
    checkVideoTransfer(owner)
    try { await useVideoStore().confirmDrafts([pending?.destination === 'shots' ? VIDEO_SHOTS_CONTEXT_KEY : VIDEO_CONTEXT_KEY]) }
    catch (error) { throw new Error(tComposablesRoot('vbHandoffNotSaved'), { cause: error }) }
    checkVideoTransfer(owner)
  }
  async function resumePending(owner: VideoTransferOwner) {
    if (!pending) return null
    checkVideoTransfer(owner)
    if (!sameTempResultOwner(pending.logicalOwner)) throw new Error(tComposablesRoot('vbOtherSource'))
    const store = useVideoStore(), imageId = pending.ctx.imageId
    const retained = pending.destination === 'video'
      ? store.pendingImageCtx?.imageId === imageId || store.videoDraft?.importSourceImageId === imageId
      : store.pendingShotCtxs.some(ctx => ctx.imageId === imageId) || store.shotsDraft?.shots.some(shot => shot.importSourceImageId === imageId)
    if (!retained) throw new Error(tComposablesRoot('vbCannotVerify'))
    const destination = pending.destination
    await confirm(owner)
    pending = null
    return destination
  }
  async function publish(image: VideoTransferImage, destination: Destination, owner: VideoTransferOwner) {
    checkVideoTransfer(owner)
    if (pending) throw new Error(tComposablesRoot('vbConfirmFirst'))
    const store = useVideoStore()
    // A failed navigation must not overwrite the sole, unconsumed video inbox.
    if (destination === 'video' && store.pendingImageCtx) {
      await confirm(owner)
      return { count: readShotsCount(), reused: true }
    }
    return withArtworkStaging(async () => {
      let imageId = '', published = false
      try {
        checkVideoTransfer(owner)
        if (!image.blob.size) throw new Error(tComposablesRoot('vbImageUnreadable'))
        imageId = await owner.repository.putImage(image.blob)
        checkVideoTransfer(owner)
        const ctx: VideoCtxPayload = { imageId, storyOrigin: readStoryOrigin(image.storyOrigin), prompt: image.prompt, story: image.story,
          blueprintId: image.blueprintId, characterId: image.characterId,
          outfitId: image.outfitId ?? null, sceneId: image.sceneId }
        published = destination === 'video' ? store.stageImageCtx(ctx) : store.appendShotCtx(ctx).ok
        if (!published) throw new Error(tComposablesRoot('vbQueueWriteFailed'))
        pending = { ctx, destination, logicalOwner: owner.logicalOwner }
        await confirm(owner)
        pending = null
        return { count: readShotsCount(), reused: false }
      } finally {
        // Only this fresh, unpublished alias can be released through its owner.
        if (imageId && !published && owner.current()) await owner.repository.deleteImage(imageId)
          .catch(error => console.warn('[video-bridge] unpublished image cleanup failed', error))
      }
    })
  }
  return { publish, resumePending }
}
