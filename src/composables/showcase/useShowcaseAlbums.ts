import { showcaseText as t } from '@/i18n/showcase'
import { computed, type Ref } from 'vue'
import { canonicalShowcaseId, catalogShowcaseId, type ShowcaseEntry, type ShowcaseEntryType, type ShowcaseRating } from '@/utils/showcaseManifest'
import type { PopularCharacter } from '@/types/character'
import { franchiseKey, franchiseLabel } from '@/utils/franchiseLabel'
import { tComposablesScene } from '@/i18n/composablesScene'

export interface ShowcaseAlbum {
  id: string
  group: 'overview' | 'theme' | 'franchise'
  type: ShowcaseEntryType
  title: string
  description: string
  count: number
  covers: ShowcaseEntry[]
  entryIds: string[]
}

function overviewAlbums(): Pick<ShowcaseAlbum, 'type' | 'title' | 'description'>[] {
  return [
    { type: 'scene', title: t('storyAlbum'), description: t('storyAlbumHint') },
    { type: 'popular', title: t('characterAlbum'), description: t('characterAlbumHint') },
    { type: 'artist', title: t('artistStyle'), description: t('artistAlbumHint') },
    { type: 'lora', title: t('loraSample'), description: t('loraAlbumHint') },
  ]
}
// i18n-ignore: internal scene category match keys
const SCENE_THEMES = ['校园', '日常', '恋爱', '旅行', '祭典・节日', '亲密', '官方CG灵感', '战斗']
const SCENE_THEME_KEYS: Record<string, Parameters<typeof tComposablesScene>[0]> = {
  // i18n-ignore: internal scene category match keys
  校园: 'themeSchool', 日常: 'themeDaily', 恋爱: 'themeRomance', 旅行: 'themeTravel',
  // i18n-ignore: internal scene category match keys
  '祭典・节日': 'themeFestival', 亲密: 'themeIntimate', 官方CG灵感: 'themeOfficialCg', 战斗: 'themeAction',
}
type AlbumCharacter = Pick<PopularCharacter, 'id' | 'franchise'>

function collection(id: string, group: ShowcaseAlbum['group'], album: Pick<ShowcaseAlbum, 'type' | 'title' | 'description'>, members: readonly ShowcaseEntry[]): ShowcaseAlbum {
  const covers: ShowcaseEntry[] = []
  const entryIds = members.map(entry => {
    if (covers.length < 3 && entry.rating === 'All') covers.push(entry)
    return entry.id
  })
  return { ...album, id, group, count: members.length, entryIds, covers }
}

/** 只从已加载的受控展示目录派生；相册封面不提升任何条目的浏览权限。 */
function buildShowcaseAlbums(entries: readonly ShowcaseEntry[], characters: readonly AlbumCharacter[] = []): ShowcaseAlbum[] {
  const sources = new Map(characters.map(character => [character.id, franchiseKey(character.franchise)]))
  const types = new Map<string, ShowcaseEntry[]>(), categories = new Map<string, ShowcaseEntry[]>(), series = new Map<string, ShowcaseEntry[]>()
  function add(groups: Map<string, ShowcaseEntry[]>, key: string, entry: ShowcaseEntry) {
    const members = groups.get(key)
    if (members) members.push(entry)
    else groups.set(key, [entry])
  }
  for (const entry of entries) {
    add(types, entry.type, entry)
    // i18n-ignore: internal category alias normalization
    if (entry.type === 'scene') add(categories, entry.category.split('/')[0].replace('日常生活', '日常'), entry)
    if (entry.type === 'popular') {
      const work = sources.get(entry.char)
      if (work) add(series, work, entry)
    }
  }
  const overview = overviewAlbums().flatMap(album => {
    const members = types.get(album.type)
    return members ? [collection(album.type, 'overview', album, members)] : []
  })
  const themes = SCENE_THEMES.flatMap(theme => {
    const members = categories.get(theme)
    return members ? [collection(`theme:${theme}`, 'theme', { type: 'scene', title: SCENE_THEME_KEYS[theme] ? tComposablesScene(SCENE_THEME_KEYS[theme]) : theme, description: t('themeGroup') }, members)] : []
  })
  const franchises = [...series].map(([source, members]) => collection(`franchise:${source}`, 'franchise', {
    type: 'popular', title: franchiseLabel(source), description: t('franchiseSize', { count: new Set(members.map(entry => entry.char)).size }),
  }, members)).sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'zh-CN'))
  return [...overview, ...themes, ...franchises]
}

export function useShowcaseAlbums(entries: Readonly<Ref<readonly ShowcaseEntry[]>>, characters: () => readonly AlbumCharacter[] = () => []) {
  return computed(() => buildShowcaseAlbums(entries.value, characters()))
}

const SHOWCASE_TYPE_ORDER: Record<ShowcaseEntryType, number> = { scene: 0, popular: 1, artist: 2, lora: 3 }
const SHOWCASE_RATING_ORDER: Record<ShowcaseRating, number> = { All: 0, R15: 1, R18: 2 }
const showcaseCollator = new Intl.Collator('zh-CN', { numeric: true })

export function orderShowcaseEntries(entries: readonly ShowcaseEntry[], characterLabel: (id: string) => string) {
  const rows = entries.map(entry => ({ entry, character: entry.type === 'popular' ? characterLabel(entry.char) : '' }))
  rows.sort((a, b) => {
    const first = a.entry, second = b.entry
    const byType = SHOWCASE_TYPE_ORDER[first.type] - SHOWCASE_TYPE_ORDER[second.type]
    if (byType) return byType
    if (first.type === 'popular') {
      const byCharacter = showcaseCollator.compare(a.character, b.character) || first.char.localeCompare(second.char)
      const byRating = SHOWCASE_RATING_ORDER[first.rating] - SHOWCASE_RATING_ORDER[second.rating]
      if (byCharacter || byRating) return byCharacter || byRating
    }
    const byTitle = first.type === 'scene' ? 0 : showcaseCollator.compare(first.title, second.title)
    return byTitle || showcaseCollator.compare(first.id, second.id) || first.id.localeCompare(second.id)
  })
  return rows.map(({ entry }) => entry)
}

export function showcaseDestination(entry: ShowcaseEntry, characters: ReadonlyArray<{ id: string }>, blueprints: ReadonlyArray<{ id: string; characterId?: string }>) {
  if (entry.type === 'scene') return { to: '/prompt-builder?scene=' + encodeURIComponent(entry.id) + '&step=4', label: t('openStudio'), hint: t('openStudioHint') }
  if (entry.type === 'popular' && characters.some(character => character.id === entry.char)) {
    const id = canonicalShowcaseId(entry)
    const blueprint = blueprints.find(item => item.characterId === entry.char
      && id === catalogShowcaseId({ kind: 'blueprint', characterId: entry.char, id: item.id }))
    return { to: '/prompt-builder?popular=' + encodeURIComponent(entry.char) + (blueprint ? '&blueprint=' + encodeURIComponent(blueprint.id) : ''), label: blueprint ? t('useScene') : t('openCharacter'), hint: blueprint ? t('useSceneHint') : t('openCharacterHint') }
  }
  if (entry.type === 'artist') return { to: '/prompt-builder', label: t('editStyle'), hint: t('editStyleHint') }
  if (entry.type === 'lora') return { to: '/lora', label: t('modelSettings'), hint: t('modelSettingsHint') }
  return { to: '/popular-scenes', label: t('findScene'), hint: t('findSceneHint') }
}
