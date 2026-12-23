import { tUtilsCompanion } from '../i18n/utilsCompanion.ts'
/**
 * 桌宠好感度与互动动作规则系统
 *
 * 还原并增强 Live2D 原作者的好感度与动作权限控制：
 * 1. 0~100 好感度分级体系（Lv1 初识 ~ Lv5 永恒契约）
 * 2. 动作 Intimacy 门控（未解锁专属动作在低好感时不被随机触发）
 * 3. 互动加分机制（触发摸头/摸手等互动获得 bonus）
 * 4. 原装角色台词展示与情绪联动
 */

export interface AffectionMotionEntry {
  name: string
  file: string
  text?: string
  sound?: string
  /** 需要好感度完全等于/达到该值才能解锁 (如 100) */
  equalIntimacy?: number
  /** 最小好感度阈值 */
  minIntimacy?: number
  /** 触发时奖励的好感度加成 */
  bonus?: number
  /** 权重 (缺省 1) */
  weight?: number
}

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

/** 夏目（Natsume）Live2D 原作者动作与亲密度映射规则 */
const NATSUME_AFFECTION_RULES: Record<string, readonly AffectionMotionEntry[]> = {
  TapHead: [
    { get name() { return tUtilsCompanion('natHead1Name') }, file: 'motions/TapHead_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸头_0.mp3', get text() { return tUtilsCompanion('natHead1Text') }, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('natHead2Name') }, file: 'motions/TapHead_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸头_1.mp3', get text() { return tUtilsCompanion('natHead2Text') }, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('natHead3Name') }, file: 'motions/TapHead_2.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸头_2.mp3', get text() { return tUtilsCompanion('natHead3Text') }, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('natHead4Name') }, file: 'motions/TapHead_3.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸头_3.mp3', get text() { return tUtilsCompanion('natHead4Text') }, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('natHead5Name') }, file: 'motions/TapHead_4.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸头_4.mp3', get text() { return tUtilsCompanion('natHead5Text') }, equalIntimacy: 100, weight: 3 },
  ],
  TapHand: [
    { get name() { return tUtilsCompanion('natHand1Name') }, file: 'motions/TapHand_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸手_0.mp3', get text() { return tUtilsCompanion('natHand1Text') }, equalIntimacy: 100, weight: 3 },
    { get name() { return tUtilsCompanion('natHand2Name') }, file: 'motions/TapHand_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸手_1.mp3', get text() { return tUtilsCompanion('natHand2Text') }, bonus: 5, weight: 2 },
  ],
  TapChest: [
    { get name() { return tUtilsCompanion('natChest1Name') }, file: 'motions/TapChest_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸胸_0.mp3', get text() { return tUtilsCompanion('natChest1Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natChest2Name') }, file: 'motions/TapChest_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸胸_1.mp3', get text() { return tUtilsCompanion('natChest2Text') }, equalIntimacy: 100, weight: 2 },
    { get name() { return tUtilsCompanion('natChest3Name') }, file: 'motions/TapChest_2.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸胸_2.mp3', get text() { return tUtilsCompanion('natChest3Text') }, equalIntimacy: 100, weight: 2 },
    { get name() { return tUtilsCompanion('natChest4Name') }, file: 'motions/TapChest_3.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸胸_3.mp3', get text() { return tUtilsCompanion('natChest4Text') }, equalIntimacy: 100, weight: 2 },
  ],
  TapLeg: [
    { get name() { return tUtilsCompanion('natLeg1Name') }, file: 'motions/TapLeg_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸腿_0.mp3', get text() { return tUtilsCompanion('natLeg1Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natLeg3Name') }, file: 'motions/TapLeg_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸腿_2.mp3', get text() { return tUtilsCompanion('natLeg3Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natLeg4Name') }, file: 'motions/TapLeg_2.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸腿_3.mp3', get text() { return tUtilsCompanion('natLeg4Text') }, equalIntimacy: 100, weight: 3 },
  ],
  TapSkirt: [
    { get name() { return tUtilsCompanion('natSkirt1Name') }, file: 'motions/TapSkirt_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸裙子_0.mp3', get text() { return tUtilsCompanion('natSkirt1Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natSkirt2Name') }, file: 'motions/TapSkirt_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸裙子_1.mp3', get text() { return tUtilsCompanion('natSkirt2Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natSkirt3Name') }, file: 'motions/TapSkirt_2.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸裙子_2.mp3', get text() { return tUtilsCompanion('natSkirt3Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natSkirt4Name') }, file: 'motions/TapSkirt_3.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸裙子_3.mp3', get text() { return tUtilsCompanion('natSkirt4Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natSkirt5Name') }, file: 'motions/TapSkirt_4.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸裙子_4.mp3', get text() { return tUtilsCompanion('natSkirt5Text') }, weight: 2 },
  ],
  TapFoot: [
    { get name() { return tUtilsCompanion('natFoot1Name') }, file: 'motions/TapFoot_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸脚_0.mp3', get text() { return tUtilsCompanion('natFoot1Text') }, equalIntimacy: 100, weight: 2 },
    { get name() { return tUtilsCompanion('natFoot2Name') }, file: 'motions/TapFoot_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap摸脚_1.mp3', get text() { return tUtilsCompanion('natFoot2Text') }, equalIntimacy: 100, weight: 2 },
  ],
  TapFrame: [
    { get name() { return tUtilsCompanion('natFrame1Name') }, file: 'motions/TapFrame_0.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_0.mp3', get text() { return tUtilsCompanion('natFrame1Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame2Name') }, file: 'motions/TapFrame_1.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_1.mp3', get text() { return tUtilsCompanion('natFrame2Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame3Name') }, file: 'motions/TapFrame_2.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_2.mp3', get text() { return tUtilsCompanion('natFrame3Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame4Name') }, file: 'motions/TapFrame_3.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_3.mp3', get text() { return tUtilsCompanion('natFrame4Text') }, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame5Name') }, file: 'motions/TapFrame_4.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_4.mp3', get text() { return tUtilsCompanion('natFrame5Text') }, equalIntimacy: 100, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame6Name') }, file: 'motions/TapFrame_5.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_5.mp3', get text() { return tUtilsCompanion('natFrame6Text') }, equalIntimacy: 100, weight: 2 },
    { get name() { return tUtilsCompanion('natFrame7Name') }, file: 'motions/TapFrame_6.motion3.json', sound: '/assets/live2d/natsume/sounds/Motions_Tap外框_6.mp3', get text() { return tUtilsCompanion('natFrame7Text') }, equalIntimacy: 100, weight: 2 },
  ],
}

/** 绫地宁宁（Nene）互动台词与好感度加成配置 */
const NENE_AFFECTION_RULES: Record<string, readonly AffectionMotionEntry[]> = {
  TapHair: [
    { get name() { return tUtilsCompanion('neneHair1Name') }, file: 'motions/TapHair_0.motion3.json', sound: '/assets/live2d/nene/sounds/song_restart.mp3', get text() { return tUtilsCompanion('neneHair1Text') }, bonus: 3, weight: 2 },
    { get name() { return tUtilsCompanion('neneHair2Name') }, file: 'motions/TapHair_1.motion3.json', sound: '/assets/live2d/nene/sounds/song_restart.mp3', get text() { return tUtilsCompanion('neneHair2Text') }, bonus: 3, weight: 2 },
  ],
  TapHead: [
    { get name() { return tUtilsCompanion('neneHead1Name') }, file: 'motions/TapHead_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_head_shuji.mp3', get text() { return tUtilsCompanion('neneHead1Text') }, bonus: 5, weight: 2 },
    { get name() { return tUtilsCompanion('neneHead2Name') }, file: 'motions/TapHead_1.motion3.json', sound: '/assets/live2d/nene/sounds/tap_head_shuji.mp3', get text() { return tUtilsCompanion('neneHead2Text') }, bonus: 5, weight: 2 },
  ],
  TapFace: [
    { get name() { return tUtilsCompanion('neneFace1Name') }, file: 'motions/TapFace_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_face_boyang.mp3', get text() { return tUtilsCompanion('neneFace1Text') }, bonus: 5, weight: 2 },
  ],
  TapLeftChest: [
    { get name() { return tUtilsCompanion('neneLeftChest1Name') }, file: 'motions/TapLeftChest_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_chest_stare.mp3', get text() { return tUtilsCompanion('neneLeftChest1Text') }, equalIntimacy: 100, weight: 2 },
  ],
  TapRightChest: [
    { get name() { return tUtilsCompanion('neneRightChest1Name') }, file: 'motions/TapRightChest_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_chest_stare.mp3', get text() { return tUtilsCompanion('neneRightChest1Text') }, equalIntimacy: 100, weight: 2 },
  ],
  TapSkirt: [
    { get name() { return tUtilsCompanion('neneSkirt1Name') }, file: 'motions/TapSkirt_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_skirt_0721.mp3', get text() { return tUtilsCompanion('neneSkirt1Text') }, weight: 2 },
  ],
  TapBody: [
    { get name() { return tUtilsCompanion('neneBody1Name') }, file: 'motions/TapBody_0.motion3.json', sound: '/assets/live2d/nene/sounds/tap_body_come.mp3', get text() { return tUtilsCompanion('neneBody1Text') }, bonus: 4, weight: 2 },
  ],
}

/** 获取好感度等级信息 */
export function getAffectionLevel(score: number): AffectionLevelInfo {
  const normalized = Math.max(0, Math.min(100, Math.round(score)))
  const found = AFFECTION_LEVELS.find(lvl => normalized >= lvl.minScore && normalized <= lvl.maxScore)
  return found || AFFECTION_LEVELS[0]
}

interface PickedAffectionMotion {
  index: number
  entry: AffectionMotionEntry
}

/**
 * 根据角色、动作分组和当前好感度，挑选合适触发的动作索引
 */
export function pickAffectionMotion(
  character: string,
  group: string,
  currentScore: number
): PickedAffectionMotion | null {
  const rulesMap = character === 'natsume' ? NATSUME_AFFECTION_RULES : character === 'nene' ? NENE_AFFECTION_RULES : null
  if (!rulesMap) return null

  const entries = rulesMap[group]
  if (!entries || entries.length === 0) return null

  const normalizedScore = Math.max(0, Math.min(100, Math.round(currentScore)))

  // 过滤满足门控条件的动作项
  const candidates: Array<{ index: number; entry: AffectionMotionEntry; weight: number }> = []

  entries.forEach((entry, idx) => {
    // 检查 equalIntimacy（例如只有达到 100 分才能解锁）
    if (entry.equalIntimacy !== undefined && normalizedScore < entry.equalIntimacy) {
      return
    }
    // 检查 minIntimacy
    if (entry.minIntimacy !== undefined && normalizedScore < entry.minIntimacy) {
      return
    }

    // 权重计算：满分专属动作在满分时赋予更高被抽中的权重
    let weight = entry.weight ?? 1
    if (normalizedScore >= 100 && entry.equalIntimacy === 100) {
      weight *= 1.5
    }

    candidates.push({ index: idx, entry, weight })
  })

  if (candidates.length === 0) {
    return null
  }

  const totalWeight = candidates.reduce((sum, item) => sum + item.weight, 0)
  let randomVal = Math.random() * totalWeight

  for (const candidate of candidates) {
    if (randomVal <= candidate.weight) {
      return { index: candidate.index, entry: candidate.entry }
    }
    randomVal -= candidate.weight
  }

  const fallback = candidates[candidates.length - 1]
  return { index: fallback.index, entry: fallback.entry }
}

export function hasAffectionMotionRules(character: string, group: string): boolean {
  const rules = character === 'natsume' ? NATSUME_AFFECTION_RULES : character === 'nene' ? NENE_AFFECTION_RULES : undefined
  return Boolean(rules?.[group]?.length)
}
