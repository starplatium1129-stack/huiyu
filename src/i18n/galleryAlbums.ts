import { createLocaleBook } from './runtime'

const messages = {
  countUnknown: "数量待确认",
  openAlbum: "打开画册",
  emptyAlbum: "空画册",
  smartAlbum: "智能画册",
  characterCollection: "角色归集",
  curated: "精选画册",
  characterAlbums: "角色画册",
  myAlbums: "我的画册",
  shownCharacters: "已显示 {count} 位角色",
  characterCount: "{count} 位角色",
  shownAlbums: "已显示 {count} 本",
  groupCount: "{count} 本",
  browseCharacters: "按角色翻阅作品",
  browseAlbums: "按画册翻阅作品",
  editNamed: "编辑智能画册：{title}",
  editRule: "编辑条件",
  removeNamed: "移除智能画册：{title}",
  removeAlbum: "移除画册",
  workCount: "{count} 幅作品",
  filters: "作品角色与标签筛选",
  character: "角色",
  byCharacter: "按角色筛选",
  tags: "标签",
  filterTags: "按标签筛选",
  allTags: "全部标签",
  editSmart: "编辑智能画册",
  saveSmart: "保存为智能画册",
  automatic: "{value1} · 自动更新",
  allCharacters: "全部角色",
  artworkTags: "作品标签",
  filterTag: "筛选标签：{token}",
} as const

export type GalleryAlbumsMessageKey = keyof typeof messages
export const galleryAlbumsText = createLocaleBook('galleryAlbums', messages, {
  en: () => import('./en/galleryAlbums'),
  ja: () => import('./ja/galleryAlbums'),
})
