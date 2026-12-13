import type { TerrariaSkyPhase } from './terrariaDaylight'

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

export const CAMP_BADGE_REWARDS: Readonly<Record<CampBadge['id'], string>> = {
  'first-art': '点亮营地中央篝火',
  'art-ten': '林间挂起彩旗画廊',
  'meet-three': '木屋旁竖起访客路标',
  'affection-fifty': '篝火旁添置双人长椅与暖灯',
  'first-clip': '草地上架起露天银幕',
  'five-clips': '放映机升级为金色款',
}

export const CAMP_SKY_LABELS: Readonly<Record<TerrariaSkyPhase, { badge: string; mood: string }>> = {
  dawn: { badge: '清晨微光', mood: '晨露未散 · 画架已备好' },
  day: { badge: '日光羊皮纸', mood: '林间晴空 · 今日营业' },
  dusk: { badge: '琥珀黄昏', mood: '晚霞漫天 · 炉火初燃' },
  night: { badge: '篝火深夜', mood: '星灯相伴 · 灯火未熄' },
}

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

const CHARACTER_LINES: Readonly<Record<CampCharacter, Readonly<Record<CampActivityKind, readonly string[]>>>> = {
  nene: {
    idle: [
      '今天的灯还亮着呢，要不要一起画一笔？',
      '画架旁边藏了薄荷糖，画累了就来拿。',
      '风穿过树梢的声音很轻，很适合构思新场景。',
    ],
    drawing: [
      '笔触已经落下去啦，我帮你守着画架！',
      '这抹光影正在显形，再稍等一会儿哦。',
    ],
    video: [
      '胶片卷盘转起来了，我也想快点看成片！',
      '镜头衔接得很顺，我帮你盯着银幕。',
    ],
    celebrating: [
      '宝箱亮起来了，快去看看刚出炉的新作品吧！',
      '太棒了，营地又多了一幅值得收藏的画面！',
    ],
  },
  natsume: {
    idle: [
      '手冲咖啡还温着，下一幕慢慢想就好。',
      '篝火拨旺了一点，夜晚画图才不冷。',
      '屋檐下的挂画很合我心意，下次再多挂几张。',
    ],
    drawing: [
      '色彩正在铺开，别急，我在画架边看着火候。',
      '构图已经稳了，等它慢慢收光就好。',
    ],
    video: [
      '放映机热起来了，我先占好前排位置。',
      '这一段动起来一定很迷人，稳稳的。',
    ],
    celebrating: [
      '成片入箱了，要不要趁热打开欣赏一下？',
      '辛苦啦，这一帧很值得放进纪念墙。',
    ],
  },
}

const SKY_BONUS_LINES: Readonly<Record<CampCharacter, Readonly<Record<TerrariaSkyPhase, string>>>> = {
  nene: {
    dawn: '清晨的雾气还没散，今天的第一张画想画什么呢？',
    day: '阳光透过树冠洒在草地上，真想出去写生呀。',
    dusk: '晚霞把天空染成橘红色了，刚好适合画温柔的侧影。',
    night: '星星都出来了，篝火旁永远给你留着位置。',
  },
  natsume: {
    dawn: '起得真早，先来一杯热咖啡醒醒神吧。',
    day: '树荫底下凉快得很，灵感来了就随时动笔。',
    dusk: '黄昏的光线最出片，不如顺手拍一段小短片。',
    night: '深夜的营地最安静，只有你、我和跳动的火光。',
  },
}

export function campCharacterLine(
  character: CampCharacter,
  phase: TerrariaSkyPhase,
  activity: CampActivityKind,
  tapCount: number,
): string {
  const pool = activity === 'idle'
    ? [SKY_BONUS_LINES[character][phase], ...CHARACTER_LINES[character].idle]
    : CHARACTER_LINES[character][activity]
  return pool[Math.abs(tapCount) % pool.length]!
}
