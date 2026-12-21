import { createLocaleBook } from './runtime'

const messages = {
  // PopularBlueprintPicker
  all: '全部',
  adultCategory: '成人',
  blueprintCategoriesAria: '蓝图分类',
  sceneSuggestions: '场景建议',
  allScenesCount: '全部 {count} 个场景',
  curatedCount: '精选推荐 {count} 项',
  suggestionActionsAria: '场景建议操作',
  rotateBatch: '换一批',
  collapseSuggestions: '收起推荐',
  viewAll: '查看全部',
  currentCharSuggestionsAria: '当前角色场景建议',
  suggestionsLoadFailed: '场景建议暂未读取',
  reloadScenes: '重新读取场景',
  loadingSuggestions: '正在读取当前角色场景建议…',
  noMatchingSuggestions: '没有符合条件的场景建议',

  // PopularCharacterPicker
  chooseFromFranchiseAndPortrait: '从作品与肖像中挑选',
  characterFallback: '角色',
  leadKicker: '这一幕的主角',
  selectCharacterPrompt: '选择创作角色',
  browseAllCharacters: '浏览全部 {count} 位角色',
  pickLeadTitle: '挑选这一幕的主角',
  pickLeadDescription: '先按作品缩小范围，再点击肖像即可带回工作台。',
  outfitBookTitle: '造型手帖',
  officialOutfitsCount: '{count} 套官方服装',
  officialOutfitsAria: '官方服装',
} as const

export type PopularPickersMessageKey = keyof typeof messages
export const popularPickersText = createLocaleBook('popularPickers', messages, {
  en: () => import('./en/popularPickers'),
  ja: () => import('./ja/popularPickers'),
})
