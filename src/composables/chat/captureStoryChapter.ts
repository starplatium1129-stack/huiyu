import { artworkRepository } from '@/storage/artworkRepository'
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { getCardSpriteRecord, type CardSpriteEmotion } from '@/utils/chatCardSprites'
import { extractStatusUpdate } from '@/utils/chatSceneState'
import { inferEmotion } from '@/utils/stream'
import { stripChatMarkupForSpeech } from '@/utils/chatMessageFormat'
import type { CompanionChatImage } from '@/types/companion'
import type { ChatMessage } from './chatStorageState'
import { storyMediaType, decodeStoryChapter, STORY_MAX_ASSET_BYTES, STORY_MAX_BYTES, type StoryChapter, type StoryLine, type StoryMedia, type StoryMediaKind } from '@/application/story/storyChapter'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

interface CaptureStoryInput {
  title: string
  characterId: string
  characterName: string
  userName: string
  portrait: string
  background?: CompanionChatImage
  backgroundUrl?: string
  messages: readonly ChatMessage[]
  cachedAudio(mid: string): readonly Blob[]
  assertCurrent(): void
  signal: AbortSignal
}
type ImageRef = { path: string; imageId?: string }

const taskImagePath = /^\/api\/tasks\/v1\/[\w.-]+\/results\/\d+(?:\?[^#]*)?$/u
const staticImagePath = /^\/(?:assets\/(?:characters\/|chibi\/)|scene-showcase\/|api\/character-art\/|_app\/)[^?#\\]+(?:\?[^#]*)?$/u

function checkedUrl(path: string) {
  if (/^data:image\/(?:png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/u.test(path) && path.length <= STORY_MAX_ASSET_BYTES * 1.4) return path
  if (path.length > 2048) return undefined
  if (path.startsWith(`blob:${location.origin}/`)) return path
  let url: URL
  try { url = new URL(path, location.origin) } catch { return undefined }
  if (url.origin !== location.origin || url.username || url.password || url.hash || /(?:%2f|%5c|%2e|\\)/i.test(url.pathname)) return undefined
  const suffix = url.pathname + url.search
  return staticImagePath.test(suffix) || taskImagePath.test(suffix) ? suffix : undefined
}

async function fetchStoryImage(path: string, signal: AbortSignal): Promise<Blob | undefined> {
  const source = checkedUrl(path)
  if (!source) return undefined
  const combined = AbortSignal.any([signal, AbortSignal.timeout(6000)])
  const response = await runtimeFetch(source, {
    signal: combined, redirect: 'error',
    cache: source.startsWith('data:') || source.startsWith('blob:') ? undefined : 'force-cache',
  })
  const mime = storyMediaType('image', response.headers.get('content-type') ?? '')
  if (!response.ok || !response.body || !mime || Number(response.headers.get('content-length')) > STORY_MAX_ASSET_BYTES) {
    await response.body?.cancel().catch(() => {})
    return undefined
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > STORY_MAX_ASSET_BYTES) { await reader.cancel(); return undefined }
      chunks.push(new Uint8Array(chunk.value))
    }
    return bytes ? new Blob(chunks, { type: mime }) : undefined
  } finally {
    reader.releaseLock()
  }
}

function reportedAffection(text: string) {
  const block = [...text.matchAll(/<status\b[^>]*>([\s\S]*?)(?:<\/status>|$)/gi)].at(-1)?.[1]
  const value = block?.match(/^[\t ]*(?:[-*•]\s*)?(?:好感度?|亲密度|affection|intimacy)[：:]\s*(\d{1,3})(?:\s*\/\s*100)?\s*$/im)?.[1]
  return value !== undefined && Number(value) <= 100 ? Number(value) : undefined
}

export async function captureStoryChapter(input: CaptureStoryInput): Promise<StoryChapter> {
  const source = artworkRepository, runtime = runtimeResourceIdentity()
  const ensure = () => {
    input.signal.throwIfAborted(); input.assertCurrent()
    if (source !== artworkRepository || runtime !== runtimeResourceIdentity()) throw new Error(tComposablesChatLazy('mediaSourceSwitched'))
  }
  ensure()
  const sprites = input.characterId.startsWith('card-') ? getCardSpriteRecord(input.characterId).sprites : {}
  // Freeze scalar text and references before the first read awaits; a live chat edit cannot change a captured line.
  const staged = input.messages.map((message) => {
    const status = message.role === 'assistant' ? extractStatusUpdate(message.content) : null
    const text = stripChatMarkupForSpeech(message.content).slice(0,32_000)
    const emotion = (status?.mood || (message.role === 'assistant' ? inferEmotion(text, input.characterId) : undefined)) as CardSpriteEmotion | undefined
    return {
      role: message.role, status, text, emotion, affectionScore: message.role === 'assistant' ? reportedAffection(message.content) : undefined,
      images: (message.images ?? []).slice(0,8).map(image => ({ ...image })),
      sprite: emotion && sprites[emotion] ? { ...sprites[emotion] } as ImageRef : undefined,
      audio: [...input.cachedAudio(message.mid)].slice(0, 24),
    }
  })
  const media: StoryMedia[] = []
  const cache = new Map<string, string | undefined>()
  let bytes = 0, omittedMedia = 0
  function put(kind: StoryMediaKind, blob: Blob | undefined) {
    ensure()
    if (!blob?.size || blob.size > STORY_MAX_ASSET_BYTES || bytes + blob.size > STORY_MAX_BYTES
      || !storyMediaType(kind, blob.type)) { omittedMedia++; return undefined }
    const id = `media-${media.length + 1}`
    media.push({ id, kind, blob }); bytes += blob.size
    return id
  }
  async function picture(ref: ImageRef | undefined) {
    if (!ref?.path) return undefined
    ensure()
    const key = ref.imageId ? `id:${ref.imageId}` : ref.path
    if (cache.has(key)) return cache.get(key)
    const imageId = ref.imageId || (/^(?:image-|img_|task-)[\w.-]+$/.test(ref.path) ? ref.path : '')
    let blob: Blob | null | undefined
    try {
      if (imageId) blob = await source.getImage(imageId, AbortSignal.any([input.signal, AbortSignal.timeout(6000)]))
      if (!blob) blob = await fetchStoryImage(ref.path, input.signal)
    } catch { ensure() }
    const id = put('image', blob ?? undefined)
    cache.set(key, id)
    return id
  }

  const backgroundId = await picture(input.background ?? (input.backgroundUrl ? { path: input.backgroundUrl } : undefined))
  const lines: StoryLine[] = []
  let lastLocation: string | undefined, lastOutfit: string | undefined
  for (const [index, frame] of staged.entries()) {
    ensure()
    const imageIds: string[] = []
    for (const image of frame.images) {
      const id = await picture(image)
      if (id) imageIds.push(id)
    }
    const portraitId = frame.role === 'assistant'
      ? await picture(frame.sprite) ?? await picture({ path: input.portrait }) : undefined
    const audioIds = frame.audio.flatMap(blob => { const id = put('audio', blob); return id ? [id] : [] })
    lastLocation = frame.status?.location ?? lastLocation
    lastOutfit = frame.status?.outfit ?? lastOutfit
    lines.push({ id: `line-${index + 1}`, role: frame.role, text: frame.text,
      speaker: frame.role === 'assistant' ? input.characterName : input.userName,
      imageIds, portraitId, audioIds, location: lastLocation, outfit: lastOutfit,
      mood: frame.emotion, affectionDelta: frame.status?.affectionDelta, affectionScore: frame.affectionScore })
  }
  return decodeStoryChapter({
    version:1, id:crypto.randomUUID(), characterId:input.characterId,
    title:input.title.trim().slice(0,120), createdAt:Date.now(),
    backgroundId, lines, media, omittedMedia,
  })
}
