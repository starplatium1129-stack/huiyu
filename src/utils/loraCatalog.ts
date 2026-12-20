import endfieldLora from '#contracts/endfield-lora.json' with { type: 'json' }
import adapterModels from '../../tools/inference/adapter-models.json' with { type: 'json' }
import imageCatalog from '../../runtime-rs/src/images/catalog.json' with { type: 'json' }

type ModelCapabilities = { lora?: boolean; noLora?: boolean }

type ModelIdentity = string | {
  id?: string
  architecture?: string
  lora?: boolean
  noLora?: boolean
  capabilities?: ModelCapabilities
}

type ArchitectureLora = {
  compatibleModels?: string[]
  compatibleArchitectures?: string[]
}

type ModelMetadata = {
  architecture?: string
  lora?: boolean
  noLora?: boolean
  capabilities?: ModelCapabilities
}

const adapterModelMap = adapterModels.models as Record<string, ModelMetadata>
const imageModelMap = imageCatalog.MODELS as Record<string, ModelMetadata>
const imageLoraMap = imageCatalog.LORAS as Record<string, ArchitectureLora>

function baseModelId(identity: ModelIdentity): string {
  return (typeof identity === 'string' ? identity : identity.id ?? '').replace(/-sdcpp$/, '')
}

function modelArchitecture(identity: ModelIdentity): string | undefined {
  if (typeof identity !== 'string' && identity.architecture) return identity.architecture
  const base = baseModelId(identity)
  return adapterModelMap[base]?.architecture
    ?? adapterModelMap[base + '-sdcpp']?.architecture
    ?? imageModelMap[base]?.architecture
}

function inferredAnimaArchitecture(modelId: string): string | undefined {
  const normalized = modelId.trim().replace(/-sdcpp$/, '').toLowerCase()
  if (!normalized.startsWith('anima-')) return undefined
  return /(?:2[.-]?9b|29b)/.test(normalized) ? 'anima-2.9b' : 'anima-2b'
}

function modelAllowsLora(identity: ModelIdentity): boolean {
  const base = baseModelId(identity)
  const inline = typeof identity === 'string' ? undefined : identity
  const catalog = adapterModelMap[base]
    ?? adapterModelMap[base + '-sdcpp']
    ?? imageModelMap[base]
  const capabilities: ModelCapabilities = {
    ...catalog?.capabilities,
    ...inline?.capabilities,
  }
  const explicitLora = capabilities.lora ?? inline?.lora ?? catalog?.lora
  // Keep an explicit no-LoRA declaration authoritative. This is what makes
  // current Anima 2.9B entries stay disabled while the 8-step 2B entry, which
  // explicitly declares lora=true, remains mountable. An object identity from
  // a status response may omit capabilities, so merge it with catalog metadata
  // before deciding.
  if (explicitLora === false) return false
  if (explicitLora === true) return true
  return capabilities.noLora !== true && inline?.noLora !== true && catalog?.noLora !== true
}

function loraMatchesModel(lora: ArchitectureLora, identity: ModelIdentity): boolean {
  if (!modelAllowsLora(identity)) return false
  const architecture = modelArchitecture(identity) ?? inferredAnimaArchitecture(baseModelId(identity))
  const declaredArchitectures = lora.compatibleArchitectures?.filter(Boolean) ?? []

  // An explicit architecture declaration is the only hard incompatibility
  // signal. Model ids are version aliases (for example Anima 8-step), so an
  // exact compatibleModels list must not reject a model with the same
  // architecture.
  if (architecture && declaredArchitectures.length) {
    return declaredArchitectures.includes(architecture)
  }

  const base = baseModelId(identity)
  if (lora.compatibleModels?.includes(base)) return true

  // Treat model lists as advisory across variants of the same Anima
  // architecture. This keeps 8-step compatible with LoRAs trained on the
  // regular Anima 2B aliases without weakening an explicit architecture gate.
  if (architecture && lora.compatibleModels?.some(model => inferredAnimaArchitecture(model) === architecture)) {
    return true
  }

  // Older/custom LoRA records often have no machine-readable compatibility
  // metadata. Let the runtime attempt them and surface a warning instead of
  // blocking a workflow that may be valid.
  return true
}

/** Endfield character bindings, including Si's dedicated Anima Base LoRA. */
export function endfieldAnimaBinding(characterId: string | null | undefined, family = 'anima', model: ModelIdentity = 'anima-miaomiao-v1.6') {
  if (family !== 'anima' || !characterId) return null
  const baseModel = baseModelId(model)
  if (characterId === 'si_arknights') {
    if (!loraMatchesModel(imageLoraMap.L_SI_ANIMA_BASE_V1 ?? {}, model)) return null
    return { character: characterId, loraId: 'L_SI_ANIMA_BASE_V1', loraStrength: 0.8 }
  }
  if (characterId === 'arcane_arknights') {
    if (!loraMatchesModel(imageLoraMap.L_ARCANE_ANIMA_V2 ?? {}, model)) return null
    return { character: characterId, loraId: 'L_ARCANE_ANIMA_V2', loraStrength: 0.95 }
  }
  const nativeCharacters = endfieldLora.nativeCharactersByModel as Record<string, string[]>
  const compatible = loraMatchesModel(endfieldLora, model)
  if (!Object.hasOwn(endfieldLora.characters, characterId)
    || !compatible || nativeCharacters[baseModel]?.includes(characterId)) return null
  return { character: characterId, loraId: endfieldLora.id, loraStrength: endfieldLora.strength }
}

/** Anima models that natively support no-LoRA generation without accepting 2B character LoRAs. */
export function isNoLoraNativeAnimaModel(
  model: { id?: string; architecture?: string; lora?: boolean; noLora?: boolean; capabilities?: { lora?: boolean; noLora?: boolean } } | null | undefined,
): boolean {
  if (!model?.id) return false
  const base = baseModelId(model.id)
  const catalog = adapterModelMap[base]
    ?? adapterModelMap[base + '-sdcpp']
    ?? imageModelMap[base]
  const lora = model.capabilities?.lora ?? model.lora ?? catalog?.capabilities?.lora ?? catalog?.lora
  const noLora = model.capabilities?.noLora ?? model.noLora ?? catalog?.capabilities?.noLora ?? catalog?.noLora
  const architecture = model.architecture ?? modelArchitecture(model.id) ?? inferredAnimaArchitecture(model.id)
  if (architecture === 'anima-2.9b') {
    return noLora !== false && lora !== true
  }
  return noLora === true && lora === false
}

interface LoraWeightMap {
  portrait?: number
  fullbody?: number
  complex_scene?: number
}

export interface LoraCatalogEntry {
  id: string
  name: string
  version: string
  description: string
  recommendedWeight?: number | LoraWeightMap
  baseModel: string
  character: string
  triggerWords: string[]
  experimental?: boolean
  previewLabel?: string
  evaluation?: {
    status: string
    evaluatedAt: string
    method: string
    matrix: string
    evidence: string
    metrics: Array<[string, string]>
    knownLimitation: string
    selectionReason: string
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    : []
}

function weightMap(value: unknown): number | LoraWeightMap | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (!isRecord(value)) return undefined
  const result: LoraWeightMap = {}
  for (const key of ['portrait', 'fullbody', 'complex_scene'] as const) {
    const number = Number(value[key])
    if (Number.isFinite(number)) result[key] = number
  }
  return Object.keys(result).length ? result : undefined
}

export function parseLoraCatalog(value: unknown): LoraCatalogEntry[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.flatMap((item): LoraCatalogEntry[] => {
    if (!isRecord(item)) return []
    const id = text(item.id)
    const name = text(item.name)
    if (!id || !name || seen.has(id)) return []
    seen.add(id)
    const training = isRecord(item.training) ? item.training : {}
    const dataset = isRecord(item.dataset) ? item.dataset : {}
    const triggers = stringList(item.trigger_words)
    const trigger = text(item.trigger)
    const validation = isRecord(item.validation) ? item.validation : {}
    const metrics = isRecord(validation.metrics)
      ? Object.entries(validation.metrics).flatMap(([label, result]) => {
          const value = text(result)
          return value ? [[label, value] as [string, string]] : []
        })
      : []
    const hasEvaluation = Boolean(text(validation.status) || metrics.length || text(validation.evidence))
    return [{
      id,
      name,
      version: text(item.version),
      description: text(item.description),
      recommendedWeight: weightMap(item.recommended_weight),
      baseModel: text(item.base_model) || text(training.base_model),
      character: text(item.character) || text(dataset.character),
      triggerWords: triggers.length ? triggers : (trigger ? [trigger] : []),
      ...(item.experimental === true ? { experimental:true } : {}),
      ...(text(item.preview_label) ? { previewLabel:text(item.preview_label) } : {}),
      ...(hasEvaluation ? { evaluation: {
        status: text(validation.status),
        evaluatedAt: text(validation.evaluated_at),
        method: text(validation.method),
        matrix: text(validation.matrix),
        evidence: text(validation.evidence),
        metrics,
        knownLimitation: text(validation.known_limitation),
        selectionReason: text(validation.selection_reason),
      } } : {}),
    }]
  })
}

export function formatLoraWeight(weight: number | LoraWeightMap | undefined): string {
  if (typeof weight === 'number') return String(weight)
  if (!weight) return ''
  return Object.entries(weight)
    .map(([key, value]) => `${key}: ${Math.round(value * 100)}%`)
    .join(' / ')
}
