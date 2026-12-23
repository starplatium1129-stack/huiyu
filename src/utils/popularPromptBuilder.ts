import type { PopularCharacter, PopularOutfit } from '../types/character'
import type { SceneBlueprint } from '../types/scene'
import type { DirectorControlSources } from '../types/prompt'
import { createPromptPlan, renderPromptPlan, type PromptCompilerInput, type PromptPlan } from './promptCompiler.ts'
import {
  assembleNegative,
  BAREFOOT_TOKENS,
  isManualR18Tags,
  mutualGroupWithCategory,
  profileRatingTag,
  SHOE_TOKENS,
  type ModelProfile,
} from './promptPolicy.ts'
import { KREA_STYLE_RECIPES, resolveStyleRecipe, type ResolvedStyle } from '../config/kreaStyleRecipes.ts'
import { normalizeProseKey } from './promptPhraseTables.ts'
import { compositionNegative, compositionTokens } from './blueprintComposition.ts'
import {
  cameraTokensFromText, mergeCameraControls, inferBlueprintLighting, withoutReplacedPose,
} from './promptDirection.ts'
import { tagKey } from './animaPromptOrder.ts'
import { inferBlueprintDecisions } from './popularScenePresentation.ts'
import { isManualDirectorValue } from './promptPrimitives.ts'
import { SHOT, LIGHTING, COMPOSITION } from '../config/promptConstants.ts'
import {
  isGarmentToken, isOutfitToken, standaloneIdentityTokens, standaloneIdentityProse,
  isWardrobeContextTag, wardrobeProse, wardrobeTokens,
} from './wardrobeContent.ts'
import { renderMossDrawingPrompt } from './mossPrompt.ts'
import { sceneProseWithChangedOutfit } from './outfitReplacement.ts'
import type { InterrogateAssistLayout } from '../types/generation.ts'

// ── Prompt 组装（唯一渲染层 = createPromptPlan + renderPromptPlan） ─────────

export interface PopularPromptOptions {
  character: PopularCharacter
  outfit: PopularOutfit
  blueprint: SceneBlueprint | null
  engine: 'anima' | 'krea2' | 'moss'
  profile?: ModelProfile | null
  manual?: string[]
  emotion?: string[]
  shot?: string | null
  lighting?: string | null
  palette?: string[]
  composition?: string | null
  directorSources?: DirectorControlSources
  /** 用户补充的画面描述；只追加，不得替换角色服装。 */
  visualDescription?: string
  backgroundProse?: string
  referenceLayout?: InterrogateAssistLayout | null
  negativeCustom?: string
  /** Model-specific style recipe; omitted values inherit the blueprint's recipe. */
  style?: ResolvedStyle | null
  artistTags?: string[]
  artistProse?: string
  /**
   * 反推顶替的服装词条（2026-08-29）。非空时**整体替换** outfit.tokens 与
   * outfit.prose —— 只换 tag 不换散文是无效的：那句 "She wears 校服..." 仍在，
   * 参考图的泳装压不过（实测主因）。可一键清空恢复角色默认服装。
   */
  outfitOverride?: ReadonlyArray<string> | null
  outfitOverrideProse?: string
  /**
   * Whether the user selected this outfit, including an explicit default outfit.
   *
   * 基础提示词对标 studio（宁宁/夏目）：它们无场景时 `characterControlTokens`
   * 返回空，只留人物基本特征。故 popular 在无蓝图且服装仍是默认时**不注入服装**，
   * 让反推词条与手动词条自由生效；用户主动挑了任意一套服装才注入。
   */
  outfitExplicit?: boolean
  /** 词条池 Mature 分类键集（tags.json cat==='Mature'，调用方派生）。
   *  manual 命中 Mature 词条时评级联动升 R18（与 studio isManualR18Tags 同一契约，
   *  2026-08-29 随机灵感开放热门角色引入：否则抽中 Mature 词仍被负面压制）。 */
  matureTokens?: ReadonlySet<string>
}

interface PopularPromptResult {
  plan: PromptPlan
  prompt: string
  negative: string
  adult: boolean
}

const twoShotFraming = /\b(?:two shot|couple proximity framing|both (?:people|subjects|characters|figures) (?:are )?(?:visible|in the (?:same )?(?:shot|frame)))\b|(?:两人|双人|二人)(?:同框|一起入镜|同时入镜|在同一画面)/i
const singleSubjectFraming = /\b(?:pov|first person|point of view|solo|(?:single|only one) (?:subject|person|character|figure)|no (?:other|second) (?:person|people|subject|character|figure)|alone in (?:the )?frame|subject on the (?:left|right) side of the image)\b|第一人称|主观(?:镜头|视角)|单人(?:镜头|构图|入镜|特写)/i
const partialSubjectFraming = /\b(?:crop(?:ped)? (?:out|to|body|face|figure|shot|view)|cropped(?=\s*(?:[,.;\n]|$))|(?:out of|outside) (?:the )?frame|off ?(?:screen|camera)|only part of|(?:face|hand|feet) (?:focus|only)|close up of (?:her|his|their|the) (?:face|hands?|eyes?|feet))\b|不入镜|画外|局部特写/i

function hasMossTwoShot(blueprint: SceneBlueprint, manual: string[], description: string): boolean {
  if (blueprint.compositionIntent === 'single' || blueprint.compositionIntent === 'triptych') return false
  const source = [blueprint.camera, blueprint.promptProse || blueprint.animaCaption, ...blueprint.promptTokens,
    ...(blueprint.adult ? [blueprint.nsfwProse, ...(blueprint.nsfwTokens ?? [])] : [])].join('\n').replace(/[_-]+/g, ' ')
  const framing = [source, ...manual, description].join('\n').replace(/[_-]+/g, ' ')
  if (singleSubjectFraming.test(framing) || partialSubjectFraming.test(framing)) return false
  if (cameraTokensFromText([...manual, description].join(', ')).length) return false
  const clauses = /[,.;，。；\n]/
  const deniesFraming = /\b(?:no|not|without|avoid|omit|exclude|don't)\b|不要|不需要|避免/i
  if (framing.split(clauses).some(clause => twoShotFraming.test(clause) && deniesFraming.test(clause))) return false
  return source.split(clauses).some(clause => twoShotFraming.test(clause))
}

const NENE_NATSUME_POLLUTION = /(?:ayachi_nene|shiki_natsume|nene_r18|natsume_r18)/i
const NENE_NATSUME_PREFIX = /^(?:nene_|natsume_)[a-z0-9_]+$/i

/** 专家模式手动词条净化：热门角色场景不得出现宁宁/夏目 LoRA 控制词。 */
function sanitizePopularManual(tags: string[]): string[] {
  return tags.filter(tag => !NENE_NATSUME_POLLUTION.test(tag) && !NENE_NATSUME_PREFIX.test(tag))
}

const STUDIO_NAME_RE = /(?:ayachi_nene|shiki_natsume)/i
const STUDIO_PREFIX_RE = /(?:^|[^a-z0-9_])(?:nene|natsume)_[a-z0-9_]+/i

/** 扫描一段文本是否泄漏宁宁/夏目 LoRA 锚点；返回泄漏描述，无则空数组。 */
export function scanStudioTokenLeaks(text: string): string[] {
  const leaks: string[] = []
  if (STUDIO_NAME_RE.test(text)) leaks.push('studio character name')
  if (STUDIO_PREFIX_RE.test(text)) leaks.push('studio control prefix')
  return leaks
}

/**
 * 角色数据全字段污染扫描：identityTokens/exactTokens/identityProse/aliases/
 * exactPrefixes 以及每个 outfit 的 prose+tokens，统一在此判定，供内容契约
 * 校验与单测共用，避免两处各自维护一套正则漂移。
 * 2026-08-29 扩展：identityTokens 与 outfit tokens 额外扫环境词（地点/季节/
 * 时段），守住「干净人物提示词」——不选场景时角色词条不得自带环境。
 */
export function scanCharacterPollution(character: PopularCharacter): string[] {
  const leaks: string[] = []
  const textSources: Array<[string, string]> = [
    ['identityProse', character.identityProse],
    ['aliases', (character.aliases || []).join(', ')],
    ['exactPrefixes', (character.exactPrefixes || []).join(', ')],
    ['identityTokens', (character.identityTokens || []).join(', ')],
    ['exactTokens', (character.exactTokens || []).join(', ')],
  ]
  for (const [field, text] of textSources) {
    scanStudioTokenLeaks(text).forEach(leak => leaks.push(`${character.id}.${field}: ${leak}`))
  }
  character.identityTokens.filter(isWardrobeContextTag).forEach(token => {
    leaks.push(`${character.id}.identityTokens: environment token "${token}"`)
  })
  character.outfits.forEach(outfit => {
    scanStudioTokenLeaks(`${outfit.prose} ${outfit.tokens.join(' ')}`).forEach(leak => {
      leaks.push(`${character.id}.outfit.${outfit.id}: ${leak}`)
    })
    outfit.tokens.filter(isWardrobeContextTag).forEach(token => {
      leaks.push(`${character.id}.outfit.${outfit.id}: environment token "${token}"`)
    })
  })
  return leaks
}

function identityWithoutOutfit(prose: string): string {
  // 剥离句尾的服装描述（", wearing X." / ", dressed in X."），供 Krea 自然语言路径使用。
  return prose
    .replace(/,\s*(?:wearing|dressed in)\b[^.]*\.?$/i, '.')
    .replace(/\s+/g, ' ')
    .trim()
}

const ADULT_IDENTITY_EXCLUDE_RE =
  /^(?:child|children|loli|underage|minor|young_girl|schoolgirl|student|teenager|middle_school_student|junior_high_student|high_school_student)$/

/**
 * 剥离身份散文里的服装描写（2026-08-29）。
 *
 * 既有的 `identityWithoutOutfit` 只剥**句尾** ", wearing X."；但 48 个角色里有 17 个
 * 的服装描写在**句中**（"…emerald eyes, wearing a white lab coat over…"），剥不掉。
 * 不选场景时，这段描写等于硬塞一套衣服给用户，挤掉自主添加词条的空间（对标
 * studio：宁宁/夏目不选场景时没有任何服装注入，服装由场景或用户自己给）。
 * 实测 17 个命中角色里 16 个剥得干净，仅 kyouyama_kazusa 的 "and black tights"
 * 属并列结构残留（影响小，不再加规则以免误伤）。
 */
function proseWithoutOutfit(prose: string): string {
  let out = String(prose || '')
  // ", wearing X …" / ", dressed in X …" 从句（句中、句尾皆可），删到句号或分号前
  out = out.replace(/,\s*(?:wearing|dressed in)\b[^.;]*/gi, '')
  out = out.replace(/;\s*(?:wearing|dressed in)\b[^.;]*/gi, '')
  // 清理：悬空逗号、标点前空白、重复空格、以连接词收尾
  out = out.replace(/,\s*(?=[,.;])/g, '')
  out = out.replace(/[,\s]+(?=[.;])/g, '')
  out = out.replace(/\s+/g, ' ')
  out = out.replace(/\b(?:with|and|over|in)\s*\.\s*$/i, '.')
  return out.trim()
}

const GENERIC_STYLE_LEAD_RE = /^(?:an?\s+)?(?:exquisite|high-craft|intricate|polished|vibrant|warm,\s*luminous|refined|mature)\s+(?:modern\s+)?(?:2d\s+)?(?:mature\s+)?(?:japanese\s+)?(?:anime|light novel|visual novel)/i

const ADULT_WARDROBE_STATE_RE = /(?:^|_)(?:nude|naked|unclothed|topless|bottomless|undressed|no_clothes|no_panties|no_bra|bare_breasts?|nipples?|pussy|open_clothes|clothes_lift|shirt_lift|skirt_lift|dress_lift|panties_aside|bodysuit_aside|zipper_down|unbuttoned|unzipped)(?:_|$)/i

/** Only suppress a blueprint's bound outfit when its adult fields actually own clothing or nudity. */
function blueprintDeclaresAdultWardrobe(blueprint: SceneBlueprint | null): boolean {
  if (!blueprint?.adult) return false
  if (String(blueprint.nsfwProse || '').trim()) return true
  return (blueprint.nsfwTokens || []).some(token => {
    const key = normalizeProseKey(token)
    return isGarmentToken(key) || isOutfitToken(token) || ADULT_WARDROBE_STATE_RE.test(key)
  })
}

export function buildPopularPromptPlan(options: PopularPromptOptions): PopularPromptResult {
  const { character, outfit, blueprint, engine } = options
  const profile = engine === 'moss' ? null : options.profile ?? null
  const style = engine === 'moss' ? null : options.style === undefined && blueprint
    ? resolveStyleRecipe(KREA_STYLE_RECIPES, engine, blueprint, null) : options.style
  // A picked recipe complements the artist; automatic generic prose would compete with the artist's optical description.
  const styleLead = style && (options.style || !options.artistProse?.trim() || !GENERIC_STYLE_LEAD_RE.test(style.lead)) ? style.lead : ''
  const adult = Boolean(blueprint?.adult || style?.adult)

  const manual = sanitizePopularManual(options.manual || [])
  // 反推顶替的服装（非空即整体替换 outfit.tokens 与 outfit.prose）
  const overrideTokens = options.outfitOverride ? wardrobeTokens(options.outfitOverride) : null
  const overridden = overrideTokens?.length ? overrideTokens : null
  const outfitTokens = overridden ?? wardrobeTokens(outfit.tokens)
  const sourceOutfit = character.outfits.find(item => item.id === blueprint?.outfitId)
    ?? character.outfits.find(item => item.default) ?? character.outfits[0]
  // Adult blueprints own their clothing via nsfwTokens/nsfwProse unless the user
  // explicitly changes it; if neither declares a wardrobe or nudity state, keep
  // the blueprint's bound outfit so the character is not left without clothing.
  const adultOutfitOverride = adult && Boolean(overridden
    || (options.outfitExplicit && blueprint && sourceOutfit && sourceOutfit.id !== outfit.id))
  const suppressBlueprintOutfit = Boolean(
    adult && !adultOutfitOverride
    && ((engine === 'krea2' && style?.adult) || blueprintDeclaresAdultWardrobe(blueprint)),
  )
  // 服装是否参与注入（2026-08-29 基础提示词瘦身，对标 studio 的「场景驱动」）：
  //   1) 反推顶替 → 一定注入（参考图服装必须出来）
  //   2) 有蓝图/场景 → 注入（用户已选中某个具体场面）
  //   3) 用户显式挑了某套服装 → 注入（尊重明确选择）
  //   4) 否则（无场景 + 仍是默认服装）→ 不注入，只留人物基本特征
  const outfitActive = Boolean(overridden) || Boolean(blueprint) || options.outfitExplicit === true
  // 手动和参考服装的 Mature 词条共同联动分级与负向，不参与访问控制。
  const manualR18 = isManualR18Tags([...manual, ...(overridden ?? [])], options.matureTokens)
  const outfitAppearance = outfitActive && !suppressBlueprintOutfit && !overridden ? outfit : null
  const outfitIdentity = wardrobeTokens(outfitAppearance?.identityTokensOverride ?? [])
  const identitySource = blueprint?.identityTokensOverride?.length ? blueprint.identityTokensOverride
    : outfitIdentity.length ? outfitIdentity : character.identityTokens
  const identityProse = blueprint?.identityProseOverride
    || wardrobeProse(outfitAppearance?.identityProseOverride) || character.identityProse
  const ratingLevel = (adult || manualR18) ? 'R18' : 'ALL'
  const inherited = inferBlueprintDecisions(blueprint)
  const cameraSource = isManualDirectorValue(options.directorSources, 'shot', options.shot, inherited.shot) ? 'manual' : 'scene'
  const lightingSource = isManualDirectorValue(options.directorSources, 'lighting', options.lighting, inherited.lighting) ? 'manual' : 'scene'
  const shotToken = SHOT.find(item => item.id === options.shot)?.prompt || ''
  const cameraTokens = mergeCameraControls(
    shotToken ? [shotToken] : [],
    cameraTokensFromText(blueprint?.camera),
    cameraSource === 'scene',
  )
  const lightingToken = LIGHTING.find(item => item.id === options.lighting)?.prompt || ''
  const lightingTokens = lightingToken ? [lightingToken] : []
  const authoredLighting = blueprint ? inferBlueprintLighting(blueprint) ?? blueprint.lighting : undefined
  const compositionToken = COMPOSITION.find(item => item.id === options.composition)?.prompt || ''
  // Character DNA 锁 avoid（v2）：从常驻身份锚定流过滤易失真元素（如 C.C. 印记、
  // 花火面具、式和服类死绑回归）。只过滤 identity 标签流；场景蓝图按需使用不受限。
  const dnaAvoid = new Set((character.dnaLock?.avoid || []).map(key => normalizeProseKey(key)))

  // 用户描述是额外画面指令，服装由独立字段稳定保留。
  const userVisual = String(options.visualDescription || '').trim()
  const mossTwoShot = engine === 'moss' && blueprint && cameraSource === 'scene'
    && options.shot !== 'pov' && hasMossTwoShot(blueprint, [...manual, compositionToken], userVisual)
  // An old blueprint may describe a two-shot without explicitly specifying its subject count.
  const compositionSource = mossTwoShot && blueprint && !blueprint.compositionIntent
    ? { ...blueprint, compositionIntent: 'group' as const } : blueprint
  const nsfwProse = adult ? String(blueprint?.nsfwProse || '').trim() : ''
  const originalSceneProse = [
    // 成人场景：裸体叙述前置，避免被服装散文压过（Krea 2 自然语言模型对句首描述权重最高）。
    ...(nsfwProse ? [nsfwProse] : []),
    options.backgroundProse,
    mossTwoShot ? 'Both people are clearly visible together in the same shot.' : '',
    engine === 'moss' ? blueprint?.promptProse || blueprint?.animaCaption : blueprint?.promptProse,
  ].filter(Boolean).join(' ')

  const emotionTokens = options.emotion || []
  const subjectProse = !blueprint
    ? standaloneIdentityProse({ ...character, identityTokens: identitySource, identityProse })
    : adult
      ? identityWithoutOutfit(engine === 'moss' || overridden ? proseWithoutOutfit(identityProse) : identityProse)
      : (outfitActive
          ? (overridden || engine === 'moss' ? proseWithoutOutfit(identityProse) : identityWithoutOutfit(identityProse))
          : proseWithoutOutfit(identityProse))
  // An explicit wardrobe choice takes precedence over the scene's clothing.
  const outfitProse = (suppressBlueprintOutfit || !outfitActive)
    ? ''
    : wardrobeProse(overridden ? options.outfitOverrideProse : outfit.prose, outfitTokens)

  const manualPose = manual.map(mutualGroupWithCategory).find(h => h?.category === 'pose')
  const manualViewpoint = manual.map(mutualGroupWithCategory).find(h => h?.category === 'viewpoint')
  const stableIdentity = new Set([...character.exactTokens, ...identitySource.filter(token =>
    !isGarmentToken(normalizeProseKey(token)) && mutualGroupWithCategory(token)?.category !== 'outfit')].map(normalizeProseKey))
  const outfitChanged = Boolean(outfitActive && !suppressBlueprintOutfit
    && sourceOutfit && (overridden || sourceOutfit.id !== outfit.id))
  const replacedOutfit = outfitChanged && sourceOutfit
    ? new Set(wardrobeTokens(sourceOutfit.tokens).map(normalizeProseKey).filter(key => !stableIdentity.has(key)))
    : new Set<string>()
  const selectedOutfit = outfitTokens.map(normalizeProseKey)
  const selectedShoes = selectedOutfit.some(key => SHOE_TOKENS.has(key) || /(?:^|_)(?:boots|shoes|sneakers|heels|sandals|loafers|slippers)$/.test(key))
  const selectedBarefoot = selectedOutfit.some(key => BAREFOOT_TOKENS.has(key))
  const nakedState = new Set(['nude', 'naked', 'fully_nude', 'completely_nude', 'no_clothes', 'unclothed'])
  const selectedClothing = selectedOutfit.some(isGarmentToken) && !selectedOutfit.some(key => nakedState.has(key))
  const outfitSceneProse = outfitChanged && sourceOutfit
    ? sceneProseWithChangedOutfit(originalSceneProse, sourceOutfit, selectedClothing) : originalSceneProse
  const sceneProse = engine === 'moss' ? withoutReplacedPose(manual, outfitSceneProse, blueprint) : outfitSceneProse
  const replacedSceneOutfit = (token: string) => {
    if (isWardrobeContextTag(token)) return false
    const key = normalizeProseKey(token)
    if (replacedOutfit.has(key)) return true
    if (outfitChanged && isOutfitToken(token)) return true
    if (!replacedOutfit.size) return false
    return selectedShoes && BAREFOOT_TOKENS.has(key) || selectedBarefoot && SHOE_TOKENS.has(key)
      || adultOutfitOverride && selectedClothing && nakedState.has(key)
  }
  // 两种引擎共用蓝图的画面要素；手动姿态与换装优先于蓝图原词。
  const keepSceneToken = (token: string) => {
    if (replacedSceneOutfit(token)) return false
    const hit = mutualGroupWithCategory(token)
    if (manualPose && hit?.category === 'pose' && hit.group !== manualPose.group) return false
    if (manualViewpoint && hit?.category === 'viewpoint' && hit.group !== manualViewpoint.group) return false
    return true
  }
  const nsfwTokens = adult ? (blueprint?.nsfwTokens || []).filter(keepSceneToken) : []
  const sceneTokensFiltered = (blueprint?.promptTokens || []).filter(keepSceneToken)

  // 不选场景时，身份词里混入的服装一并去掉（数据遗留：不少角色把 pleated_skirt /
  // qipao / green_clothes / coat 等写进了 identityTokens，而它是无条件注入的，
  // 不过滤则瘦身对它们无效）。双保险：互斥族判定 + 普通衣物名单。
  const referenceIdentity = Boolean(overridden) && !suppressBlueprintOutfit
  const identityTokens = (!blueprint ? standaloneIdentityTokens(identitySource) : outfitActive && !referenceIdentity
    ? identitySource
    : identitySource.filter(token =>
        mutualGroupWithCategory(token)?.category !== 'outfit' && !isGarmentToken(token)))
    .filter(token => !replacedOutfit.has(normalizeProseKey(token)))
    .filter(token => !dnaAvoid.has(normalizeProseKey(token)))
    .filter(token => !adult || (!isGarmentToken(token)
      && !ADULT_IDENTITY_EXCLUDE_RE.test(String(token || '').trim().toLowerCase())))
  const exactIdentity = (!blueprint ? standaloneIdentityTokens(character.exactTokens) : character.exactTokens).filter(token => !referenceIdentity
    || (mutualGroupWithCategory(token)?.category !== 'outfit' && !isGarmentToken(token)))
  const characterTokens = [...(character.characterTokens || []), ...(blueprint?.characterTokens || [])]
  const identityTagKeys = new Set([...characterTokens, ...(character.copyrightTokens || [])].map(tagKey))
  // Older catalogs also marked ordinary character names as exact. Let Anima format those names
  // like other tags. Explicit model/LoRA spellings are still applied by the profile.
  const preserveTokens = engine === 'anima'
    ? exactIdentity.filter(token => !token.includes('_') || !identityTagKeys.has(tagKey(token)))
    : exactIdentity
  const sceneBarefoot = !outfitChanged && sceneTokensFiltered.some(token => BAREFOOT_TOKENS.has(normalizeProseKey(token)))
  const appliedOutfitTokens = sceneBarefoot
    ? outfitTokens.filter(token => {
        const key = normalizeProseKey(token)
        return !SHOE_TOKENS.has(key) && !/(?:^|_)(?:boots|shoes|sneakers|heels|sandals|loafers|slippers)$/.test(key)
      })
    : outfitTokens
  const exactControls = [...new Set([
    ...((suppressBlueprintOutfit || !outfitActive) ? [] : appliedOutfitTokens),
    ...exactIdentity,
    ...nsfwTokens,
  ])]
  // Resolve shared content once. Model projections below choose tags or prose;
  // Krea must not acquire every Anima identity/outfit token as a second description.
  const animaSceneSource = blueprint?.animaCaption
    ? [
        nsfwProse && !blueprint.animaCaption.includes(nsfwProse) ? nsfwProse : '',
        blueprint.animaCaption,
      ].filter(Boolean).join(' ')
    : ''
  const commonInput: PromptCompilerInput = {
    subjectProse, outfitProse,
    sceneProse: engine === 'anima' && animaSceneSource
      ? (outfitChanged && sourceOutfit ? sceneProseWithChangedOutfit(animaSceneSource, sourceOutfit, selectedClothing) : animaSceneSource)
      : sceneProse,
    characterTokens,
    copyrightTokens: character.copyrightTokens,
    emotion: emotionTokens,
    camera: cameraTokens,
    cameraSource,
    lighting: lightingTokens,
    lightingSource,
    authoredLighting,
    palette: options.palette,
    composition: compositionToken ? [compositionToken] : [],
    manual,
    visualDescription: userVisual,
  }
  const modelInput: PromptCompilerInput = engine === 'krea2'
    ? {
        scenePrompt: compositionTokens([...sceneTokensFiltered, ...nsfwTokens], blueprint).join(', '),
        style: styleLead ? [styleLead] : [],
        medium: style?.medium ?? '',
        artistProse: options.artistProse,
      }
    : {
        profile,
        identity: compositionTokens(identityTokens, compositionSource).join(', '),
        characterTokens: engine === 'moss' ? commonInput.characterTokens : [...commonInput.characterTokens!, ...exactIdentity],
        controls: compositionTokens(exactControls, compositionSource),
        artists: options.artistTags?.length ? options.artistTags : undefined,
        exactTokens: compositionTokens(preserveTokens, compositionSource),
        scenePrompt: compositionTokens(sceneTokensFiltered, compositionSource).join(', '),
        negative: engine === 'moss' ? compositionNegative((blueprint?.negativeTokens || []).join(', '), compositionSource)
          : (blueprint?.negativeTokens || []).join(', '),
        rating: profileRatingTag(profile, { rating: ratingLevel }) || (ratingLevel === 'R18' ? 'nsfw' : ''),
        style: engine === 'anima' && style?.sd ? style.sd.split(',').map(token => token.trim()).filter(Boolean) : [],
      }
  const plan = createPromptPlan({ ...commonInput, ...modelInput })
  if (engine === 'moss') {
    plan.mossLayout = {
      compositionIntent: compositionSource?.compositionIntent,
      ...(blueprint?.mossCharacterBox ? { characterBox: blueprint.mossCharacterBox } : {}),
      ...(blueprint?.mossObjects?.length ? { objects: blueprint.mossObjects } : {}),
      ...(options.referenceLayout ? { referenceLayout: { layout: options.referenceLayout, boundSubject: true, explicitOutfit: Boolean(options.outfitExplicit && !overridden) || Boolean(options.outfitOverrideProse) } } : {}),
    }
    const rendered = renderMossDrawingPrompt(plan, userVisual, '')
    return { plan, prompt: rendered.prompt, negative: rendered.negative, adult }
  }
  const rendered = renderPromptPlan(plan, engine, profile)
  if (engine === 'krea2') return { plan, prompt: rendered.prompt, negative: '', adult }
  // renderPromptPlan 对 anima 恒返回空 negative，但无 LoRA 工作流含负向 encode 节点，
  // 因此负向词由调用方下发：合并 profile 基础与本条明确排除项。
  const negative = assembleNegative(
    profile,
    {
      negative: (blueprint?.negativeTokens || []).join(', '),
      rating: ratingLevel,
    },
    'anima',
    { shot: options.shot, character: character.id, custom: options.negativeCustom },
  )
  const finalNegative = compositionNegative(negative, blueprint)
  return { plan, prompt: rendered.prompt, negative: finalNegative, adult }
}
