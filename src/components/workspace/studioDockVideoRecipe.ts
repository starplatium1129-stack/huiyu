import { artworkRepository } from '@/storage/artworkRepository'
import { useSceneStore } from '@/stores/sceneStore'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import type { VideoCtxPayload } from '@/stores/videoStore'
import { tagsToVideoProse } from '@/composables/useVideoBridge'
import { readStudioDockScenes } from './studioDockScenes'
import type { StudioDockRecipe } from './studioDockContract'

function first(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === 'string' && !!value.trim())?.trim() || ''
}

/** Resolve the current library record, not a snapshot supplied by drag data. */
export async function resolveStudioDockVideoRecipe(selection: StudioDockRecipe, signal: AbortSignal): Promise<VideoCtxPayload> {
  const sceneStore = useSceneStore()
  if (selection.kind === 'artwork') {
    const artwork = await artworkRepository.readArtwork(selection.artworkId, signal)
    signal.throwIfAborted()
    if (!artwork) throw new Error('这件作品已不在作品册。')
    const prompt = first(artwork.visualDescription, artwork.story, tagsToVideoProse(first(artwork.prompt))).slice(0, 4000)
    const imageId = first(artwork.image_id)
    if (!prompt && !imageId) throw new Error('作品没有可复用的画面描述或原图。')
    return { prompt, imageId, story: first(artwork.story), storyOrigin: readStoryOrigin(artwork.storyOrigin),
      characterId: first(artwork.characterId, artwork.character), outfitId: first(artwork.outfitId) || null,
      sceneId: first(artwork.scene) || null, blueprintId: first(artwork.blueprintId) || null }
  }
  if (selection.kind === 'blueprint') {
    await Promise.all([sceneStore.loadPopularCharacters(), sceneStore.loadBlueprintCharacter(selection.characterId)])
    signal.throwIfAborted()
    const character = sceneStore.popularCharacters.find(item => item.id === selection.characterId)
    const outfit = character?.outfits.find(item => item.id === selection.outfitId)
    const scene = sceneStore.blueprintsForCharacter(selection.characterId).find(item => item.id === selection.blueprintId)
    if (!character || !outfit || !scene) throw new Error('原角色、服装或场景已变更，当前草稿未修改。')
    const prompt = [character.identityProse || character.displayName, outfit.prose || outfit.name,
      first(scene.promptProse, scene.description, scene.title)].filter(Boolean).join('。').slice(0, 4000)
    return { prompt, imageId: '', story: scene.description, characterId: selection.characterId, outfitId: selection.outfitId,
      sceneId: null, blueprintId: selection.blueprintId }
  }
  const scenes = await readStudioDockScenes(sceneStore)
  signal.throwIfAborted()
  const scene = scenes.find(item => item.id === selection.sceneId)
  if (!scene) throw new Error('场景已不在目录，当前草稿未修改。')
  return { prompt: first(scene.visualDescription, scene.promptProse, scene.story, scene.title).slice(0, 4000), imageId: '',
    story: first(scene.story), characterId: first(scene.char), sceneId: scene.id, blueprintId: null }
}
