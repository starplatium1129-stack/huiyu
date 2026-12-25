import { computed, shallowReactive } from 'vue'
import { catalogApi } from '../api/catalogApi'
import { parseSceneBlueprints, parseSceneBlueprintsAsync, type SceneBlueprint } from '../utils/popularContent.ts'
import { requireDataCollection } from '../utils/dataRecords.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi'

/** Only requested characters enter reactive state; remote fallback shares in-flight parsing. */
export function useBlueprintCatalog(fetchFallback: () => Promise<unknown>) {
  const byCharacter = shallowReactive(new Map<string, SceneBlueprint[]>())
  const sceneBlueprints = computed(() => Array.from(byCharacter.values()).flat())
  let epoch = 0
  const requests = new Map<string, Promise<void>>()
  const REMOTE_FALLBACK_TTL_MS = 60_000
  let fallback: Promise<Map<string, SceneBlueprint[]>> | null = null
  let fallbackExpiresAt = 0

  function fallbackGroups() {
    if (fallback && Date.now() < fallbackExpiresAt) return fallback
    const request = fetchFallback().then(async raw => {
      const groups = new Map<string, SceneBlueprint[]>()
      for (const blueprint of await parseSceneBlueprintsAsync(requireDataCollection(raw, 'blueprints'))) {
        const id = blueprint.characterId ?? ''
        if (!groups.has(id)) groups.set(id, [])
        groups.get(id)!.push(blueprint)
      }
      if (fallback === request) fallbackExpiresAt = Date.now() + REMOTE_FALLBACK_TTL_MS
      return groups
    }).catch(error => {
      if (fallback === request) { fallback = null; fallbackExpiresAt = 0 }
      throw error
    })
    // Retain the parsed remote catalog briefly (60s or until invalidate) so
    // switching characters does not re-download and re-parse 15 MB every click.
    fallback = request
    fallbackExpiresAt = Date.now() + REMOTE_FALLBACK_TTL_MS
    return request
  }

  function loadBlueprintCharacter(id: string): Promise<void> {
    if (byCharacter.has(id)) return Promise.resolve()
    const existing = requests.get(id)
    if (existing) return existing
    const selectedEpoch = epoch
    const request = (async () => {
      const parsed = isLocalStudioHost()
        ? parseSceneBlueprints((await catalogApi.blueprints(id)).blueprints)
        : (await fallbackGroups()).get(id) ?? []
      if (epoch === selectedEpoch) {
        byCharacter.set(id, parsed.filter(item => item.characterId === id))
      }
    })().finally(() => { if (requests.get(id) === request) requests.delete(id) })
    requests.set(id, request)
    return request
  }

  function invalidate(ids?: ReadonlySet<string>) {
    ++epoch; requests.clear(); fallback = null; fallbackExpiresAt = 0
    if (!ids) byCharacter.clear()
    else for (const id of ids) byCharacter.delete(id)
  }
  return { sceneBlueprints, loadBlueprintCharacter, hasBlueprintCharacter: (id: string) => byCharacter.has(id),
    blueprintsForCharacter: (id: string) => byCharacter.get(id) ?? [], invalidate }
}
