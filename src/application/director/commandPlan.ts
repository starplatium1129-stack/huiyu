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
  requiresVoiceChoice?: boolean
  actions: DirectorAction[]
}

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('zh-CN').trim()
const ENGINE_BY_FORM: ReadonlyArray<readonly [RegExp, DirectorImageEngine]> = [
  [/\bmoss\b/i, 'moss'],
  [/\bkrea\s*2?\b/i, 'krea2'],
  [/\bqwen\b|千问/i, 'qwen'],
  [/\banima\b/i, 'anima'],
]
const VOICE_ACTION = /配音|语音|朗读|念(?:一段|一下)|旁白|\bvoice\b|\bnarrat(?:e|ion)\b/iu
// A quoted line can have more instructions after it. After a bare colon,
// the rest of the final line is the script, as in the original editor.
const SPOKEN_TEXT = new RegExp(
  '(' + VOICE_ACTION.source + ')\\s*(?:(?:[:：]\\s*)?(「[^」]*」|“[^”]*”|『[^』]*』|"[^"]*")|[:：]\\s*(.+)$)', 'giu',
)
const ACTION_WORDS: ReadonlyArray<readonly [RegExp, DirectorAction]> = [
  [/出图|生图|画(?:一|两|二|三|四|五|六|个|幅|张|出|成)|画一张|绘(?:制|图|画)|插画|\bcg\b|\bdraw\b|\bimage\b/iu, 'draw'],
  [/分镜|短片|视频|\bstoryboard\b|\bvideo\b/iu, 'video'],
  [VOICE_ACTION, 'voice'],
]
const CHINESE_NUMBERS: Readonly<Record<string, number>> = { 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10 }
const MAX_INSTRUCTION = 1600
const MAX_SHOTS = 8

interface Mention { id: string; name: string }

function uniqueMatch<T extends DirectorEntity>(text: string, input: readonly T[], mentions?: Mention[]): T | undefined {
  let best = 1
  const matched = new Map<string, T>()
  for (const entity of input) {
    for (const raw of [entity.label, ...entity.aliases ?? [], entity.id]) {
      const candidate = normalize(raw)
      if (!candidate || !text.includes(candidate)) continue
      mentions?.push({ id: entity.id, name: candidate })
      if (candidate.length < best) continue
      if (candidate.length > best) { matched.clear(); best = candidate.length }
      matched.set(entity.id, entity)
    }
  }
  // Disambiguation belongs in the confirmation card, never in implicit execution.
  return matched.size === 1 ? matched.values().next().value : undefined
}

function requiresVoiceChoice(text: string, character: DirectorCharacter | undefined, mentions: readonly Mention[]) {
  // Tied aliases stay unresolved even after the user edits the visual subject.
  if (!character) return mentions.length > 0
  // A full name can contain someone else's alias (四季夏目 / 夏目).
  // Only a separate mention should stop the voice following the visual role.
  const rest = text.replaceAll(normalize(character.label), ' ')
  return mentions.some(({ id, name }) => {
    if (id === character.id) return false
    // Single-character aliases also occur in ordinary words (樱 in 樱花).
    if (name.length === 1) return rest.includes(name + '配音') || rest.includes('让' + name) || rest.includes('由' + name)
    return rest.includes(name)
  })
}

export function parseDirectorIntent(instruction: string, directory: DirectorDirectory): DirectorPlan {
  const cleaned = instruction.trim()
  if (!cleaned || cleaned.length > MAX_INSTRUCTION) throw new Error('导演指令需要 1–1600 个字符')
  // Literal speech can name other characters, scenes and actions. Match only
  // the command around it; keep the original text for review and synthesis.
  let dialogue: string | undefined
  const command = cleaned.replace(SPOKEN_TEXT, (_, action: string, quoted?: string, plain?: string) => {
    dialogue ??= quoted?.slice(1, -1) ?? plain
    return action + ' '
  })
  dialogue ??= cleaned.match(/[「“]([^」”]+)[」”]/u)?.[1]
  const text = normalize(command)
  const mentions: Mention[] = []
  let character = uniqueMatch(text, directory.characters, mentions)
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
  return {
    instruction: cleaned, characterId: character?.id ?? null, loraId: character?.loraId ?? null,
    sceneId: scene?.id ?? null, outfitId: outfit?.id ?? null, engine, shots, actions,
    ...(actions.includes('voice') && requiresVoiceChoice(text, character, mentions) ? { requiresVoiceChoice: true } : {}),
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
