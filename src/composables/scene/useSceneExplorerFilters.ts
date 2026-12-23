import { sceneExplorerText as t, sceneExplorerSource, type SceneExplorerMessageKey } from '@/i18n/sceneExplorer'
import { tComposablesScene } from '@/i18n/composablesScene'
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
  { id: 'all', get label() { return t('all') }, iconName: 'spark', categories: [] },
  // i18n-ignore: internal scene category match keys
  { id: 'romance', get label() { return t('romance') }, iconName: 'love', categories: ['恋爱'] },
  // i18n-ignore: internal scene category match keys
  { id: 'daily', get label() { return t('daily') }, iconName: 'coffee', categories: ['日常'] },
  // i18n-ignore: internal scene category match keys
  { id: 'intimate', get label() { return t('intimate') }, iconName: 'moonlight', categories: ['亲密', 'R15'] },
  // i18n-ignore: internal scene category match keys
  { id: 'school', get label() { return t('school') }, iconName: 'cap', categories: ['校园'] },
  // i18n-ignore: internal scene category match keys
  { id: 'travel', get label() { return t('travel') }, iconName: 'plane', categories: ['旅行'] },
  // i18n-ignore: internal scene category match keys
  { id: 'festival', get label() { return t('festival') }, iconName: 'flower', categories: ['祭典・节日'] },
  // i18n-ignore: internal scene category match keys
  { id: 'story', get label() { return t('plot') }, iconName: 'clap', categories: ['战斗', 'Active Sync'] },
  // i18n-ignore: internal scene category match keys
  { id: 'fanwork', get label() { return t('fanwork') }, iconName: 'spark', categories: ['同人'] },
]

export const DEFAULT_RAILS = [
  { character: 'nene', icon: 'moonlight', get title() { return tComposablesScene('railNeneTitle') }, get subtitle() { return tComposablesScene('railNeneSubtitle') }, query: 'nene library',
    artwork: { src: neneHeader, get alt() { return tComposablesScene('railNeneAlt') } } },
  { character: 'natsume', icon: 'coffee', get title() { return tComposablesScene('railNatsumeTitle') }, get subtitle() { return tComposablesScene('railNatsumeSubtitle') }, query: 'natsume cafe',
    artwork: { src: natsumeHeader, get alt() { return tComposablesScene('railNatsumeAlt') } } },
  { character: 'shared', icon: 'goldenhour', get title() { return tComposablesScene('railSummerTitle') }, get subtitle() { return tComposablesScene('railSummerSubtitle') }, query: 'beach sunset',
    artwork: { src: summerHeader, get alt() { return tComposablesScene('railSummerAlt') } } },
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
  // i18n-ignore: internal category fallback key
  const category = scene.category || '其他'
  return category === 'Active_Sync_Scenes' ? 'Active Sync' : category.split('/')[0]
}

function themeDefinition(id: string) {
  return THEME_DEFS.find(definition => definition.id === id) || THEME_DEFS[0]
}

export function matchesTheme(scene: ExplorerScene, id: string): boolean {
  return id === 'all' || themeDefinition(id).categories.includes(primaryCategory(scene))
}

export function matchesSeries(scene: ExplorerScene, value: string): boolean {
  const category = scene.category || ''
  if (value === 'after') return /After_Story/i.test(category)
  // i18n-ignore: internal category regex matcher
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
  return character === 'nene' || character === 'ayachi_nene' ? tComposablesScene('charNene') : character === 'natsume' || character === 'shiki_natsume' ? tComposablesScene('charNatsume') : character === 'triad' ? t('duo') : character
}

const seasonMessages: Readonly<Record<string, SceneExplorerMessageKey | undefined>> = {
  // i18n-ignore: internal season data key mapping
  春: 'spring', 夏: 'summer', 秋: 'autumn', 冬: 'winter',
}
const timeMessages: Readonly<Record<string, SceneExplorerMessageKey | undefined>> = {
  morning: 'morning', afternoon: 'afternoon', sunset: 'sunset', night: 'night',
  late_night: 'lateNight', dawn: 'dawn', evening: 'night', all_day: 'allDay',
}

export function sceneSeasonLabel(value = '') {
  const key = seasonMessages[value]
  return key ? t(key) : value
}

export function sceneTimeLabel(value = '') {
  const key = timeMessages[value]
  return key ? t(key) : value
}

// Search aliases are source data: an existing query must still find the same scenes after a language switch.
export function sceneTimeIndexLabel(value = '') {
  const key = timeMessages[value]
  return key ? sceneExplorerSource[key] : value
}

/** Cache only semantic keys: reading the labels at render time keeps cached cards in the chosen language. */
export function sceneVisualLabels(scene: ExplorerScene): { shot: SceneExplorerMessageKey; lighting: SceneExplorerMessageKey; color: SceneExplorerMessageKey } {
  // i18n-ignore: internal scene camera data key mapping
  const shotLabels: Readonly<Record<string, SceneExplorerMessageKey | undefined>> = { 半身中景: 'halfShot', 全身远景: 'wideShot', 全身中景: 'fullShot', 特写: 'closeUp', 特写镜头: 'closeUp', 面部特写: 'closeUp', 远景: 'wideShot', 中景: 'halfShot', 全身: 'fullShot', 半身: 'halfShot' }
  // i18n-ignore: internal scene lighting data key mapping
  const lightLabels: Readonly<Record<string, SceneExplorerMessageKey | undefined>> = { 窗光: 'windowLight', 黄金时刻: 'sunsetLight', 逆光: 'backlight', 月光: 'moonlight', 夜灯: 'nightLight', 霓虹: 'neon', 烛光: 'candlelight', 阴天: 'overcast', 夕阳光: 'sunsetLight', 晨光: 'morningLight' }
  const camera = String(scene.camera || '')
  // i18n-ignore: internal camera keyword classifier regexes
  const shot = shotLabels[scene.camera || ''] || (/第一人称|主观/i.test(camera) ? 'firstPerson' : /俯视|俯瞰/.test(camera) ? 'highAngle' : /仰视|微仰/.test(camera) ? 'lowAngle' : /侧面|侧方/.test(camera) ? 'sideView' : /近景|特写/.test(camera) ? 'closeUp' : /全身|远景/.test(camera) ? 'wideShot' : 'halfShot')
  const lightingKey = String(scene.lighting || '')
  // i18n-ignore: internal lighting keyword classifier regexes
  const lighting = lightLabels[scene.lighting || ''] || (/夕阳|黄昏|黄金|落日/.test(lightingKey) ? 'sunsetLight' : /逆光|背光/.test(lightingKey) ? 'backlight' : /月光|星光/.test(lightingKey) ? 'moonlight' : /窗光|晨光|朝阳/.test(lightingKey) ? 'windowLight' : /阴天|雨天|漫射/.test(lightingKey) ? 'softLight' : /灯|烛|暖光|霓虹/.test(lightingKey) ? 'nightLight' : 'naturalLight')
  const tags = (scene.tags || []).join(',').toLowerCase()
  const emotion = (scene.emotion || '').toLowerCase()
  let color: SceneExplorerMessageKey = 'naturalTone'
  // i18n-ignore: internal tag/emotion color classifier regexes
  if (/sunset|dusk|golden|黄昏|夕阳|浪漫/.test(tags) || /love|shy|恋爱|害羞/.test(emotion)) color = 'orange'
  // i18n-ignore: internal tag color classifier regex
  else if (/night|月|夜|星空|moon/.test(tags)) color = 'blue'
  // i18n-ignore: internal tag color classifier regex
  else if (/spring|cherry|花|樱花|春/.test(tags)) color = 'pink'
  // i18n-ignore: internal tag color classifier regex
  else if (/autumn|red_leaves|秋/.test(tags)) color = 'amber'
  // i18n-ignore: internal tag color classifier regex
  else if (/rain|雨|cloudy/.test(tags)) color = 'blueGray'
  // i18n-ignore: internal tag color classifier regex
  else if (/winter|snow|雪|冬/.test(tags)) color = 'coolWhite'
  return { shot, lighting, color }
}

// The controls, URL validation and removable chips share one option vocabulary.
export const SCENE_FILTER_OPTIONS = {
  character: [{ value: 'all', get label() { return t('allCharacters') } }, { value: 'nene', get label() { return tComposablesScene('charNene') } }, { value: 'natsume', get label() { return tComposablesScene('charNatsume') } }, { value: 'triad', get label() { return t('duo') } }],
  // i18n-ignore: internal season query values (values are persisted in URLs/data)
  season: [{ value: 'all', get label() { return t('allSeasons') } }, { value: '春', get label() { return t('spring') } }, { value: '夏', get label() { return t('summer') } }, { value: '秋', get label() { return t('autumn') } }, { value: '冬', get label() { return t('winter') } }],
  time: [{ value: 'all', get label() { return t('allTimes') } }, { value: 'morning', get label() { return t('morning') } }, { value: 'afternoon', get label() { return t('afternoon') } }, { value: 'sunset', get label() { return t('sunset') } }, { value: 'night', get label() { return t('nightTimes') } }, { value: 'dawn', get label() { return t('dawn') } }],
  series: [{ value: 'all', get label() { return t('allSeries') } }, { value: 'after', label: 'After Story' }, { value: 'fanwork', get label() { return t('fanwork') } }, { value: 'active', label: 'Active Sync' }],
  rating: [{ value: 'all', get label() { return t('allRatings') } }, { value: 'All', get label() { return t('allAges') } }, { value: 'R15', label: 'R15' }, { value: 'R18', label: 'R18' }],
  tier: [{ value: 'personal', get label() { return t('myFrequent') } }, { value: 'core', get label() { return t('core') } }, { value: 'featured', get label() { return t('signatureAndFeatured') } }, { value: 'signature', get label() { return t('onlySignature') } }, { value: 'curated', get label() { return t('onlyFeatured') } }, { value: 'all', get label() { return t('fullLibrary') } }],
  sort: [{ value: 'smart', get label() { return t('smart') } }, { value: 'used', get label() { return t('recentlyUsed') } }, { value: 'curated', get label() { return t('curatorsPicks') } }, { value: 'favorite', get label() { return t('myFavorites') } }, { value: 'newest', get label() { return t('newest') } }, { value: 'title', get label() { return t('alphabetical') } }],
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
    { key: 'season', value: fSeason, label: (value: string) => t('seasonChip', { season: sceneSeasonLabel(value) }) },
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
