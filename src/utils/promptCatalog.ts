import type { Scene } from '@/types/scene'
import type { LoraMeta } from '../types/prompt'
import type { PromptTagSource } from './promptTagDictionary'
import type { CharacterLora } from '@/types/character'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
import { tShellUtils } from '../i18n/shellUtils.ts'

interface PromptCharacter {
  id: string
  lora?: { name: string; weight: number }
  profileLora?: CharacterLora
  traits?: Array<string | { tag: string; label: string; icon?: string }>
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string'
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text)
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value)

function profileLora(value: unknown): value is CharacterLora {
  return record(value) && !('weight' in value)
    && ('trigger_words' in value || 'recommended_scene' in value)
    && optional(value.name, text) && optional(value.trigger_words, strings)
    && optional(value.recommended_scene, strings)
}

const normalizedBox = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 4
  && value.every(v => finite(v) && v >= 0 && v <= 1)
  && (value[0] as number) < (value[2] as number)
  && (value[1] as number) < (value[3] as number)
const mossObjects = (value: unknown): boolean =>
  Array.isArray(value) && value.length <= 8
  && value.every(item => record(item) && text(item.caption) && item.caption.trim().length > 0 && normalizedBox(item.bbox))

function scene(value: unknown): value is Scene {
  return record(value) && text(value.id) && text(value.title)
    && ['story', 'prompt', 'visualDescription', 'char', 'category', 'season', 'series', 'rating', 'lora',
      'time', 'timeOfDay', 'lighting', 'camera', 'negative', 'location', 'weather', 'emotion', 'recommendedSize',
      'animaCaption', 'promptProse'].every(key => optional(value[key], text))
    && optional(value.tags, strings) && optional(value.usage, strings)
    && optional(value.mature, v => typeof v === 'boolean')
    && optional(value.mossCharacterBox, v => v === null || normalizedBox(v))
    && optional(value.mossObjects, v => v === null || mossObjects(v))
}

function character(value: unknown): value is PromptCharacter {
  return record(value) && text(value.id)
    && optional(value.lora, v => record(v) && text(v.name) && finite(v.weight))
    && optional(value.profileLora, profileLora)
    && optional(value.traits, v => Array.isArray(v) && v.every(t => text(t) || (record(t)
      && text(t.tag) && text(t.label) && optional(t.icon, text))))
}

function lora(value: unknown): value is LoraMeta {
  return record(value) && optional(value.name, text)
    && optional(value.strength, v => record(v) && ['default', 'min', 'max'].every(k => optional(v[k], finite)))
    && optional(value.recommended_weight, v => record(v)
      && ['portrait', 'fullbody', 'complex_scene'].every(k => optional(v[k], finite)))
}

function tag(value: unknown): value is PromptTagSource {
  return record(value) && text(value.en) && text(value.cat)
    && ['cn', 'desc', 'source', 'version'].every(key => optional(value[key], text))
    && optional(value.aliases, strings)
    && optional(value.status, status => status === 'active' || status === 'retired')
    && optional(value.verification, proof => record(proof)
      && ['canonicalTag', 'category', 'url', 'checkedAt'].every(key => text(proof[key]))
      && finite(proof.postCount) && proof.postCount >= 0)
}

/** Preserve valid records and extensions. Invalid catalogs must never look successfully empty. */
function catalog<T>(value: unknown, label: string, guard: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value)) throw new Error(tShellUtils('errMustBeArray', { label }))
  return value.map((item: unknown, index) => {
    if (!guard(item)) throw new Error(tUtilsDrawing('errInvalidItemFields', { label, index: index + 1 }))
    return item
  })
}

export const parsePromptScenes = (value: unknown) => catalog(value, tUtilsDrawing('catalogPromptScenes'), scene)
export function parsePromptCharacters(value: unknown): PromptCharacter[] {
  const projected = Array.isArray(value) ? value.map(item => {
    // Popular profiles describe a LoRA; they do not supply executable weights.
    // Preserve the profile separately without changing studio generation config.
    if (!record(item) || item.type !== 'popular' || !profileLora(item.lora)) return item
    const { lora: metadata, ...rest } = item
    return { ...rest, profileLora: metadata }
  }) : value
  return catalog(projected, tUtilsDrawing('catalogPromptCharacters'), character)
}
export const parsePromptLoras = (value: unknown) => catalog(value, tUtilsDrawing('catalogPromptLoras'), lora)
export const parsePromptTags = (value: unknown) => catalog(value, tUtilsDrawing('catalogPromptTags'), tag).filter(tag => tag.status !== 'retired')
