import { normalizeKey, splitBreaks, tokenize } from './promptPrimitives.ts'
import type { PromptPlan } from '../types/prompt'
import { LIGHTING } from '../config/promptConstants.ts'
import { sceneLighting } from './sceneInference.ts'
import { normalizeProseKey } from './promptPhraseTables.ts'
import { mutualGroupWithCategory } from './promptDiagnostics.ts'
import { compositionIntent } from './blueprintComposition.ts'

type CameraAxis = 'framing' | 'elevation' | 'direction'

const axes: Record<CameraAxis, ReadonlySet<string>> = {
  framing: new Set(['extreme_close_up', 'medium_close_up', 'close_up', 'close_up_detail', 'portrait_shot',
    'face_focus', 'upper_face', 'medium_shot', 'upper_body', 'cowboy_shot', 'waist_up',
    'half_body', 'bust', 'full_body', 'wide_shot', 'long_shot', 'establishing_shot']),
  elevation: new Set(['low_angle', 'from_below', 'high_angle', 'from_above',
    'eye_level', 'overhead_shot', 'bird\'s_eye_view']),
  direction: new Set(['side_view', 'from_side', 'profile', 'front_view', 'back_view', 'from_behind',
    'three_quarter_view']),
}

function cameraAxis(token: string): CameraAxis | undefined {
  const key = normalizeKey(token)
  if (/^(?:front|rear|back|side)_three_quarter_view$/.test(key)) return 'direction'
  return (Object.keys(axes) as CameraAxis[]).find(axis => axes[axis].has(key))
}

// Replace photographic phrases only, never turn actions such as "looking back" into camera directions.
const cameraPhrase = /\b(?:(?:extreme|medium)[ _-]close[ _-]up|close[ _-]up|(?:medium|cowboy|wide|long|establishing)[ _-]shot|(?:wide[ _-])?full[ _-]body(?:[ _-](?:view|shot))?|waist[ _-]up(?:[ _-]view)?|(?:low|high|dutch)[ _-]angle|overhead[ _-]shot|bird's[ _-]eye[ _-]view|(?:(?:front|rear|back|side)[ _-])?three[ _-]quarter[ _-]view|(?:side|front|back)[ _-]view|eye[ _-]level)\b/gi
const multipleFrames = /\b(?:triptych|diptych|(?:two|three|multiple)[ _-](?:horizontal[ _-])?panels)\b/i
// Spatial direction words (侧后方/后侧方/后方/侧方) only act as camera angles when not locating
// background props (e.g. "显出毯缘和侧后方床头灯", "与后方潮沟同框", "床头灯在侧后方").
// Framing and elevation terms are converted to space-padded English before these run, so trailing
// whitespace or punctuation still matches genuine camera cues such as "侧后方半身中景" and "主观后侧方特写".
const zhRearThreeQuarter = /(?:侧后|后侧)(?:景(?!物|色|观|象|点|致)|拍|身(?!后|影|旁|边|侧)|视角?)|(?<![与和及在]|位于|处在|处于|显出|露出|带出|背景|前景|人物|画面|身后|背后)(?:侧后|后侧)方?(?=$|[\s,，、。；;：:（）()\-—/]|(?:的)?(?:视角|角度|机位|镜头|构图|取景|切入|越过|主观|第一人称|拍(?=$|[\s,，、。；;：:（）()\-—/]|摄|下|出|到|捉)))/g
const zhBackView = /后视(?!镜)|(?<![侧与和及在]|位于|处在|处于|显出|露出|带出|背景|前景|人物|画面|身后|背后)后方(?=$|[\s,，、。；;：:（）()\-—/]|(?:的)?(?:视角|角度|机位|镜头|构图|取景|切入|越过|主观|第一人称|拍(?=$|[\s,，、。；;：:（）()\-—/]|摄|下|出|到|捉)))/g
const zhSideView = /(?<!肩)侧面(?!部)|侧向|(?<!后)侧景(?!物|色|观|象|点|致)|(?<!后)侧拍|(?<![后与和及在]|位于|处在|处于|显出|露出|带出|背景|前景|人物|画面|身后|背后)侧方(?=$|[\s,，、。；;：:（）()\-—/]|(?:的)?(?:视角|角度|机位|镜头|构图|取景|切入|越过|主观|第一人称|拍(?=$|[\s,，、。；;：:（）()\-—/]|摄|下|出|到|捉)))/g

export function hasCameraPhrase(prose: string): boolean { return new RegExp(cameraPhrase).test(prose) }

/** Read only the camera field: descriptive body poses elsewhere are not camera controls. */
export function cameraTokensFromText(text = ''): string[] {
  const normalized = text.toLowerCase().replace(/[_-]+/g, ' ')
    .replace(/medium closeup/g, 'medium close up')
    .replace(/\bwide medium shot\b/g, 'wide shot, medium shot')
    .replace(/\b(cowboy|medium|wide) (?:two|group) shot\b/g, '$1 shot')
    .replace(/medium[- ]full(?:[- ]frontal)?(?: dynamic)?(?: anime)?(?: tracking)? shot/g, m => `cowboy shot${m.includes('frontal') ? ', front view' : ''}`)
    .replace(/\bmedium[- ]portrait\b/g, 'medium shot')
    .replace(/\bmedium tracking shot\b/g, 'medium shot')
    .replace(/\bwide (?:cinematic|dynamic|anime|horizontal|ensemble)(?: sports| concert| pool)?(?: action)?(?: shot| landscape)?\b/g, 'wide shot')
    .replace(/\bpanoramic(?: beach)? shot\b/g, 'wide shot')
    .replace(/\bintimate (?:close shot|dramatic angle)\b/g, 'close-up')
    .replace(/\bdynamic[ -]angle\b/g, 'low angle')
    .replace(/\bfrontal(?: (?:shot|view))?\b/g, 'front view')
    .replace(/upper body to knees/g, 'cowboy shot').replace(/\b(?:upper|half) body\b/g, 'medium shot')
    .replace(/\bfull[ _-]shot\b/g, 'full body')
    .replace(/\brear angle\b/g, 'back view')
    .replace(/\b(front|rear|back|side) 3\/4(?: view)?/g, '$1 three quarter view')
    .replace(/\bthree quarter (front|rear|back|side)(?: view)?\b/g, '$1 three quarter view')
    .replace(/\b(front|rear|back|side) three quarter(?: view)?\b/g, '$1 three quarter view')
    .replace(/\b3\/4(?: dynamic)? perspective/g, 'three quarter view')
    .replace(/\b(low|high) three quarter angle/g, '$1 angle, three quarter view')
    .replace(/\b(low|high) dynamic angle/g, '$1 angle').replace(/\bside perspective\b/g, 'side view')
    .replace(/\bfrom below\b/g, 'low angle').replace(/\bfrom above\b/g, 'high angle')
    .replace(/\bfrom (?:the )?side\b/g, 'side view').replace(/\bfrom (?:the )?(?:back|behind)\b/g, 'back view')
    .replace(/\b(?:directly )?(?:overhead|top down)(?: (?:shot|view))?\b/g, 'overhead shot').replace(/\bside profile\b/g, 'side view')
    .replace(/全身(?:远景)?/g, ' full body ').replace(/远景/g, ' wide shot, full body ').replace(/全景|横幅(?:构图)?/g, ' wide shot, full body ').replace(/七分身/g, ' cowboy shot ')
    .replace(/三分之二(?:侧面|角度|视角)?/g, ' three quarter view ')
    .replace(/半身近景|中近景/g, ' medium close up ').replace(/半身特写/g, ' close up ')
    .replace(/半身(?:中景)?|中景/g, ' medium shot ').replace(/平视/g, ' eye level ')
    .replace(/局部特写|细节特写/g, ' extreme close up ').replace(/近景|特写/g, ' close up ')
    .replace(/俯视|俯拍|俯看|俯角|微俯(?:角)?/g, ' high angle ')
    .replace(/仰视|仰拍|仰看|仰角|微仰(?:角)?/g, ' low angle ')
    .replace(/低视角|低角度|低机位/g, ' low angle ')
    .replace(/高视角|高角度|高机位/g, ' high angle ')
    .replace(zhRearThreeQuarter, ' rear three quarter view ')
    .replace(zhBackView, ' back view ')
    .replace(zhSideView, ' side view ')
    .replace(/正面/g, ' front view ')
    .replace(/倾斜(?:电影感)?构图|荷兰角/g, ' dutch angle ')
    .replace(/镜面反射(?:构图)?/g, ' medium shot ')
    .replace(/广角/g, ' wide shot ')
  const phrases: string[] = normalized.match(cameraPhrase) || []
  if (/\bpov\b|\bfirst person\b|主观|第一人称/.test(normalized)) phrases.push('pov')
  const tokens = [...new Set(phrases.map(phrase => /full[ _-]body/i.test(phrase) ? 'full body'
    : /waist[ _-]up/i.test(phrase) ? 'waist up' : phrase))]
  return tokens.includes('overhead shot') ? tokens.filter(token => token !== 'high angle') : tokens
}

/** Inherited dropdown categories must not broaden authored full-body/cowboy framing. */
export function mergeCameraControls(selected: string[], authored: string[], inherited: boolean): string[] {
  if (!inherited) return [...selected, ...authored]
  const authoredAxes = new Set(authored.map(cameraAxis).filter(Boolean))
  return [...authored, ...selected.filter(token => !authoredAxes.has(cameraAxis(token)))]
}

/** Preserve independent crop/angle directions when a single director dimension changes. */
export function renderCameraProse(prose: string, controls: string[]): string {
  if (multipleFrames.test(prose)) return prose
  const chosen = new Map<CameraAxis, string>()
  for (const token of controls.flatMap(tokenize)) {
    const axis = cameraAxis(token)
    if (axis && !chosen.has(axis)) chosen.set(axis, normalizeKey(token).replace(/_/g, ' ')
      .replace(/close up/g, 'close-up').replace(/^from side$/, 'side view').replace(/^from behind$/, 'back view'))
  }
  const adjusted = prose.replace(cameraPhrase, phrase => {
    const axis = /full[ _-]body|waist[ _-]up/i.test(phrase) ? 'framing' : cameraAxis(phrase)
    return axis ? chosen.get(axis) ?? phrase : phrase
  })
  // This sentence-opening camera cue is distinct from a hand or light located above.
  const elevation = chosen.get('elevation')
    ?.replace(/from above|overhead shot|bird's eye view/, 'high angle').replace('from below', 'low angle')
  return adjusted.replace(/(^|[.!?]\s+)(?:seen |viewed )?from (?:directly )?(above|below)(?=[,\s])/gi,
    (phrase, boundary: string, direction: string) => elevation
      && elevation !== (direction.toLowerCase() === 'above' ? 'high angle' : 'low angle')
      ? `${boundary}Seen ${elevation === 'eye level' ? 'at' : 'from a'} ${elevation}` : phrase)
}

/** A crop and an angle can coexist; manual choices and director controls win within each BREAK. */
export function resolveCameraTags(tags: string[], manual: string[], controls: string[]): string[] {
  return splitBreaks(tags.join(', ')).flatMap((section, index) => {
    const tokens = tokenize(section)
    if (multipleFrames.test(section)) return index ? ['BREAK', ...tokens] : tokens
    const keys = new Set(tokens.map(normalizeKey))
    const chosen = new Map<CameraAxis, string>()
    for (const token of [...manual.flatMap(tokenize), ...controls.flatMap(tokenize), ...tokens]) {
      const axis = cameraAxis(token)
      if (axis && keys.has(normalizeKey(token)) && !chosen.has(axis)) chosen.set(axis, token)
    }
    const emitted = new Set<CameraAxis>()
    const resolved = tokens.flatMap(token => {
      const axis = cameraAxis(token)
      if (!axis) return [token]
      if (emitted.has(axis)) return []
      emitted.add(axis)
      return [chosen.get(axis)!]
    })
    return index ? ['BREAK', ...resolved] : resolved
  })
}

interface BlueprintLightSource {
  lighting?: string
  sceneTags?: readonly string[]
}

const BLUEPRINT_LIGHT_IDS = new Set(['golden', 'window', 'back', 'moon', 'lantern', 'overcast'])
const BLUEPRINT_TAG_LIGHTS: Record<string, string> = {
  'golden hour': 'golden', 'window light': 'window',
  backlight: 'back', backlighting: 'back', moonlight: 'moon',
  'warm light': 'lantern', 'warm lighting': 'lantern', overcast: 'overcast',
}

function normalizeLight(text: string): string {
  return text.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Match authored light sources without replacing lamps, fire or daylight with a different source. */
export function inferBlueprintLighting(source: BlueprintLightSource): string | null {
  const light = normalizeLight(source.lighting || '')
  const directLight = light.replace(/\bafter sunset\b|\b(?:blue|cool|cold|deep) dusk\b/g, '')
  const coolEvening = /\b(?:cold|cool|blue|violet|lavender)\b[^,;]*\b(?:sunset|dusk)\b|冷(?:冽|白|蓝|色|调)?[^，,;；]*(?:夕阳|夕照|晚霞|黄昏)/.test(light)
  if (BLUEPRINT_LIGHT_IDS.has(light)) return light
  if (/\bmoon(?:light|lit)\b|月光|月色|冷月/.test(light)) return 'moon'
  if (!coolEvening && /\bgolden hour\b|\bsunset\b|\bdusk\b|夕阳|夕照|落日|晚霞|黄昏|黄金时刻/.test(directLight)) return 'golden'
  if (/\bovercast\b|阴天|阴雨|阴云/.test(light)) return 'overcast'
  if (/\bbacklight(?:ing)?\b|\bbacklit\b|逆光|背光/.test(light)) return 'back'
  if (/\bwindow light\b|窗光|侧窗光/.test(light)) return 'window'
  if (BLUEPRINT_TAG_LIGHTS[light]) return BLUEPRINT_TAG_LIGHTS[light]
  if (light) return null
  for (const tag of source.sceneTags || []) {
    const id = BLUEPRINT_TAG_LIGHTS[normalizeLight(tag)]
    if (id) return id
  }
  return null
}

// Only named primary-light controls are replaceable. Rim/fill light, lamps,
// candles, reflections and manual/exact tokens retain their authored roles.
const lightIds: Record<string, string> = {
  golden_hour: 'golden', golden_hour_lighting: 'golden', golden_light: 'golden',
  window_light: 'window', backlight: 'back', backlighting: 'back', backlit: 'back',
  moonlight: 'moon', warm_light: 'lantern', warm_lighting: 'lantern', overcast: 'overcast',
}
const sourcePhrases: Record<string, RegExp> = {
  golden: /\b(?:warm[ _-]+)?(?:golden[ _-]hour(?:[ _-](?:sunlight|light(?:ing)?))?|golden[ _-]light)\b/gi,
  window: /\bwindow[ _-]light(?:ing)?\b/gi,
  back: /\b(?:backlight(?:ing)?|backlit)\b/gi,
  moon: /\b(?:(?:cool|cold|silver|silvery|pale|blue)[ _-]+)?moon(?:light|lit)\b/gi,
  lantern: /\bwarm[ _-]light(?:ing)?\b/gi,
  overcast: /\b(?:(?:diffused|soft)[ _-]+)?overcast[ _-]light(?:ing)?\b/gi,
}

export function lightingTokenId(token: string): string | null {
  return lightIds[normalizeKey(token)] ?? null
}

function authoredLightingId(plan: Pick<PromptPlan, 'scene' | 'authoredLighting'>): string | null {
  return plan.scene ? sceneLighting(plan.scene) : inferBlueprintLighting({ lighting: plan.authoredLighting })
}

export function lightingOverride(plan: Pick<PromptPlan, 'scene' | 'authoredLighting' | 'lighting' | 'lightingSource'>) {
  if (plan.lightingSource === 'scene') return null
  const source = authoredLightingId(plan)
  const selected = LIGHTING.find(option => plan.lighting.some(token => normalizeKey(token) === normalizeKey(option.prompt || '')))
  return source && selected?.prompt && source !== selected.id ? { source, target: selected.id } : null
}

/** Update the known source phrase, leaving independent emitters and relationships intact. */
export function renderLightingProse(prose: string, source: string | null, target: string | null): string {
  const phrase = source ? sourcePhrases[source] : null
  const selected = LIGHTING.find(option => option.id === target)?.prompt
  if (!phrase || !selected || source === target) return prose
  const replacement = selected === 'golden hour' ? 'golden-hour light' : selected === 'overcast' ? 'diffused overcast light' : selected
  const adjective: Record<string, string> = {
    golden: 'sunlit', window: 'window-lit', back: 'backlit',
    moon: 'moonlit', lantern: 'warmly lit', overcast: 'softly lit',
  }
  return prose.replace(phrase, match => /(?:moonlit|backlit)$/i.test(match) ? adjective[target!] : replacement)
}

/** A changed primary pose invalidates its old action sentence, including its support/contact.
 * Do not invent a replacement relation (e.g. sitting on a desk -> standing on a desk).
 * Group scenes and arbitrary free descriptions need authored edits rather than subject guessing.
 */
export function withoutReplacedPose(manual: string[], caption: string, scene: PromptPlan['scene']): string {
  const selected = manual.map(mutualGroupWithCategory).find(hit => hit?.category === 'pose')
  if (!selected || compositionIntent(scene) !== 'single') return caption
  const poses: Array<[RegExp, string]> = [
    [/\b(?:stands|standing)\b/i, 'standing'],
    [/\b(?:sits|sitting|seated)\b/i, 'sitting'],
    [/\b(?:lies|lying|reclines|reclining)\b/i, 'lying'],
    [/\b(?:kneels|kneeling|on all fours)\b/i, 'kneeling'],
    [/\b(?:squats|squatting|crouches|crouching)\b/i, 'squatting'],
  ]
  return (caption.match(/[^.!?]+[.!?]*/g) || []).filter(sentence => !poses.some(([phrase, token]) =>
    phrase.test(sentence) && mutualGroupWithCategory(token)?.group !== selected.group)).join(' ').trim()
}

/** Retain authored relationships while applying the current director controls. */
export function authoredSceneCaption(plan: PromptPlan, caption: string, includeVisual = true): string {
  const light = lightingOverride(plan)
  const pose = !includeVisual && plan.scene ? withoutReplacedPose(plan.manual, caption, plan.scene) : caption
  const adjustedLight = light ? renderLightingProse(pose, light.source, light.target) : pose
  const parts = [renderCameraProse(adjustedLight, [...plan.manual, ...plan.camera])]
  // Camera and light controls already have tags. Keep prose for authored visual relationships.
  const visual = plan.visualDescription.trim()
  // Random variations can already use this exact description as their caption.
  if (includeVisual && visual && normalizeProseKey(visual) !== normalizeProseKey(caption)) parts.push(visual)
  return parts.filter(part => part.trim()).map(part => `${part.trim().replace(/[.!?]+$/, '')}.`).join(' ')
}
