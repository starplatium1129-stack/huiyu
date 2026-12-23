import { tUtilsCompanion } from '../i18n/utilsCompanion.ts'

export interface AffectionLevelInfo {
  level: number
  title: string
  minScore: number
  maxScore: number
  description: string
}

const AFFECTION_LEVELS: readonly AffectionLevelInfo[] = [
  { level: 1, get title() { return tUtilsCompanion('affectionL1Title') }, minScore: 0, maxScore: 24, get description() { return tUtilsCompanion('affectionL1Desc') } },
  { level: 2, get title() { return tUtilsCompanion('affectionL2Title') }, minScore: 25, maxScore: 49, get description() { return tUtilsCompanion('affectionL2Desc') } },
  { level: 3, get title() { return tUtilsCompanion('affectionL3Title') }, minScore: 50, maxScore: 74, get description() { return tUtilsCompanion('affectionL3Desc') } },
  { level: 4, get title() { return tUtilsCompanion('affectionL4Title') }, minScore: 75, maxScore: 99, get description() { return tUtilsCompanion('affectionL4Desc') } },
  { level: 5, get title() { return tUtilsCompanion('affectionL5Title') }, minScore: 100, maxScore: 100, get description() { return tUtilsCompanion('affectionL5Desc') } },
]

export function getAffectionLevel(score: number): AffectionLevelInfo {
  const clamped = Math.max(0, Math.min(100, Math.round(score)))
  const found = AFFECTION_LEVELS.find(l => clamped >= l.minScore && clamped <= l.maxScore)
  return found || AFFECTION_LEVELS[0]!
}
