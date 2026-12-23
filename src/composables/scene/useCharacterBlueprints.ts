import { showcaseText as t } from '@/i18n/showcase'
import { computed, ref, shallowReactive, watch } from 'vue'
import { catalogApi } from '@/api/catalogApi'
import { useSceneStore } from '@/stores/sceneStore'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { tComposablesScene } from '@/i18n/composablesScene'

/** Each view owns its selection and retry state; the store shares the character read. */
export function useCharacterBlueprints(characterId: () => string) {
  const store = useSceneStore()
  const failed = ref(false)
  const error = computed(() => failed.value ? t('blueprintReadFailed') : '')
  const attempt = ref(0)
  const ready = computed(() => store.hasBlueprintCharacter(characterId()))
  const items = computed(() => store.blueprintsForCharacter(characterId()))

  watch([characterId, () => store.version, attempt], async ([id], _, onCleanup) => {
    failed.value = false
    if (!id || store.hasBlueprintCharacter(id)) return
    let current = true
    onCleanup(() => { current = false })
    try { await store.loadBlueprintCharacter(id) }
    catch { if (current) failed.value = true }
  }, { immediate: true })
  return { items, ready, error, retry: () => { attempt.value++ } }
}

async function localOutfitNames(id: string, signal: AbortSignal) {
  const names = new Map<string, string>()
  for (let page = 1; ; page++) {
    const result = await catalogApi.query({ kind: 'outfit', character: id, page, pageSize: 100 }, signal)
    if (result.page !== page || result.pageSize < 1) throw new Error(tComposablesScene('outfitPageInvalid'))
    for (const item of result.items) {
      if (item.characterId === id && item.id.startsWith(id + '/')) names.set(item.id.slice(id.length + 1), item.title)
    }
    if (!result.items.length || page * result.pageSize >= result.total) return names
  }
}

/** The cards need outfit labels. The local catalog can return just their summaries. */
export function useBlueprintOutfitNames(characterId: () => string) {
  const store = useSceneStore()
  const selected = computed(characterId)
  const saved = shallowReactive(new Map<string, Map<string, string>>())
  let savedVersion = store.version
  function publishedNames(id: string) {
    const character = store.loadedPopularCharacter(id)
    if (character) return new Map(character.outfits.map(outfit => [outfit.id, outfit.name]))
  }
  watch([selected, () => store.version], async ([id, version], _, onCleanup) => {
    if (version !== savedVersion) { saved.clear(); savedVersion = version }
    if (!id || saved.has(id)) return
    let names = publishedNames(id)
    if (names) { saved.set(id, names); return }
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    if (isLocalStudioHost()) {
      try { names = await localOutfitNames(id, controller.signal) }
      catch { if (controller.signal.aborted) return }
    }
    try {
      // Published/static hosts and older gateways retain their existing source.
      if (!names) {
        await store.loadPopularCharacters('low')
        names = publishedNames(id)
      }
      if (names && !controller.signal.aborted) saved.set(id, names)
    } catch { /* Labels are optional when the published catalog is unavailable. */ }
  }, { immediate: true })
  return (outfitId?: string) => outfitId ? saved.get(selected.value)?.get(outfitId) ?? '' : ''
}
