import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import type { Scene } from '@/stores/sceneStore'
import neneHeader from '@/assets/illustrations/nene-moonlit-study-header-1024.webp'
import natsumeHeader from '@/assets/illustrations/natsume-rainy-cafe-header-1024.webp'
import summerHeader from '@/assets/illustrations/nene-natsume-summer-outing-header-1024.webp'
import { computed, nextTick, ref, watch } from 'vue'
import { useBrowseSearch } from '@/composables/useBrowseSearch'
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router'

export interface ExplorerScene extends Scene {
  title?: string
  category?: string
  story?: string
  char?: string
  emotion?: string
  season?: string
  timeOfDay?: string
  rating?: string
  mature?: boolean
  camera?: string
  lighting?: string
  location?: string
  weather?: string
  tags?: string[]
}

export const THEME_DEFS: Array<{
  id: string
  label: string
  iconName: ArchiveIconName
  categories: string[]
}> = [
  { id: 'all', label: '全部', iconName: 'spark', categories: [] },
  { id: 'romance', label: '恋爱', iconName: 'love', categories: ['恋爱'] },
  { id: 'daily', label: '日常', iconName: 'coffee', categories: ['日常'] },
  { id: 'intimate', label: '亲密', iconName: 'moonlight', categories: ['亲密', 'R15'] },
  { id: 'school', label: '校园', iconName: 'cap', categories: ['校园'] },
  { id: 'travel', label: '旅行', iconName: 'plane', categories: ['旅行'] },
  { id: 'festival', label: '节日', iconName: 'flower', categories: ['祭典・节日'] },
  { id: 'story', label: '剧情', iconName: 'clap', categories: ['战斗', 'Active Sync'] },
  { id: 'fanwork', label: '同人', iconName: 'spark', categories: ['同人'] },
]

export const DEFAULT_RAILS = [
  { character: 'nene', icon: 'moonlight', title: '宁宁的月光秘密', subtitle: '图书馆 · 樱色 · 魔女', query: 'nene library',
    artwork: { src: neneHeader, alt: '宁宁在月光书房里写手帖，猫咪蜷在桌边' } },
  { character: 'natsume', icon: 'coffee', title: '夏目的夜灯关心', subtitle: '咖啡馆 · 雨夜 · 琥珀', query: 'natsume cafe',
    artwork: { src: natsumeHeader, alt: '夏目捧着热饮坐在雨夜咖啡馆里' } },
  { character: 'shared', icon: 'goldenhour', title: '夏日远行', subtitle: '海风 · 黄昏 · 纪念', query: 'beach sunset',
    artwork: { src: summerHeader, alt: '宁宁与夏目坐在夏日海边，分享手绘风景与饮料' } },
]

/** moodRails 数据兼容 emoji 旧值与本地 ArchiveIconName。 */
export function railIconName(icon: string | undefined): ArchiveIconName {
  switch (icon) {
    case '🌙': return 'moonlight'
    case '☕': return 'coffee'
    case '🌅':
    case '🌄': return 'goldenhour'
    case '🌸': return 'cherry'
    case '🍂': return 'autumnleaf'
    case '💕':
    case '❤': return 'love'
    case '📖': return 'book'
    case '🎬': return 'clap'
    case '✿': return 'flower'
    default:
      return (icon && ['moonlight', 'coffee', 'goldenhour', 'cherry', 'autumnleaf', 'love', 'book', 'clap', 'flower', 'spark', 'sun', 'star', 'leaf', 'wand'].includes(icon))
        ? icon as ArchiveIconName
        : 'spark'
  }
}

export function primaryCategory(scene: ExplorerScene): string {
  const category = scene.category || '其他'
  return category === 'Active_Sync_Scenes' ? 'Active Sync' : category.split('/')[0]
}

export function themeDefinition(id: string) {
  return THEME_DEFS.find(definition => definition.id === id) || THEME_DEFS[0]
}

export function matchesTheme(scene: ExplorerScene, id: string): boolean {
  return id === 'all' || themeDefinition(id).categories.includes(primaryCategory(scene))
}

export function matchesSeries(scene: ExplorerScene, value: string): boolean {
  const category = scene.category || ''
  if (value === 'after') return /After_Story/i.test(category)
  if (value === 'fanwork') return /同人/.test(category)
  if (value === 'active') return category === 'Active_Sync_Scenes'
  return true
}

export function matchesTime(scene: ExplorerScene, value: string): boolean {
  if (value === 'all') return true
  if (value === 'night') return ['night', 'late_night', 'evening'].includes(scene.timeOfDay || '')
  return scene.timeOfDay === value
}

export function sceneCharacterName(scene: ExplorerScene) {
  const character = scene.char || ''
  return character === 'nene' || character === 'ayachi_nene' ? '宁宁' : character === 'natsume' || character === 'shiki_natsume' ? '夏目' : character === 'triad' ? '双人' : character
}

export function sceneSeasonLabel(value?: string) {
  return ({ 春: '春', 夏: '夏', 秋: '秋', 冬: '冬' } as Record<string, string>)[value || ''] || value || ''
}

export function sceneTimeLabel(value?: string) {
  return ({ morning: '清晨', afternoon: '午后', sunset: '黄昏', night: '夜晚', late_night: '深夜', dawn: '黎明', evening: '夜晚', all_day: '全天' } as Record<string, string>)[value || ''] || value || ''
}

export function sceneVisualLabels(scene: ExplorerScene) {
  const shotLabels: Record<string, string> = { 半身中景: '半身', 全身远景: '远景', 全身中景: '全身', 特写: '特写', 特写镜头: '特写', 面部特写: '特写', 远景: '远景', 中景: '半身', 全身: '全身', 半身: '半身' }
  const lightLabels: Record<string, string> = { 窗光: '窗光', 黄金时刻: '黄昏光', 逆光: '逆光', 月光: '月光', 夜灯: '夜灯', 霓虹: '霓虹', 烛光: '烛光', 阴天: '阴天光', 夕阳光: '黄昏光', 晨光: '晨光' }
  const camera = String(scene.camera || '')
  const shot = shotLabels[scene.camera || ''] || (/第一人称|主观/i.test(camera) ? '第一人称' : /俯视|俯瞰/.test(camera) ? '俯视' : /仰视|微仰/.test(camera) ? '仰视' : /侧面|侧方/.test(camera) ? '侧面' : /近景|特写/.test(camera) ? '特写' : /全身|远景/.test(camera) ? '远景' : '半身')
  const lightingKey = String(scene.lighting || '')
  const lighting = lightLabels[scene.lighting || ''] || (/夕阳|黄昏|黄金|落日/.test(lightingKey) ? '黄昏光' : /逆光|背光/.test(lightingKey) ? '逆光' : /月光|星光/.test(lightingKey) ? '月光' : /窗光|晨光|朝阳/.test(lightingKey) ? '窗光' : /阴天|雨天|漫射/.test(lightingKey) ? '柔光' : /灯|烛|暖光|霓虹/.test(lightingKey) ? '夜灯' : '自然光')
  const tags = (scene.tags || []).join(',').toLowerCase()
  const emotion = (scene.emotion || '').toLowerCase()
  let color = '自然'
  if (/sunset|dusk|golden|黄昏|夕阳|浪漫/.test(tags) || /love|shy|恋爱|害羞/.test(emotion)) color = '暖橙'
  else if (/night|月|夜|星空|moon/.test(tags)) color = '冷蓝'
  else if (/spring|cherry|花|樱花|春/.test(tags)) color = '粉嫩'
  else if (/autumn|red_leaves|秋/.test(tags)) color = '琥珀'
  else if (/rain|雨|cloudy/.test(tags)) color = '灰蓝'
  else if (/winter|snow|雪|冬/.test(tags)) color = '冷白'
  return { shot, lighting, color }
}

// The controls, URL validation and removable chips share one option vocabulary.
export const SCENE_FILTER_OPTIONS = {
  character: [{ value: 'all', label: '全部角色' }, { value: 'nene', label: '宁宁' }, { value: 'natsume', label: '夏目' }, { value: 'triad', label: '双人' }],
  season: [{ value: 'all', label: '全部季节' }, { value: '春', label: '春' }, { value: '夏', label: '夏' }, { value: '秋', label: '秋' }, { value: '冬', label: '冬' }],
  time: [{ value: 'all', label: '全部时段' }, { value: 'morning', label: '清晨' }, { value: 'afternoon', label: '午后' }, { value: 'sunset', label: '黄昏' }, { value: 'night', label: '夜晚与深夜' }, { value: 'dawn', label: '黎明' }],
  series: [{ value: 'all', label: '全部系列' }, { value: 'after', label: 'After Story' }, { value: 'fanwork', label: '同人' }, { value: 'active', label: 'Active Sync' }],
  rating: [{ value: 'all', label: '全部分级' }, { value: 'All', label: '全年龄' }, { value: 'R15', label: 'R15' }, { value: 'R18', label: 'R18' }],
  tier: [{ value: 'personal', label: '我的常用' }, { value: 'core', label: '人设核心' }, { value: 'featured', label: '招牌与精选' }, { value: 'signature', label: '只看招牌' }, { value: 'curated', label: '只看精选' }, { value: 'all', label: '完整库' }],
  sort: [{ value: 'smart', label: '智能推荐' }, { value: 'used', label: '最近常用' }, { value: 'curated', label: '主理人精选' }, { value: 'favorite', label: '我的收藏' }, { value: 'newest', label: '最新加入' }, { value: 'title', label: '名称A-Z' }],
}

/** Owns browsing intent and its URL; catalog reads and personal storage stay in the workspace. */
export function useSceneExplorerFilters(defaultTier: string) {
  const route = useRoute()
  const router = useRouter()
  function routeOption(key: keyof typeof SCENE_FILTER_OPTIONS, fallback = 'all') {
    const value = route.query[key]
    return typeof value === 'string' && SCENE_FILTER_OPTIONS[key].some(option => option.value === value) ? value : fallback
  }
  const routeQuery = () => typeof route.query.q === 'string' ? route.query.q : ''
  const routeFilters = () => ({
    q: routeQuery().trim(), character: routeOption('character'),
    theme: typeof route.query.theme === 'string' && THEME_DEFS.some(theme => theme.id === route.query.theme) ? route.query.theme : 'all',
    season: routeOption('season'), time: routeOption('time'), series: routeOption('series'), rating: routeOption('rating'),
    tier: routeOption('tier', defaultTier), sort: routeOption('sort', 'smart'), hidden: route.query.hidden === '1',
  })
  const opening = routeFilters()
  const { query: searchQuery, settledQuery: debouncedQuery, restoreQuery } = useBrowseSearch(routeQuery())
  const activeTheme = ref(opening.theme)
  const activeThemeLabel = computed(() => themeDefinition(activeTheme.value).label)
  const fChar = ref(opening.character)
  const fSeason = ref(opening.season)
  const fTime = ref(opening.time)
  const fSeries = ref(opening.series)
  const fRating = ref(opening.rating)
  const fTier = ref(opening.tier)
  const sortBy = ref(opening.sort)
  const showHidden = ref(opening.hidden)
  const filtersOpen = ref(false)
  const currentFilters = () => ({ q: searchQuery.value.trim(), character: fChar.value, theme: activeTheme.value,
    season: fSeason.value, time: fTime.value, series: fSeries.value, rating: fRating.value,
    tier: fTier.value, sort: sortBy.value, hidden: showHidden.value })
  let pendingRouteWrite: ReturnType<typeof currentFilters> | null = null
  // Returning from creation and browser navigation restore the same browsing scope.
  watch(routeFilters, filters => {
    if (route.path !== '/scene-explorer') return
    if (pendingRouteWrite && JSON.stringify(pendingRouteWrite) === JSON.stringify(filters)) {
      if (searchQuery.value.trim() === filters.q) restoreQuery(searchQuery.value)
      return
    }
    pendingRouteWrite = null
    restoreQuery(filters.q); fChar.value = filters.character
    activeTheme.value = filters.theme; fSeason.value = filters.season; fTime.value = filters.time
    fSeries.value = filters.series; fRating.value = filters.rating; fTier.value = filters.tier
    sortBy.value = filters.sort; showHidden.value = filters.hidden
  }, { flush: 'sync' })
  watch([debouncedQuery, fChar, activeTheme, fSeason, fTime, fSeries, fRating, fTier, sortBy, showHidden], () => {
    if (route.path !== '/scene-explorer') return
    const next = currentFilters()
    if (JSON.stringify(next) === JSON.stringify(routeFilters())) return
    const query: LocationQueryRaw = { ...route.query }
    for (const key of ['q', 'character', 'theme', 'season', 'time', 'series', 'rating', 'sort'] as const) {
      const value = next[key]
      if (value && value !== 'all' && !(key === 'sort' && value === 'smart')) query[key] = value
      else delete query[key]
    }
    // Creation may change the next visit's default: always persist the chosen tier.
    query.tier = next.tier
    if (next.hidden) query.hidden = '1'; else delete query.hidden
    pendingRouteWrite = next
    void router.replace({ query, hash: route.hash }).catch(() => {}).finally(() => {
      if (pendingRouteWrite === next) pendingRouteWrite = null
    })
  })
  const facets = [
    { key: 'character', value: fChar, label: (value: string) => SCENE_FILTER_OPTIONS.character.find(option => option.value === value)?.label || value },
    { key: 'season', value: fSeason, label: (value: string) => `${value}季` },
    { key: 'time', value: fTime, label: sceneTimeLabel },
    { key: 'series', value: fSeries, label: (value: string) => SCENE_FILTER_OPTIONS.series.find(option => option.value === value)?.label || value },
    { key: 'rating', value: fRating, label: (value: string) => SCENE_FILTER_OPTIONS.rating.find(option => option.value === value)?.label || value },
  ]
  const activeFilters = computed(() => facets.filter(facet => facet.value.value !== 'all').map(facet => ({
    key: facet.key, label: facet.label(facet.value.value), clear: () => {
      const previousFocus = document.activeElement
      facet.value.value = 'all'
      void nextTick(() => { if (previousFocus && !previousFocus.isConnected && document.activeElement === document.body) document.getElementById('sceneSearch')?.focus() })
    },
  })))
  const activeFacetCount = computed(() => activeFilters.value.length + Number(fTier.value !== defaultTier)
    + Number(sortBy.value !== 'smart') + Number(showHidden.value))

  function selectPersonalView(tier: string, sort = 'smart') {
    showHidden.value = false
    fTier.value = tier
    sortBy.value = sort
    filtersOpen.value = false
  }
  function resetFilters() {
    const previousFocus = document.activeElement
    searchQuery.value = ''; activeTheme.value = 'all'; fChar.value = 'all'; fSeason.value = 'all'
    fTime.value = 'all'; fSeries.value = 'all'; fRating.value = 'all'; fTier.value = 'all'
    sortBy.value = 'smart'; showHidden.value = false
    void nextTick(() => { if (previousFocus && !previousFocus.isConnected) document.getElementById('sceneSearch')?.focus() })
  }
  return {
    searchQuery, debouncedQuery, activeTheme, activeThemeLabel, fChar, fSeason, fTime, fSeries, fRating, fTier,
    sortBy, showHidden, filtersOpen, activeFilters, activeFacetCount, resetFilters,
    showPersonalScenes: () => selectPersonalView('personal', 'used'),
    showRecommendedScenes: () => selectPersonalView('core'),
    showFavoriteScenes: () => selectPersonalView('all', 'favorite'),
    showAllScenes: () => selectPersonalView('all'),
  }
}
