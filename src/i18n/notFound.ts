import { createTranslator } from './runtime'

const messages = {
  artAlt: ["寻找方向的地图插画", "Illustration of a map for finding your way", "道を探す地図のイラスト"],
  artUnavailable: ["插图暂未加载", "Illustration unavailable", "イラストを読み込めませんでした"],
  loadingMap: ["正在展开地图…", "Unfolding the map…", "地図を広げています…"],
  heading: ["页面走丢了", "This page got lost", "ページが見つかりません"],
  description: ["页面不存在或已移动", "This page doesn't exist or has moved.", "ページが存在しないか、移動しました。"],
  address: ["地址", "Address", "アドレス"],
  goHome: ["回到画室首页", "Back to studio home", "スタジオのホームへ"],
} as const

export const notFoundText = createTranslator(messages)
