import type { Anime25DCapabilityItem } from './types'
import { tAnime25d } from '../i18n/anime25d'

export const IKI_EXPRESSION_LABELS: Readonly<Record<string, string>> = {
  get smile() { return tAnime25d('exprSmile') },
  get laugh() { return tAnime25d('exprLaugh') },
  get surprised() { return tAnime25d('exprSurprised') },
  get relieved() { return tAnime25d('exprRelieved') },
  get angry() { return tAnime25d('exprAngry') },
  get sad() { return tAnime25d('exprSad') },
  get nervous() { return tAnime25d('exprNervous') },
  get shy() { return tAnime25d('exprShy') },
}

export const IKI_MOTION_LABELS: Readonly<Record<string, string>> = {
  get Nod() { return tAnime25d('motionNod') },
  get Shake() { return tAnime25d('motionShake') },
  get Tilt() { return tAnime25d('motionTilt') },
  get Flinch() { return tAnime25d('motionFlinch') },
  get Bounce() { return tAnime25d('motionBounce') },
  get Droop() { return tAnime25d('motionDroop') },
}

export const ANIME_EXPRESSIONS: Anime25DCapabilityItem[] = Object.keys(IKI_EXPRESSION_LABELS).map(
  id => ({ id, get label() { return IKI_EXPRESSION_LABELS[id] || id } }),
)

export const ANIME_MOTIONS: Anime25DCapabilityItem[] = Object.keys(IKI_MOTION_LABELS).map(
  id => ({ id, get label() { return IKI_MOTION_LABELS[id] || id } }),
)

export function formatIkiExpressionLabel(id: string): string {
  if (id === 'starry') return tAnime25d('exprStarry')
  if (id === 'pout') return tAnime25d('exprPout')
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
    case 'tearful':
      return 'sad'
    case 'jealous':
    case 'pout':
      return 'pout'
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
