import type { PromptPlan } from '../types/prompt'
import { LIGHTING } from '../config/promptConstants.ts'
import { normalizeKey } from './promptPrimitives.ts'
import { sceneLighting } from './sceneInference.ts'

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
