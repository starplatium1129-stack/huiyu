import { TRAINED_OUTFIT_BUNDLES } from './canonicalOutfits.ts'
import type { LoraMeta } from './promptPolicyTypes.ts'
import { normalizeKey, sceneRating, splitBreaks, tokenize } from './promptPrimitives.ts'
import { resolveFramingMode, type PromptScene } from './sceneFraming.ts'

const SOLO_EXTRA_SUBJECT_TOKENS = new Set([
  '1boy', '1man', '1woman', '1boy1girl', '1girl1boy', '1man1woman',
  '2boys', '2girls', '2people', 'two_girls', 'three_girls',
  'multiple_girls', 'multiple_boys', 'multiple_people',
  'boy', 'man', 'male', 'men', 'boys', 'males', 'guy', 'guys',
  'another_girl', 'other_girl', 'second_girl', 'another_person', 'other_person',
  'background_girl', 'background_character', 'background_person', 'second_character',
])

export function sanitizeSoloTemplate(template: string): string {
  return splitBreaks(template).map(section => tokenize(section)
    .filter(token => !SOLO_EXTRA_SUBJECT_TOKENS.has(normalizeKey(token)))
    .join(', '))
    .filter(Boolean)
    .join(' BREAK ')
}

function appendOutfitBundle(controls: string[], bundle: readonly string[]): void {
  controls.push(...bundle)
}

export function characterControlTokens(
  scene: PromptScene | null | undefined,
  character: string,
  activeLoras: Record<string, string> = {},
): string[] {
  if (!scene) return []
  const source = normalizeKey(scene.prompt || '')
  const controls: string[] = []
  const includesNene = character === 'nene' || character === 'triad'
  const includesNatsume = character === 'natsume' || character === 'triad'
  const neneSupportsControls = /ayachi_nene_v(?:18|19|[2-9]\d)/i.test(activeLoras.nene || '')
    || /^L_NENE_V(?:18|19|[2-9]\d)/i.test(activeLoras.nene || '')
  const natsumeSupportsControls = /shiki_natsume_v(?:17|18|19|[2-9]\d)/i.test(activeLoras.natsume || '')
    || /^L_NAT_V(?:17|18|19|[2-9]\d)/i.test(activeLoras.natsume || '')

  if (includesNene && neneSupportsControls) {
    if (sceneRating(scene) === 'R18') controls.push('nene_r18')
    if (/(?:nene_witch_canonical|official(?:_ayachi_nene)?_witch|witch_costume)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneWitch)
    } else if (/(?:nene_sailor_uniform|grey_sailor_collar|sailor_shirt|serafuku)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneSailor)
    } else if (/(?:nene_red_cardigan_uniform|open_burgundy_cardigan|red_cardigan_uniform)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneRedCardigan)
    } else if (/(?:nene_blue_pajamas|sky_blue_patterned_button_up_pajama|cat_print)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneBluePajamas)
    } else if (/(?:nene_green_sleepwear|mint_green_polka_dot_pajama)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneGreenSleepwear)
    } else if (/(?:nene_bat_dress|bat_hair_ornament)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneBatDress)
    } else if (/(?:nene_black_dress)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneBlackDress)
    } else if (
      /(?:nene_school_uniform|navy_school_uniform|complete_navy_school_uniform)/.test(source)
      || (/(?:school_uniform|navy_blazer)/.test(source) && !/(?:magenta|red_cardigan)/.test(source))
    ) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.neneSchool)
    }
  }

  if (includesNatsume && natsumeSupportsControls) {
    if (sceneRating(scene) === 'R18') controls.push('natsume_r18')
    if (/(?:natsume_official_qipao|qipao|cheongsam|china_dress)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumeQipao)
    } else if (/(?:natsume_pink_cafe_uniform|pink_cafe_uniform)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumePinkCafe)
    } else if (/(?:natsume_maid_uniform|dark_gray_cafe_maid_dress|maid_uniform)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumeMaid)
    } else if (/(?:natsume_cafe_uniform|cafe_uniform|suspender_skirt|dark_brown_suspender_skirt)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumeCafe)
    } else if (/(?:natsume_winter_coat)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumeWinter)
    } else if (/(?:natsume_sleepwear|pale_blue_pajamas_with_red_piping)/.test(source)) {
      appendOutfitBundle(controls, TRAINED_OUTFIT_BUNDLES.natsumeSleepwear)
    }
  }
  return [...new Set(controls)]
}

export interface LoraSpec { name: string; weight: number }
export interface SceneLoraRef { name: string; weight: number | null }

export function parseScenePromptLoras(scene: PromptScene | null | undefined): SceneLoraRef[] {
  const text = String(scene?.prompt || '')
  const refs: SceneLoraRef[] = []
  const re = /<lora:([^>:]+)(?::([\d.]+))?>/gi
  let match
  while ((match = re.exec(text))) {
    const name = String(match[1] || '').trim()
    if (!name) continue
    const weight = match[2] === undefined ? null : Number(match[2])
    refs.push({ name, weight: weight !== null && Number.isFinite(weight) ? weight : null })
  }
  return refs
}

function canonicalLoraName(name: string, fallbackByChar: Record<string, string>): string {
  if (/^ayachi_nene_v\d+/i.test(name) && fallbackByChar.nene) return fallbackByChar.nene
  if (/^shiki_natsume_v\d+/i.test(name) && fallbackByChar.natsume) return fallbackByChar.natsume
  return name
}

export function resolveLoraSpecs(
  character: string,
  scene: PromptScene | null | undefined,
  loraMeta: LoraMeta[],
  fallbackByChar: Record<string, string>,
  context: { shot?: string | null; manualTags?: Set<string> } = {},
): LoraSpec[] {
  const promptRefs = parseScenePromptLoras(scene).map(ref => ({
    name: canonicalLoraName(ref.name, fallbackByChar),
    explicit: ref.weight,
  }))
  const refs = promptRefs.length
    ? promptRefs
    : String(scene?.lora ? scene.lora : (fallbackByChar[character] || ''))
        .split(',')
        .map(value => {
          const clean = value.trim().replace(/^<lora:/i, '').replace(/>$/, '')
          const parts = clean.split(':')
          return { name: canonicalLoraName((parts[0] || '').trim(), fallbackByChar), explicit: Number(parts[1]) }
        })
        .filter(item => item.name)
  if (!refs.length) return []

  const dual = character === 'triad' || refs.length > 1
  const complex = scene && (scene.category === '战斗' || scene.category === 'Active_Sync_Scenes')
  const mode = resolveFramingMode(context.shot, [...(context.manualTags ?? new Set<string>())])
  const wide = mode === 'wide'
  const portrait = mode === 'close'

  return refs.map(ref => {
    const meta = loraMeta.find(m => m?.name === ref.name) || null
    const recommended = meta?.recommended_weight || {}
    let base = Number(meta?.strength?.default)
    if (!Number.isFinite(base)) base = 0.8
    const weight = typeof ref.explicit === 'number' && ref.explicit > 0
      ? ref.explicit
      : dual ? 0.62
      : complex ? (Number(recommended.complex_scene) || 0.7)
      : wide ? (Number(recommended.fullbody) || 0.75)
      : portrait ? (Number(recommended.portrait) || 0.85)
      : base
    return { name: ref.name, weight: Number(Number(weight).toFixed(2)) }
  })
}

export function loraSpecText(spec: LoraSpec): string {
  return `${spec.name}:${spec.weight}`
}
