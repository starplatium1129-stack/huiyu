export type DirectorImageEngine = 'anima' | 'krea2' | 'qwen' | 'moss'
export type DirectorAction = 'draw' | 'video' | 'voice'
export interface DirectorEntity { id: string; label: string; aliases?: readonly string[] }
export interface DirectorCharacter extends DirectorEntity { loraId?: string }
export interface DirectorOutfit extends DirectorEntity { characterId?: string }
export interface DirectorDirectory {
  characters: readonly DirectorCharacter[]
  scenes: readonly DirectorEntity[]
  outfits: readonly DirectorOutfit[]
  currentCharacterId?: string
}

export interface DirectorPlan {
  instruction: string
  characterId: string | null
  loraId: string | null
  sceneId: string | null
  outfitId: string | null
  engine: DirectorImageEngine
  shots: number
  speech: string
  actions: DirectorAction[]
}

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('zh-CN').trim()
const ENGINE_BY_FORM: ReadonlyArray<readonly [RegExp, DirectorImageEngine]> = [
  [/\bmoss\b/i, 'moss'],
  [/\bkrea\s*2?\b/i, 'krea2'],
  [/\bqwen\b|千问/i, 'qwen'],
  [/\banima\b/i, 'anima'],
]
const ACTION_WORDS: ReadonlyArray<readonly [RegExp, DirectorAction]> = [
  [/出图|生图|画(?:一|两|二|三|四|五|六|个|幅|张|出|成)|画一张|绘(?:制|图|画)|插画|\bcg\b|\bdraw\b|\bimage\b/iu, 'draw'],
  [/分镜|短片|视频|\bstoryboard\b|\bvideo\b/iu, 'video'],
  [/配音|语音|朗读|念(?:一段|一下)|旁白|\bvoice\b|\bnarrat(?:e|ion)\b/iu, 'voice'],
]
const CHINESE_NUMBERS: Readonly<Record<string, number>> = { 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10 }
const MAX_INSTRUCTION = 1600
const MAX_SHOTS = 8

function uniqueMatch<T extends DirectorEntity>(text: string, input: readonly T[]): T | undefined {
  let best = 1
  const matched = new Map<string, T>()
  for (const entity of input) {
    for (const raw of [entity.label, ...entity.aliases ?? [], entity.id]) {
      const candidate = normalize(raw)
      if (candidate.length < best || !candidate || !text.includes(candidate)) continue
      if (candidate.length > best) { matched.clear(); best = candidate.length }
      matched.set(entity.id, entity)
    }
  }
  // Disambiguation belongs in the confirmation card, never in implicit execution.
  return matched.size === 1 ? matched.values().next().value : undefined
}

export function parseDirectorIntent(instruction: string, directory: DirectorDirectory): DirectorPlan {
  const cleaned = instruction.trim()
  if (!cleaned || cleaned.length > MAX_INSTRUCTION) throw new Error('导演指令需要 1–1600 个字符')
  const text = normalize(cleaned)
  let character = uniqueMatch(text, directory.characters)
  if (!character && /当前角色|这个角色|\bcurrent character\b/i.test(text)) {
    character = directory.characters.find(item => item.id === directory.currentCharacterId)
  }
  const outfit = uniqueMatch(text, directory.outfits.filter(item => !item.characterId || !character || item.characterId === character.id))
  const scene = uniqueMatch(text, directory.scenes)
  const engine = ENGINE_BY_FORM.find(([pattern]) => pattern.test(text))?.[1] ?? 'anima'
  const actions = ACTION_WORDS.filter(([pattern]) => pattern.test(text)).map(([, action]) => action)
  if (!actions.length) throw new Error('没找到动作。可以试试“画一张插画”“做成分镜短片”或“配音”。')
  const rawShots = text.match(/(\d{1,2}|[一二两三四五六七八九十])\s*(?:个\s*)?(?:镜头|镜分镜|分镜|shots?\b)/u)?.[1]
  let shots = rawShots ? (CHINESE_NUMBERS[rawShots] ?? Number(rawShots)) : 3
  if (!Number.isInteger(shots)) shots = 3
  shots = Math.max(1, Math.min(MAX_SHOTS, shots))
  const dialogue = cleaned.match(/[「“]([^」”]+)[」”]/u)?.[1]
    ?? cleaned.match(/(?:配音|朗读|旁白|语音)\s*[:：]\s*(.+)$/u)?.[1]
  return {
    instruction: cleaned, characterId: character?.id ?? null, loraId: character?.loraId ?? null,
    sceneId: scene?.id ?? null, outfitId: outfit?.id ?? null, engine, shots, actions,
    speech: actions.includes('voice') ? (dialogue?.trim().slice(0, 1000) || '') : '',
  }
}

export function validateDirectorPlan(plan: DirectorPlan, directory: DirectorDirectory): void {
  if (!plan.instruction.trim() || !plan.actions.length || new Set(plan.actions).size !== plan.actions.length
    || plan.actions.some(action => !['draw', 'video', 'voice'].includes(action))) throw new Error('请保留至少一个有效步骤')
  if (plan.instruction.length > MAX_INSTRUCTION) throw new Error('导演指令过长')
  if (plan.characterId && !directory.characters.some(item => item.id === plan.characterId)) throw new Error('角色已不在当前目录中')
  if (plan.sceneId && !directory.scenes.some(item => item.id === plan.sceneId)) throw new Error('场景已不在当前目录中')
  if (plan.outfitId && !directory.outfits.some(item =>
    item.id === plan.outfitId && (!item.characterId || item.characterId === plan.characterId),
  )) throw new Error('请选择匹配角色的服装')
  if (plan.loraId && !directory.characters.some(item => item.id === plan.characterId && item.loraId === plan.loraId)) {
    throw new Error('角色 LoRA 已不在当前目录中')
  }
  if (!ENGINE_BY_FORM.some(([, id]) => id === plan.engine)) throw new Error('绘图引擎无效')
  if (plan.actions.includes('video') && (!Number.isInteger(plan.shots) || plan.shots < 1 || plan.shots > MAX_SHOTS)) {
    throw new Error(`短片镜头数须为 1–${MAX_SHOTS}`)
  }
  if (plan.actions.includes('voice') && (!plan.speech.trim() || plan.speech.length > 1000)) {
    throw new Error('请补上 1–1000 字的配音台词')
  }
}
