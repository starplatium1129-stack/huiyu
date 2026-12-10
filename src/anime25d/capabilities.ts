import type { Anime25DCapabilityItem } from './types'

export const IKI_EXPRESSION_LABELS: Readonly<Record<string, string>> = {
  smile: '微笑',
  laugh: '大笑',
  surprised: '惊讶',
  relieved: '安心',
  angry: '生气',
  sad: '难过',
  nervous: '紧张',
  shy: '害羞',
}

export const IKI_MOTION_LABELS: Readonly<Record<string, string>> = {
  Nod: '点点头',
  Shake: '摇摇头',
  Tilt: '歪歪头',
  Flinch: '吓一跳',
  Bounce: '开心蹦跳',
  Droop: '垂头丧气',
}

export const ANIME_EXPRESSIONS: Anime25DCapabilityItem[] = Object.entries(IKI_EXPRESSION_LABELS).map(
  ([id, label]) => ({ id, label }),
)

export const ANIME_MOTIONS: Anime25DCapabilityItem[] = Object.entries(IKI_MOTION_LABELS).map(
  ([id, label]) => ({ id, label }),
)

export function formatIkiExpressionLabel(id: string): string {
  if (id === 'starry') return '星星眼'
  if (id === 'pout') return '嘟嘴'
  return IKI_EXPRESSION_LABELS[id] || id
}

export function formatIkiMotionLabel(group: string): string {
  return IKI_MOTION_LABELS[group] || group
}

/** Map chat emotion tokens to Iki's built-in expression ids; null clears active expression. */
export function mapChatEmotionToIki(emotion: string): string | null {
  switch (emotion.trim().toLowerCase()) {
    case 'happy':
    case 'joy':
    case 'excited':
      return 'smile'
    case 'laugh':
      return 'laugh'
    case 'gentle':
    case 'calm':
    case 'relieved':
      return 'relieved'
    case 'shy':
    case 'embarrassed':
      return 'shy'
    case 'sad':
    case 'melancholy':
      return 'sad'
    case 'serious':
    case 'angry':
      return 'angry'
    case 'surprised':
      return 'surprised'
    case 'nervous':
    case 'anxious':
      return 'nervous'
    default:
      return null
  }
}
