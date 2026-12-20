import type { ListFiltersMessageKey } from '../listFilters'

export default {
  search: "このカテゴリを検索",
  searchHint: "名前、ID、キーワードで検索",
  sort: "並び順",
  filterContent: "内容を絞り込み",
  activeCount: "絞り込み、適用中 {length} 件",
  filters: "絞り込み",
  all: "すべての{label}",
  clear: "絞り込みを解除",
  active: "適用中の条件",
  remove: "{label}の条件「{value}」を解除",
  order: "整理順",
  byName: "名前順",
  newest: "追加日順",
  updated: "更新日順",
  character: "キャラクター",
  category: "カテゴリ",
  rating: "レーティング",
} satisfies Readonly<Record<ListFiltersMessageKey, string>>
