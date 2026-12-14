import { computed, type Ref } from 'vue'
import { canonicalShowcaseId, catalogShowcaseId, type ShowcaseEntry, type ShowcaseEntryType, type ShowcaseRating } from '@/utils/showcaseManifest'
import type { PopularCharacter } from '@/types/character'
import { franchiseKey, franchiseLabel } from '@/utils/franchiseLabel'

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

const ALBUMS: Pick<ShowcaseAlbum, 'type' | 'title' | 'description'>[] = [
  { type: 'scene', title: '场景故事', description: '把喜欢的一幕留在画中' },
  { type: 'popular', title: '角色印象', description: '与熟悉的面孔再次相遇' },
  { type: 'artist', title: '画师风格', description: '翻阅不同笔触里的光与色' },
  { type: 'lora', title: 'LoRA 样张', description: '寻找适合这次创作的表现' },
]
const SCENE_THEMES = ['校园', '日常', '恋爱', '旅行', '祭典・节日', '亲密', '官方CG灵感', '战斗']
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
    if (entry.type === 'scene') add(categories, entry.category.split('/')[0].replace('日常生活', '日常'), entry)
    if (entry.type === 'popular') {
      const work = sources.get(entry.char)
      if (work) add(series, work, entry)
    }
  }
  const overview = ALBUMS.flatMap(album => {
    const members = types.get(album.type)
    return members ? [collection(album.type, 'overview', album, members)] : []
  })
  const themes = SCENE_THEMES.flatMap(theme => {
    const members = categories.get(theme)
    return members ? [collection(`theme:${theme}`, 'theme', { type: 'scene', title: theme, description: '场景主题' }, members)] : []
  })
  const franchises = [...series].map(([source, members]) => collection(`franchise:${source}`, 'franchise', {
    type: 'popular', title: franchiseLabel(source), description: `${new Set(members.map(entry => entry.char)).size} 位角色 · 作品系列`,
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
  if (entry.type === 'scene') return { to: '/prompt-builder?scene=' + encodeURIComponent(entry.id) + '&step=4', label: '在工作台打开', hint: '载入场景后可调整，不会自动生成。' }
  if (entry.type === 'popular' && characters.some(character => character.id === entry.char)) {
    const id = canonicalShowcaseId(entry)
    const blueprint = blueprints.find(item => item.characterId === entry.char
      && id === catalogShowcaseId({ kind: 'blueprint', characterId: entry.char, id: item.id }))
    return { to: '/prompt-builder?popular=' + encodeURIComponent(entry.char) + (blueprint ? '&blueprint=' + encodeURIComponent(blueprint.id) : ''), label: blueprint ? '使用这个角色场景' : '打开角色工作台', hint: blueprint ? '载入角色与场景，不会自动生成。' : '这张样图没有对应的当前场景，仅载入角色。' }
  }
  if (entry.type === 'artist') return { to: '/prompt-builder', label: '在工作台调整画风', hint: '进入绘制工作台，在画风设置中选择画师风格。' }
  if (entry.type === 'lora') return { to: '/lora', label: '查看模型设置', hint: '查看模型和推荐设置。' }
  return { to: '/popular-scenes', label: '查找角色场景', hint: '当前角色目录中未找到这张样图的角色。' }
}
