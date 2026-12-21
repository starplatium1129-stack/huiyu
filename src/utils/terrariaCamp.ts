export type CampCharacter = 'nene' | 'natsume'
export type CampMetric = 'artworks' | 'characters' | 'affection' | 'clips'
export type CampStats = Record<CampMetric, number | null>
export type CampAffection = Readonly<Record<string, { score: number; lastInteractedAt?: number }>>
export type CampActivityKind = 'idle' | 'drawing' | 'video' | 'celebrating'
export type CampBuildingId = 'easel' | 'cabin' | 'campfire' | 'projector' | 'chest'

export interface CampUnlocks {
  campfireLit: boolean
  galleryBunting: boolean
  visitorSign: boolean
  cozyBench: boolean
  cinemaScreen: boolean
  goldenProjector: boolean
}

export interface CampActiveTaskInfo {
  kind: 'drawing' | 'video'
  title: string
  progress: number | null
}

export const CAMP_BADGES = [
  { id: 'first-art', metric: 'artworks', threshold: 1, label: '初点灯火', icon: 'spark' },
  { id: 'art-ten', metric: 'artworks', threshold: 10, label: '满墙画作', icon: 'image' },
  { id: 'meet-three', metric: 'characters', threshold: 3, label: '三位访客', icon: 'character' },
  { id: 'affection-fifty', metric: 'affection', threshold: 50, label: '篝火知己', icon: 'spark' },
  { id: 'first-clip', metric: 'clips', threshold: 1, label: '初映短片', icon: 'clap' },
  { id: 'five-clips', metric: 'clips', threshold: 5, label: '营地放映员', icon: 'clap' },
] as const satisfies ReadonlyArray<{id: string; metric: CampMetric; threshold: number; label: string; icon: string}>

export type CampBadge = typeof CAMP_BADGES[number]

export function campBadgeUnlocked(stats: CampStats, badge: CampBadge): boolean {
  const value = stats[badge.metric]
  return value !== null && Number.isFinite(value) && value >= badge.threshold
}

export function campBadgeProgress(stats: CampStats, badge: CampBadge): { current: number | null; target: number; remaining: number | null; unlocked: boolean } {
  const value = stats[badge.metric]
  if (value === null || !Number.isFinite(value)) {
    return { current: null, target: badge.threshold, remaining: null, unlocked: false }
  }
  const current = Math.max(0, Math.floor(value))
  const unlocked = current >= badge.threshold
  return { current, target: badge.threshold, remaining: unlocked ? 0 : badge.threshold - current, unlocked }
}

export function campUnlocks(stats: CampStats): CampUnlocks {
  const byId = (id: CampBadge['id']) => {
    const badge = CAMP_BADGES.find(item => item.id === id)
    return badge ? campBadgeUnlocked(stats, badge) : false
  }
  return {
    campfireLit: byId('first-art'),
    galleryBunting: byId('art-ten'),
    visitorSign: byId('meet-three'),
    cozyBench: byId('affection-fifty'),
    cinemaScreen: byId('first-clip'),
    goldenProjector: byId('five-clips'),
  }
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

export function resolveCampActiveTask(
  tasks: ReadonlyArray<{ kind: string; status: string; title?: string; progress?: number | null }>,
): CampActiveTaskInfo | null {
  const running = tasks.filter(task => task.status === 'running' || task.status === 'queued')
  if (!running.length) return null
  const video = running.find(task => task.kind === 'video' || task.kind === 'video-batch' || task.kind === 'batch')
  const picked = video ?? running[0]!
  const progress = typeof picked.progress === 'number' && Number.isFinite(picked.progress)
    ? Math.max(0, Math.min(100, Math.round(picked.progress)))
    : null
  return {
    kind: video ? 'video' : 'drawing',
    title: picked.title?.trim() || (video ? '短片合成中' : '画架绘制中'),
    progress,
  }
}
