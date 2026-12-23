import { watch, type Ref } from 'vue'
import type { ArtworkRecord } from '@/types/artwork'
import type { ArtworkDerivativeLease, ArtworkRepository } from '@/application/artwork/artworkRepository'
import type { TrashEntry } from '@/storage/artworkRepository'
import type { LoraMeta } from '@/stores/sceneStore'
import type { CharacterDirectoryEntry } from '@/types/character'
import { artworkSearchText, artworkTags } from '@/application/artwork/searchIndex'
import { tagKey } from '@/utils/animaPromptOrder'
import { splitBreaks, tokenize } from '@/utils/promptPrimitives'
import { STUDIO_PROMPT_SUBJECTS } from '@/config/promptConstants'
import { uiLocale } from '@/i18n/runtime'
import { tComposablesGallery } from '@/i18n/composablesGallery'

type ArtworkMediaIdentity = Pick<ArtworkRecord, 'id' | 'image_id' | 'image_url' | 'image_data'>

/** Compare source fields directly; embedded image data is never hashed or copied. */
export function sameArtworkMedia(left: ArtworkMediaIdentity | undefined, right: ArtworkMediaIdentity | undefined): boolean {
  return Boolean(left && right && left.id === right.id && left.image_id === right.image_id
    && left.image_url === right.image_url && left.image_data === right.image_data)
}

/** Snapshot media ownership separately from mutable metadata and revoke only changed sources. */
export function watchArtworkMedia(history: Ref<ArtworkRecord[]>, invalidate: (id: string | number) => void) {
  let sources = new Map<string | number, ArtworkMediaIdentity>()
  watch(history, records => {
    const previous = sources
    const next = new Map<string | number, ArtworkMediaIdentity>()
    for (let index = 0; index < records.length; index++) {
      const record = records[index]
      const prior = previous.get(record.id)
      next.set(record.id, prior && sameArtworkMedia(prior, record)
        ? prior
        : { id: record.id, image_id: record.image_id, image_url: record.image_url, image_data: record.image_data })
    }
    sources = next
    for (const [id, record] of previous) if (!sameArtworkMedia(record, next.get(id))) invalidate(id)
  }, { immediate: true, flush: 'sync' })
  return (record: ArtworkRecord) => sameArtworkMedia(record, sources.get(record.id))
}

export { artworkTags }

/** The web repository stores Data URLs. Both owners use the same release path. */
export async function readGalleryDerivative(repository: ArtworkRepository, id: string,
  width?: number, signal?: AbortSignal): Promise<ArtworkDerivativeLease | null> {
  if (repository.getImageDerivative) return repository.getImageDerivative(id, width, signal)
  const url = width === undefined ? await repository.getThumbnail(id) : await repository.getPreview?.(id, width, signal)
  signal?.throwIfAborted()
  return url?.startsWith('data:image/') ? { url, bytes: url.length * 2, release() {} } : null
}

/** Older desktop runtimes still serve their bounded binary derivative. */
export async function readGalleryThumbnail(repository: ArtworkRepository, id: string, tier: 256 | 560,
  signal?: AbortSignal): Promise<ArtworkDerivativeLease | null> {
  if (repository.getImageThumbnail) {
    const staged = await repository.getImageThumbnail(id, tier, signal).catch(error => {
      signal?.throwIfAborted()
      if (!repository.getImageDerivative) throw error
      return null
    })
    if (staged) return staged
    if (repository.getImageDerivative) return repository.getImageDerivative(id, undefined, signal)
    return null
  }
  return readGalleryDerivative(repository, id, undefined, signal)
}

/** Legacy numeric IDs and their serialized references identify the same artwork. */
export const artworkIdKey = (id: string | number): string => String(id).trim()

/** Viewer actions bind to a stable artwork identity, never to a mutable list position. */
export function artworkIndexById(items: readonly ArtworkRecord[], id: string | number | null): number {
  if (id === null) return -1
  const key = artworkIdKey(id)
  return items.findIndex(item => artworkIdKey(item.id) === key)
}

/** Prepare one immutable directory snapshot, not every card on each appended page. */
export function createCharacterNameResolver(characters: readonly CharacterDirectoryEntry[]) {
  const studioNames: Record<string, string> = {
    get nene() { return tComposablesGallery('ghNene') },
    get natsume() { return tComposablesGallery('ghNatsume') },
    get triad() { return tComposablesGallery('ghDuo') },
    get both() { return tComposablesGallery('ghDuo') },
  }
  type Name = { order: number; label: string }
  const ids = new Map<string, Name>(), aliases = new Map<string, Name>(), promptNames = new Map<string, Name[]>()
  characters.forEach((character, order) => {
    const name = { order, label: character.displayName }
    if (!ids.has(character.id)) ids.set(character.id, name)
    for (const value of [character.displayName, character.originalName, ...character.aliases]) {
      const key = tagKey(value)
      if (!aliases.has(key)) aliases.set(key, name)
    }
    for (const value of [character.displayName, character.originalName, ...(character.characterTokens || [])]) {
      if (!value.trim()) continue
      const key = tagKey(value), names = promptNames.get(key)
      if (names) names.push(name)
      else promptNames.set(key, [name])
    }
  })
  return (value: string | undefined, item?: ArtworkRecord): string => {
    const identities = [item?.characterId, item?.storyOrigin?.characterId, value, item?.character]
      .map(id => id?.trim()).filter((id): id is string => !!id && id.toLowerCase() !== 'none')
    for (const id of identities) {
      if (studioNames[id]) return studioNames[id]
      const exact = ids.get(id), alias = aliases.get(tagKey(id))
      // The original directory scan chooses the first match, even when an earlier
      // alias collides with a later exact ID. Preserve that precedence.
      const name = exact && (!alias || exact.order < alias.order) ? exact : alias
      if (name) return name.label
    }
    if (item) {
      // Match whole name tokens only. Appearance, clothing and franchise tags do not identify a person.
      const tokens = new Set([
        ...artworkTags(item),
        ...splitBreaks((item.prompt || '').split('\n')[0]).flatMap(tokenize),
      ].map(tagKey))
      const names: string[] = []
      for (const id of ['nene', 'natsume']) {
        if ([studioNames[id], ...STUDIO_PROMPT_SUBJECTS[id].characterTokens].some(name => tokens.has(tagKey(name)))) names.push(studioNames[id])
      }
      const matches = new Set<Name>()
      for (const token of tokens) for (const name of promptNames.get(token) || []) matches.add(name)
      for (const name of [...matches].sort((a, b) => a.order - b.order)) names.push(name.label)
      if (names.length) return [...new Set(names)].join('、')
    }
    return identities[0] || tComposablesGallery('ghFreeCreation')
  }
}

export function characterName(value: string | undefined, item: ArtworkRecord | undefined, characters: CharacterDirectoryEntry[]): string {
  return createCharacterNameResolver(characters)(value, item)
}

/**
 * 一条作品的检索文本。
 * 拼接场景名、角色、故事、所属项目、Prompt 和已保存的标签，用于展墙全文检索。
 */
export function searchHaystack(item: ArtworkRecord): string {
  return artworkSearchText(item)
}

/** 回收站卡片摘要：取原 history 条目的 prompt 短述 */
export function trashPrompt(entry: TrashEntry): string {
  const first = entry.historyEntries?.[0]
  if (first && typeof first === 'object') {
    const record = first as Record<string, unknown>
    const prompt = typeof record.prompt === 'string' ? record.prompt : ''
    if (prompt) return prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt
    const scene = typeof record.scene === 'string' ? record.scene : ''
    if (scene) return scene.length > 60 ? `${scene.slice(0, 60)}…` : scene
  }
  return tComposablesGallery('ghDeletedArtwork')
}

export function formatTrashTime(ts: number): string {
  const d = new Date(Number(ts))
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function loraName(id: string | null | undefined, loras: LoraMeta[]): string {
  if (!id) return '—'
  const item = loras.find(l => l.id === id || (l.name && (l.name === id || String(id).startsWith(l.name))))
  return (item?.name || id) as string
}

/** 高清修复参数回显：旧条目无字段显示「—」，新条目精确显示倍率/放大器/步数。 */
function hiresLabel(i: ArtworkRecord): string {
  if (i.hiresFix == null) return '—'
  if (!i.hiresFix) return tComposablesGallery('ghHiresOff')
  const scale = i.hiresScale ? ` ×${i.hiresScale}` : ''
  const upscaler = i.hiresUpscaler ? ` · ${String(i.hiresUpscaler).split(/[\\/]/).pop()}` : ''
  const steps = i.hiresSteps ? tComposablesGallery('ghHiresSteps', { steps: String(i.hiresSteps) }) : ''
  return `${tComposablesGallery('ghHiresOn')}${scale}${upscaler}${steps}`
}

function modelName(value: string | undefined): string {
  if (!value) return tComposablesGallery('ghWebuiModel')
  const name = String(value).split(/[\\/]/).pop()!.replace(/\s*\[[a-f0-9]+\]\s*$/i, '')
  return name.length > 42 ? name.slice(0, 39) + '…' : name
}

export function sceneTitle(
  id: string | null | undefined,
  item: ArtworkRecord | undefined,
  titles: ReadonlyMap<string, string>,
  popularCharacters: CharacterDirectoryEntry[]
): string {
  if (item?.sceneTitle) return item.sceneTitle
  const title = id && titles.get(id)
  if (title) return title
  if (item?.subject === 'popular' || item?.characterId) {
    const popChar = popularCharacters.find(c => c.id === (item.characterId || item.character))
    if (popChar) return tComposablesGallery('ghPopularCreation', { name: popChar.displayName })
  }
  if (item?.story) return item.story.slice(0, 20)
  return id || tComposablesGallery('ghUntitled')
}

export function formatDate(ts: number) {
        const d = new Date(ts);
        return Number.isFinite(d.getTime())
            ? new Intl.DateTimeFormat(uiLocale.value, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d)
            : tComposablesGallery('ghTimeUnrecorded');
    }

export function dayGroup(ts: number) {
        const date = new Date(ts);
        if (!Number.isFinite(date.getTime()) || ts <= 0) return tComposablesGallery('ghDateUnrecorded');
        const month = new Intl.DateTimeFormat(uiLocale.value, { month: 'long' }).format(date);
        return `${date.getFullYear()} · ${month}`;
    }

export function safeImageUrl(v: string | undefined) {
        if (typeof v !== 'string' || !v.trim())
            return '';
        try {
            const url = new URL(v.trim(), location.href);
            return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
        }
        catch {
            return '';
        }
    }

export function artworkFacts(item: ArtworkRecord | null | undefined, loras: LoraMeta[]): { label: string; value: string }[] {
  if (!item) return [];
  if (item.engine === 'manga-screen') return [
    { label: tComposablesGallery('ghProcessor'), value: item.artifactKind === 'lineart'
      ? item.provider === 'local' ? tComposablesGallery('ghMangaImportLine') : tComposablesGallery('ghMangaTaskLine')
      : tComposablesGallery('ghMangaNative') },
    { label: tComposablesGallery('ghSize'), value: item.size || '' },
  ];
  return [
    { label: tComposablesGallery('ghSize'), value: item.size || '' },
    { label: 'LoRA', value: loraName(item.lora, loras) },
    { label: tComposablesGallery('ghModel'), value: modelName(item.checkpoint) },
    { label: 'Seed', value: item.seed == null ? '' : String(item.seed) },
    { label: 'Sampler', value: item.sampler || '' },
    { label: tComposablesGallery('ghHires'), value: hiresLabel(item) },
    { label: 'CFG', value: item.cfg == null ? '' : String(item.cfg) },
    { label: tComposablesGallery('ghSteps'), value: item.steps == null ? '' : String(item.steps) },
  ];
}
