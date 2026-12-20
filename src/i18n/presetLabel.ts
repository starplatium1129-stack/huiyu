import { createLocaleBook } from './runtime'

const messages = {
  smile: "浅笑",
  surprise: "惊讶",
  thoughtful: "若有所思",
  hesitant: "有些迟疑",
  determined: "下定决心",
  laugh: "笑出声",
  pout: "闹别扭",
  grief: "忍住眼泪",
  threeQuarter: "侧身 45°",
  seated: "坐姿",
  turn: "转身回眸",
  walk: "迈步",
  reach: "伸手",
  lean: "俯身",
  close: "特写",
  medium: "半身",
  wide: "全身",
  lookBack: "回眸",
  dialogue: "对话构图",
  backlight: "逆光剪影",
  window: "窗边午后",
  station: "雨夜车站",
  cafe: "街角咖啡馆",
  garden: "暮色庭院",
  shirt: "白衬衫",
  cardigan: "针织开衫",
  skirt: "百褶裙",
  trousers: "直筒裤",
  trench: "风衣",
  boots: "短靴",
  bow: "丝带领结",
} as const

export type PresetLabelMessageKey = keyof typeof messages
/** Names used in saved project content must not depend on UI language. */
export const originalPresetName = (key: keyof typeof messages): string => messages[key]
export const presetLabelText = createLocaleBook('presetLabel', messages, {
  en: () => import('./en/presetLabel'),
  ja: () => import('./ja/presetLabel'),
})
