import { projectAssetsUiText } from '@/i18n/projectAssetsUi'
import { runtimeFetch, resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { characterArtEntry } from '@/platform/characterArtState'
import { artworkRepository } from '@/storage/artworkRepository'
import { useSceneStore } from '@/stores/sceneStore'
import { parseCharacterProfiles, isPopularPortraitPending } from '@/utils/characterProfiles'
import { popularPortraitFullSrc } from '@/utils/popularPortraitSource'
import { safeImageUrl } from '@/composables/gallery/galleryHelpers'
import type {
  StudioAsset,
  StudioAssetImport,
  StudioAssetKind,
  StudioAssetVersion,
  StudioProjectSnapshot,
} from '@/storage/studioProjectRepository'

export const assetKindIds = [
  'character', 'outfit', 'scene', 'expression', 'pose', 'keyframe', 'audio', 'clip',
] as const satisfies readonly StudioAssetKind[]
export const assetLabels: Record<StudioAssetKind, string> = {
  get character() { return projectAssetsUiText('character') },
  get outfit() { return projectAssetsUiText('outfit') },
  get scene() { return projectAssetsUiText('scene') },
  get expression() { return projectAssetsUiText('expression') },
  get pose() { return projectAssetsUiText('pose') },
  get keyframe() { return projectAssetsUiText('keyframe') },
  get audio() { return projectAssetsUiText('audio') },
  get clip() { return projectAssetsUiText('clip') },
}
export const assetKinds = assetKindIds.map(value => ({ value, get label() { return assetLabels[value] } }))
export const imageAccept = 'image/png,image/jpeg,image/webp'
export const frameDragType = 'application/x-huiyu-asset-version'
export function imageVersion(version?: StudioAssetVersion): boolean {
  return !!version && version.mime.startsWith('image/')
}
export function referenceIssue(version?: StudioAssetVersion): string {
  if (!version || !imageVersion(version)) return projectAssetsUiText('imageRequired')
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(version.mime))
    return projectAssetsUiText('format')
  if (version.bytes > 16 * 1024 * 1024) return projectAssetsUiText('limit')
  return ''
}
// Repository reads publish a new snapshot. Every panel can reuse its lookups
// until the next refresh, including the version labels in long option lists.
const indexes = new WeakMap<StudioProjectSnapshot, {
  assets: ReadonlyMap<string, StudioAsset>
  versions: ReadonlyMap<string, StudioAssetVersion>
}>()
export function projectAssetIndex(data: StudioProjectSnapshot) {
  let index = indexes.get(data)
  if (!index) {
    index = {
      assets: new Map(data.assets.map(asset => [asset.id, asset])),
      versions: new Map(data.versions.map(version => [version.id, version])),
    }
    indexes.set(data, index)
  }
  return index
}
export function versionLabel(data: StudioProjectSnapshot, id: string): string {
  const { assets, versions } = projectAssetIndex(data)
  const version = versions.get(id)
  const asset = version && assets.get(version.assetId)
  return version && asset ? `${asset.title} · v${version.number}` : projectAssetsUiText('versionFailed')
}
async function localImage(path: string, signal: AbortSignal): Promise<Blob> {
  const resolved = resolveRuntimeUrl(path)
  if (!resolved) throw new Error(projectAssetsUiText('urlFailed'))
  const response = await runtimeFetch(resolved, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
  if (!response.ok) throw new Error(projectAssetsUiText('imageFailed', { status: response.status }))
  return response.blob()
}
export async function catalogPortrait(id: string, signal: AbortSignal): Promise<StudioAssetImport> {
  const store = useSceneStore()
  await store.loadCharacterShell()
  signal.throwIfAborted()
  const profile = parseCharacterProfiles(store.characters).find((item) => item.id === id)
  if (!profile || (profile.type === 'popular' && isPopularPortraitPending(profile.id)))
    throw new Error(projectAssetsUiText('portraitPending'))
  const path =
    profile.type === 'popular'
      ? popularPortraitFullSrc(id)
      : characterArtEntry(id)?.portraitUrl || profile.portrait?.image
  if (!path || path.includes('portrait-pending.svg')) throw new Error(projectAssetsUiText('portraitMissing'))
  return {
    title: profile.name,
    kind: 'character',
    blob: await localImage(path, signal),
    source: { kind: 'catalog', catalogKind: 'character', catalogId: id },
  }
}
export async function galleryOriginal(
  id: string | number,
  kind: StudioAssetKind,
  signal: AbortSignal
): Promise<StudioAssetImport> {
  const repository = artworkRepository
  const work = await repository.readArtwork(id, signal)
  if (!work) throw new Error(projectAssetsUiText('workMissing'))
  const base = {
    title: work.sceneTitle || work.subject || work.scene || '作品原图', // i18n-ignore: persisted StudioAssetImport fallback title
    kind,
    source: { kind: 'artwork' as const, artworkId: work.id },
  }
  if (work.image_id) return { ...base, mediaAlias: work.image_id }
  const fallback = safeImageUrl(work.image_url) || (work.image_data?.startsWith('data:image/') ? work.image_data : '')
  if (!fallback) throw new Error(projectAssetsUiText('legacyMissing'))
  return { ...base, blob: await localImage(fallback, signal) }
}
