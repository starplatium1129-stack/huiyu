import { useSceneStore } from '@/stores/sceneStore'

/** Prefer the small curated index. Newly initialized catalogs can have valid
 * scenes even before a curator assigns core picks. */
export async function readStudioDockScenes(store: ReturnType<typeof useSceneStore>) {
  const allowed = (await store.loadBrowserScenes('core')).scenes.filter(scene => scene.mature !== true
    && !['R18', 'R-18', 'NSFW'].includes(String(scene.rating).toUpperCase()))
  if (allowed.length) return allowed
  return (await store.loadBrowserScenes('nene')).scenes.filter(scene => scene.mature !== true
    && !['R18', 'R-18', 'NSFW'].includes(String(scene.rating).toUpperCase()))
}
