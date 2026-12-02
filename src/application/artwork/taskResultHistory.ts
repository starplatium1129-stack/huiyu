import type { HistoryEntry } from '@/types/prompt'
import type { SDParams } from '../../utils/promptBuilderPersistence'
import type { ArtworkRecord } from '@/types/artwork'
import { normalizeDirectorSources } from '@/utils/promptPrimitives'

/** Only the frozen facts needed to observe and archive a retired SD job. */
export interface LegacySdResultInput {
  prompt: string
  lora?: string | string[]
  steps?: number
  hr_fix?: boolean
  hr_second_pass_steps?: number
}

/** Reconstruct the historical result label; no generation request is built. */
export function legacySdResultFacts(input: LegacySdResultInput) {
  let prompt = String(input.prompt || '')
  const names = input.lora ? (Array.isArray(input.lora) ? input.lora : String(input.lora).split(',')) : []
  const parsed = names.map(raw => {
    const value = String(raw || '').trim().replace(/^<lora:/i, '').replace(/>$/, '')
    const [name = '', rawWeight] = value.split(':')
    const weight = Number(rawWeight)
    return { name: name.trim(), weight: Number.isFinite(weight) ? weight : null }
  }).filter(item => item.name)
  const dual = parsed.length > 1 || (prompt.includes('ayachi_nene') && prompt.includes('shiki_natsume'))
  const tags = parsed.filter(item => !prompt.includes(`<lora:${item.name}`))
    .map(item => `<lora:${item.name}:${item.weight ?? (dual ? 0.62 : 0.8)}>`)
  if (tags.length) {
    const sections = prompt.replace(/\s*,?\s*\bBREAK\b\s*,?\s*/gi, '\u001e').split('\u001e')
      .map(section => section.trim().replace(/^,\s*|,\s*$/g, '')).filter(Boolean)
    if (sections.length < 2) prompt = [prompt, ...tags].filter(Boolean).join(', ')
    else {
      sections[0] = [sections[0], ...tags].filter(Boolean).join(', ')
      prompt = sections.join(' BREAK ')
    }
  }
  const loras = names.map(raw => {
    const match = String(raw).replace(/^<lora:/i, '').replace(/>$/, '').split(':')
    const name = match[0].trim()
    const id = name === 'ayachi_nene_v18_wd14' ? 'L_NENE_V18_WD14' : name === 'shiki_natsume_v18_wd14' ? 'L_NAT_V18_WD14' : ''
    const strength = match[1]?.trim() ? Number(match[1]) : undefined
    return id ? { id, strength: typeof strength === 'number' && Number.isFinite(strength) ? strength : 0.8 } : null
  }).filter((value): value is { id: string; strength: number } => Boolean(value))
  return { prompt, loras }
}
/** Compatibility defaults only; an observed job's frozen context takes precedence. */
export function legacySdHistoryFields(input: {
  params: Readonly<SDParams>; model: string; profile: string; size: string;
  provider: 'comfy' | 'webui'; loras: readonly { id: string; strength: number }[]
}): Partial<HistoryEntry> {
  const { params, loras } = input
  return {
    engine: 'sd', provider: input.provider, profile: input.profile, model: input.model,
    loraId: loras[0]?.id || null, loraStrength: loras[0]?.strength ?? null,
    loras: loras.map(lora => ({ ...lora })),
    cfg: params.cfg, steps: params.steps, sampler: params.sampler, scheduler: params.scheduler, size: input.size,
    hiresFix: params.hiresFix, hiresScale: params.hiresScale, hiresUpscaler: params.hiresUpscaler,
    hiresSteps: params.hiresSteps, hiresDenoise: params.hiresDenoise, faceDetailer: params.faceDetailer,
  }
}

const text = (value: unknown) => typeof value === 'string' ? value : ''
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0
const nullable = (value: unknown) => typeof value === 'string' && value ? value : null
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** Complete the existing history view contract without changing string artwork IDs. */
export function taskResultHistory(record: ArtworkRecord): HistoryEntry & ArtworkRecord {
  return { ...record, id: record.id, timestamp: typeof record.timestamp === 'number' ? record.timestamp : Date.parse(String(record.timestamp)) || 0,
    character: text(record.character), scene: nullable(record.scene), sceneTitle: nullable(record.sceneTitle),
    story: text(record.story), prompt: text(record.prompt), negative: text(record.negative), seed: number(record.seed),
    emotion: strings(record.emotion), shot: nullable(record.shot), lighting: nullable(record.lighting), composition: nullable(record.composition), colorMood: nullable(record.colorMood),
    directorSources: record.directorSources === undefined ? undefined : normalizeDirectorSources(record.directorSources),
    manual_tags: strings(record.manual_tags), lora: nullable(record.lora), cfg: typeof record.cfg === 'string' ? record.cfg : number(record.cfg),
    steps: typeof record.steps === 'string' ? record.steps : number(record.steps), sampler: text(record.sampler), scheduler: text(record.scheduler),
    checkpoint: text(record.checkpoint), size: text(record.size), width: number(record.width) || null, height: number(record.height) || null,
    engine: record.engine === 'anima' || record.engine === 'krea2' ? record.engine : 'sd',
    subject: record.subject === 'popular' ? 'popular' : 'studio',
    rating: Object.fromEntries(Object.entries(record.rating || {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))),
    favorite: record.favorite === true, notes: text(record.notes), image_id: text(record.image_id), image_url: text(record.image_url),
    version: number(record.version) || 1, parent_id: typeof record.parent_id === 'string' || typeof record.parent_id === 'number' ? record.parent_id : null, project: text(record.project),
  }
}
