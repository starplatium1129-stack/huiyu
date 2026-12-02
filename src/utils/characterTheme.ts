import type { CSSProperties } from 'vue'

export type ParticleShapeId =
  | 'atelier'
  | 'heart'
  | 'cup'
  | 'moon'
  | 'book'
  | 'mountain'
  | 'lantern'
  | 'frame'
  | 'spark'

/**
 * Runtime character theme resolver.
 *
 * The director used to encode every character as a selector in tokens.css. That
 * made the entry stylesheet grow with the catalogue and made a new character
 * require a CSS edit. These values are the small set of existing, deliberately
 * tuned exceptions; characters without an exception use characters.json's
 * accent_color and CSS derives the remaining tokens from it.
 */
export interface CharacterThemeRecord {
  id?: unknown
  accent_color?: unknown
}

export interface CharacterThemeOverride {
  accent: string
  aura?: string
  auraSecondary?: string
}

/** Existing visual calibrations moved out of the entry stylesheet. */
export type CharacterThemeCatalog = Readonly<Record<string, CharacterThemeOverride>>

export const STUDIO_CHARACTER_THEMES: CharacterThemeCatalog = Object.freeze({
  natsume: { accent: '#fbb040', aura: 'rgba(251,176,64,.30)', auraSecondary: 'rgba(230,120,80,.20)' },
  nene: { accent: '#b784f6', aura: 'rgba(183,132,246,.28)', auraSecondary: 'rgba(255,117,160,.20)' },
  triad: { accent: '#d9a4ef', aura: 'rgba(216,180,254,.28)', auraSecondary: 'rgba(242,187,104,.18)' },
})

const DEFAULT_THEME: CharacterThemeOverride = Object.freeze({
  accent: '#ff75a0',
  aura: 'rgba(183,132,246,.28)',
  auraSecondary: 'rgba(255,117,160,.20)',
})
const HEX_COLOR = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i

function recordFor(id: string, records: readonly CharacterThemeRecord[]): CharacterThemeRecord | undefined {
  return records.find(record => String(record?.id || '') === id)
}

function dataAccent(record: CharacterThemeRecord | undefined): string | undefined {
  const value = typeof record?.accent_color === 'string' ? record.accent_color.trim() : ''
  return HEX_COLOR.test(value) ? value : undefined
}

function resolveCharacterTheme(id: string, records: readonly CharacterThemeRecord[] = [], catalog: CharacterThemeCatalog = STUDIO_CHARACTER_THEMES): CharacterThemeOverride {
  const override = catalog[id] || STUDIO_CHARACTER_THEMES[id]
  const accent = override?.accent || dataAccent(recordFor(id, records)) || DEFAULT_THEME.accent
  return {
    accent,
    aura: override?.aura || `color-mix(in srgb, ${accent} 22%, transparent)`,
    auraSecondary: override?.auraSecondary || `color-mix(in srgb, ${accent} 14%, transparent)`,
  }
}

/** CSS custom properties for the .pb host; derived values stay in CSS syntax. */
export function characterThemeStyle(id: string, records: readonly CharacterThemeRecord[] = [], catalog: CharacterThemeCatalog = STUDIO_CHARACTER_THEMES): CSSProperties {
  const theme = resolveCharacterTheme(id, records, catalog)
  return {
    '--character-accent': theme.accent,
    '--character-accent-hover': `color-mix(in srgb, ${theme.accent} 75%, white)`,
    '--character-soft': `color-mix(in srgb, ${theme.accent} 16%, transparent)`,
    '--character-glow': `color-mix(in srgb, ${theme.accent} 32%, transparent)`,
    '--character-aura': theme.aura || `color-mix(in srgb, ${theme.accent} 22%, transparent)`,
    '--character-aura-secondary': theme.auraSecondary || `color-mix(in srgb, ${theme.accent} 14%, transparent)`,
  } as CSSProperties
}

/** Atmosphere and shared navigation follow the active workspace character. */
export function applyCharacterAtmosphere(id: string, records: readonly CharacterThemeRecord[] = [], catalog: CharacterThemeCatalog = STUDIO_CHARACTER_THEMES): void {
  if (typeof document === 'undefined') return
  const theme = resolveCharacterTheme(id, records, catalog)
  const root = document.documentElement
  root.style.setProperty('--active-character-accent', theme.accent)
  root.style.setProperty('--character-aura', theme.aura || `color-mix(in srgb, ${theme.accent} 22%, transparent)`)
  root.style.setProperty('--character-aura-secondary', theme.auraSecondary || `color-mix(in srgb, ${theme.accent} 14%, transparent)`)
}

export function clearCharacterAtmosphere(): void {
  if (typeof document === 'undefined') return
  document.documentElement.style.removeProperty('--active-character-accent')
  document.documentElement.style.removeProperty('--character-aura')
  document.documentElement.style.removeProperty('--character-aura-secondary')
}

/**
 * 角色 → 粒子主题映射（2026-08-16）：
 * 角色场景库 / 角色档案 / 导演台的粒子场共用这一份「每个角色有自己的粒子轮廓
 * 与主色」的语义。优先级：角色级覆盖 → 作品级默认 → 按 id 稳定散列兜底，
 * 同一角色在任何页面拿到的主题一致，新增角色无需改代码即可获得稳定主题。
 */
export interface CharacterParticleTheme {
  shape: ParticleShapeId
  /** tone-2 粒子高亮色；消费方写入实例级 `--archive-blue` 覆盖。 */
  accent: string
  /** 背景光环主色；消费方可写入实例级 `--character-aura` 覆盖。 */
  aura: string
}

interface ThemeSeed {
  shape: ParticleShapeId
  /** 1-2 个品牌色，缺省由补全函数配对。 */
  colors?: [string] | [string, string]
}

/** 角色级覆盖：形状尽量贴合角色意象（雷电=spark、女仆萌系=heart、魔女之夜=moon…）。 */
const CHARACTER_SEEDS: Record<string, ThemeSeed> = {
  // 工作室角色
  // 工作室角色主色对齐 design-system.css 的全局角色令牌（2026-09-07 统一）：
  // nene→--nene-violet #b784f6、natsume→--natsume-amber #fbb040。
  nene: { shape: 'moon', colors: ['#b784f6', '#f4a6d7'] },
  natsume: { shape: 'lantern', colors: ['#fbb040', '#8b6258'] },
  // 热门角色
  rem_rezero: { shape: 'heart', colors: ['#5a96ff', '#d28cf0'] },
  emilia_rezero: { shape: 'spark', colors: ['#cdb4ff', '#e8f0ff'] },
  raiden_shogun: { shape: 'spark', colors: ['#9455ff', '#ebb94b'] },
  sakurajima_mai: { shape: 'moon', colors: ['#5a78f0', '#f0a0d2'] },
  tokisaki_kurumi: { shape: 'moon', colors: ['#dc1e3c', '#dcaa3c'] },
  frieren: { shape: 'spark', colors: ['#64d2f0', '#d2ebff'] },
  artoria_pendragon: { shape: 'frame', colors: ['#2d87ff', '#f5c84b'] },
  tohsaka_rin: { shape: 'spark', colors: ['#e0457a', '#64beff'] },
  illyasviel_von_einzbern: { shape: 'heart', colors: ['#ffb3d9', '#ffe9f4'] },
  misaka_mikoto: { shape: 'spark', colors: ['#ffa028', '#64beff'] },
  hatsune_miku: { shape: 'spark', colors: ['#39c5bb', '#a8f0ea'] },
  yuzuriha_inori: { shape: 'heart', colors: ['#ff73a0', '#78d2ff'] },
  yukinoshita_yukino: { shape: 'moon', colors: ['#a8c8ff', '#f0f4ff'] },
  elaina: { shape: 'moon', colors: ['#b39ddb', '#e6dcff'] },
  makima: { shape: 'frame', colors: ['#d9435f', '#e8b04b'] },
  roxy_migurdia: { shape: 'book', colors: ['#5b7bd6', '#a8c0f0'] },
  kitagawa_marin: { shape: 'heart', colors: ['#ff5c8a', '#ffd166'] },
  kisara_engage_kiss: { shape: 'heart', colors: ['#ff6fa5', '#ffb3c8'] },
  surtr_arknights: { shape: 'spark', colors: ['#ff5b45', '#ffb36b'] },
  kaltsit_arknights: { shape: 'frame', colors: ['#7fe3d2', '#cfeee6'] },
  chen_arknights: { shape: 'frame', colors: ['#ffd166', '#ff9a3d'] },
  eyjafjalla_arknights: { shape: 'mountain', colors: ['#ff7a3d', '#ffd0a3'] },
  lemuen_arknights: { shape: 'lantern', colors: ['#ffe9b0', '#d9c48a'] },
  dusk_arknights: { shape: 'book', colors: ['#8a7bff', '#cdb9ff'] },
  mudrock_arknights: { shape: 'mountain', colors: ['#b0937a', '#e3cdb8'] },
  // 新增与补全的全部热门角色专属粒子主题与契合意象
  gotoh_hitori: { shape: 'spark', colors: ['#f472b6', '#38bdf8'] }, // 波奇酱：粉色吉他火花 + 蓝方块
  ayanami_rei: { shape: 'moon', colors: ['#38bdf8', '#ef4444'] }, // 绫波丽：月下红眸 + 水蓝光晕
  asuka_langley: { shape: 'spark', colors: ['#ef4444', '#f59e0b'] }, // 明日香：二号机炽红 + 金黄火花
  furina: { shape: 'spark', colors: ['#38bdf8', '#818cf8'] }, // 芙宁娜：枫丹水浪华彩 + 歌剧院星芒
  hu_tao: { shape: 'lantern', colors: ['#f97316', '#ef4444'] }, // 胡桃：往生堂古风红灯笼 + 蝶火
  kafka: { shape: 'moon', colors: ['#c084fc', '#f43f5e'] }, // 卡芙卡：蛛网紫月 + 酒红晚宴
  hayase_yuuka: { shape: 'frame', colors: ['#3b82f6', '#60a5fa'] }, // 早濑优香：千禧年几何计算框 + 蓝光
  shiromi_iori: { shape: 'spark', colors: ['#ef4444', '#fb923c'] }, // 银镜伊织：歌黑娜风纪恶魔红火花
  texas_arknights: { shape: 'frame', colors: ['#60a5fa', '#f59e0b'] }, // 德克萨斯：企鹅物流剑阵框 + 金雨
  lappland_arknights: { shape: 'moon', colors: ['#e2e8f0', '#38bdf8'] }, // 拉普兰德：狂月苍狼 + 苍蓝电弧
  viviana_arknights: { shape: 'lantern', colors: ['#fbbf24', '#fef08a'] }, // 薇薇安娜：金鹿微光烛火 + 影蛾金灯
  // 历史批次存量补全
  yvonne_arknights: { shape: 'spark', colors: ['#38bdf8', '#f59e0b'] }, // 伊冯：终末地工业科技火花
  morgan_le_fay_fate: { shape: 'moon', colors: ['#818cf8', '#c084fc'] }, // 摩根：妖精国女王冷月
  mash_kyrielight: { shape: 'frame', colors: ['#f472b6', '#a78bfa'] }, // 玛修：学妹十字盾牌之框
  eris_greyrat: { shape: 'spark', colors: ['#ef4444', '#f97316'] }, // 艾莉丝：狂犬剑王赤红烈火
  hoshino_ai: { shape: 'heart', colors: ['#ec4899', '#f43f5e'] }, // 星野爱：偶像究极爱心之眼
  kurokawa_akane: { shape: 'moon', colors: ['#6366f1', '#38bdf8'] }, // 黑川茜：深蓝舞台月影
  mikasa_ackerman: { shape: 'frame', colors: ['#64748b', '#ef4444'] }, // 三笠：调查兵团围巾与钢刃之框
  krista_lenz: { shape: 'lantern', colors: ['#fbbf24', '#fef08a'] }, // 希斯特里亚：王族加冕金灯圣辉
}

/** 作品级默认：同作品新角色先拿到贴合作品气质的形状。 */
const FRANCHISE_SEEDS: Record<string, ThemeSeed> = {
  'Arknights': { shape: 'mountain', colors: ['#8fd3c7', '#cfeee6'] },
  'Re:Zero': { shape: 'heart', colors: ['#5a96ff', '#d28cf0'] },
  'Fate': { shape: 'frame', colors: ['#ffd76a', '#f5c84b'] },
  'Fate/stay night': { shape: 'frame', colors: ['#ffd76a', '#f5c84b'] },
  'Genshin Impact': { shape: 'spark', colors: ['#9455ff', '#ebb94b'] },
}

const FALLBACK_SHAPES: ParticleShapeId[] = ['atelier', 'heart', 'cup', 'moon', 'book', 'mountain', 'lantern', 'frame', 'spark']
const FALLBACK_ACCENTS = ['#8fb7ff', '#f4a6d7', '#7fe3d2', '#ffd166', '#c9a0ff', '#ff9a8d', '#a8e6c9', '#ffb3d9']

function hashString(value: string): number {
  let hash = 5381
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 33) ^ value.charCodeAt(index)
  }
  return hash >>> 0
}

function completeTheme(id: string, seed: ThemeSeed): CharacterParticleTheme {
  const hash = hashString(id)
  const colors = seed.colors ?? []
  const accent = colors[0] ?? FALLBACK_ACCENTS[hash % FALLBACK_ACCENTS.length]
  const aura = colors[1] ?? FALLBACK_ACCENTS[(hash >>> 3) % FALLBACK_ACCENTS.length]
  return { shape: seed.shape, accent, aura }
}

export function characterParticleTheme(id: string, franchise?: string): CharacterParticleTheme {
  if (!id) {
    return { shape: FALLBACK_SHAPES[0], accent: FALLBACK_ACCENTS[0], aura: FALLBACK_ACCENTS[1] }
  }
  const characterSeed = CHARACTER_SEEDS[id]
  if (characterSeed) return completeTheme(id, characterSeed)
  const franchiseSeed = franchise ? FRANCHISE_SEEDS[franchise] : undefined
  if (franchiseSeed) return completeTheme(id, franchiseSeed)
  return completeTheme(id, { shape: FALLBACK_SHAPES[hashString(id) % FALLBACK_SHAPES.length] })
}
