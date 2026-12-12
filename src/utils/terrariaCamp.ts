export type CampCharacter = 'nene' | 'natsume'
export type CampMetric = 'artworks' | 'characters' | 'affection' | 'clips'
export type CampStats = Record<CampMetric, number | null>
export type CampAffection = Readonly<Record<string, { score: number; lastInteractedAt?: number }>>

export const CAMP_BADGES = [
  { id: 'first-art', metric: 'artworks', threshold: 1, label: '初点灯火', icon: 'spark' },
  { id: 'art-ten', metric: 'artworks', threshold: 10, label: '满墙画作', icon: 'image' },
  { id: 'meet-three', metric: 'characters', threshold: 3, label: '三位访客', icon: 'character' },
  { id: 'affection-fifty', metric: 'affection', threshold: 50, label: '篝火知己', icon: 'spark' },
  { id: 'first-clip', metric: 'clips', threshold: 1, label: '初映短片', icon: 'clap' },
  { id: 'five-clips', metric: 'clips', threshold: 5, label: '营地放映员', icon: 'clap' },
] as const satisfies ReadonlyArray<{id: string; metric: CampMetric; threshold: number; label: string; icon: string}>

export function campBadgeUnlocked(stats: CampStats, badge: typeof CAMP_BADGES[number]): boolean {
  const value = stats[badge.metric]
  return value !== null && Number.isFinite(value) && value >= badge.threshold
}

export function campCompanion(affection: CampAffection, artCounts: Readonly<Record<string, number>>): CampCharacter | null {
  const roster: CampCharacter[] = ['nene', 'natsume']
  const recent = (id: CampCharacter) => affection[id]?.lastInteractedAt || 0
  const works = (id: CampCharacter) => artCounts[id] || 0
  const first = roster.sort((a, b) => recent(b) - recent(a) || works(b) - works(a))[0]!
  return recent(first) > 0 || works(first) > 0 ? first : null
}

export function campAffectionStats(affection: CampAffection) {
  const visited = Object.values(affection).filter(row =>
    Number.isFinite(row.lastInteractedAt) && (row.lastInteractedAt || 0) > 0,
  )
  return { characters: visited.length, affection: Math.max(0, ...visited.map(row => row.score)) }
}
