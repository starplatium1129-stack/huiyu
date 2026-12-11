export const STUDIO_DOCK_BREAKPOINT = 1440
export const STUDIO_DOCK_MIN = 272
export const STUDIO_DOCK_MAX = 432
export const STUDIO_DOCK_DEFAULT = 328
const MIN_WORK_AREA = 920

export const studioDockTabs = ['inspiration', 'recent', 'companion'] as const
export type StudioDockTab = typeof studioDockTabs[number]
export type StudioDockPreference = { open: boolean; width: number; tab: StudioDockTab }
export type StudioDockRecipe =
  | { kind: 'scene'; sceneId: string }
  | { kind: 'blueprint'; characterId: string; outfitId: string; blueprintId: string }
  | { kind: 'artwork'; artworkId: string }

export function dockWidthLimits(hostWidth: number) {
  return { min: STUDIO_DOCK_MIN, max: Math.max(STUDIO_DOCK_MIN, Math.min(STUDIO_DOCK_MAX, Math.floor(hostWidth) - MIN_WORK_AREA)) }
}
export function clampDockWidth(width: number, hostWidth = Infinity): number {
  const { min, max } = dockWidthLimits(hostWidth)
  return Math.min(max, Math.max(min, Number.isFinite(width) ? Math.round(width) : STUDIO_DOCK_DEFAULT))
}
export function readStudioDockPreference(raw: string | null): StudioDockPreference {
  let value: Partial<StudioDockPreference> | null = null
  try { value = JSON.parse(raw || 'null') } catch { /* older or invalid values use defaults */ }
  return {
    open: value?.open === true,
    width: clampDockWidth(value?.width ?? STUDIO_DOCK_DEFAULT),
    tab: studioDockTabs.find(tab => tab === value?.tab) ?? 'inspiration',
  }
}
export const writeStudioDockPreference = (value: StudioDockPreference) => JSON.stringify(readStudioDockPreference(JSON.stringify(value)))

export function studioDockRoute(path: string): boolean {
  return path === '/prompt-builder' || path === '/video-studio'
}
export function studioDockVisible(width: number, path: string, preference: StudioDockPreference) {
  return width >= STUDIO_DOCK_BREAKPOINT && studioDockRoute(path) && preference.open
}

const stableId = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 240 && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value)

export function readStudioDockRecipe(value: unknown): StudioDockRecipe | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const recipe = value as Record<string, unknown>
  if (recipe.kind === 'scene' && stableId(recipe.sceneId)) return { kind: 'scene', sceneId: recipe.sceneId }
  if (recipe.kind === 'blueprint' && stableId(recipe.characterId) && stableId(recipe.outfitId) && stableId(recipe.blueprintId)) {
    return { kind: 'blueprint', characterId: recipe.characterId, outfitId: recipe.outfitId, blueprintId: recipe.blueprintId }
  }
  if (recipe.kind === 'artwork' && stableId(recipe.artworkId)) return { kind: 'artwork', artworkId: recipe.artworkId }
  return null
}

export function dockArtworkIdentity(value: { subject?: string; character?: string; characterId?: string; outfitId?: string; blueprintId?: string | null }) {
  if (value.subject !== 'studio' && stableId(value.characterId) && stableId(value.outfitId)) {
    return { kind: 'popular' as const, characterId: value.characterId, outfitId: value.outfitId,
      blueprintId: stableId(value.blueprintId) ? value.blueprintId : null }
  }
  const character = (['nene', 'natsume', 'triad', 'none'] as const).find(character => character === value.character)
  return { kind: 'studio' as const, character }
}

export const STUDIO_DOCK_DRAG_TYPE = 'application/x-huiyu-studio-recipe'
/** Browser drag data is just an in-document lease, never an imported recipe. */
export function createStudioDockTransfer() {
  let drag: { token: string; target: string; recipe: StudioDockRecipe } | null = null
  return {
    begin(token: string, target: string, value: StudioDockRecipe) {
      const recipe = readStudioDockRecipe(value)
      drag = recipe && studioDockRoute(target) ? { token, target, recipe } : null
      return drag !== null
    },
    active: () => drag !== null,
    finish(token: string, target: string) {
      const pending = drag
      drag = null
      return pending?.token === token && pending.target === target ? pending.recipe : null
    },
    clear() { drag = null },
  }
}
