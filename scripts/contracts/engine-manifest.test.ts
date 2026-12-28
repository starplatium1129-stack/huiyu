import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
import type { EngineId } from '../../types/engine-manifest.mts' with { 'resolution-mode': 'import' }

const require = createRequire(new URL('../../package.json', import.meta.url))
const { engineManifest, engineParameters, engineSpec, resolveEngineSpec, engineSupportsCapability, engineSupportsLora } = require('./types/engine-manifest.mts') as typeof import('../../types/engine-manifest.mts', { with: { 'resolution-mode': 'import' } })
type Property = { enum?: string[]; description?: string; minimum?: number; maximum?: number }
type ToolSchema = { name: string; inputSchema: { properties: Record<string, Property>; required: string[] } }
const imageEngines = Object.values(engineManifest.engines).filter(e => e.kind === 'image')
const DRAWING_FAMILIES = imageEngines.map(e => e.id)
const FAMILY_ROUTES = imageEngines.map(e => e.route)
const FAMILY_TO_ROUTE = new Map(imageEngines.flatMap(e => [e.id, ...e.aliases].map(id => [id, e.route] as const)))

type ModelRow = {
  id: string
  family: string
  media?: 'image' | 'video'
  steps?: number
  cfg?: number
  sizes?: string[]
  file?: string
  executable?: boolean
  requirements?: unknown[]
  components?: unknown
  blocks?: unknown
  pipeline?: string
  layout?: string
  files?: unknown[]
  architecture?: string
  lora?: boolean
  capabilities?: { lora?: boolean; noLora?: boolean }
}
function load<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')) as T
}
const images = load<{ MODELS: Record<string, ModelRow>; LORAS: Record<string, ModelRow & { compatibleArchitectures?: string[] }> }>('contracts/image-catalog.json')
const videos = load<{ constants: { MODEL_CATALOG: ModelRow[] } }>('contracts/video-catalog.json').constants.MODEL_CATALOG
const adapters = load<{ models: Record<string, ModelRow>; keyframeAssets: Record<string, unknown>; layouts: Record<string, unknown> }>('tools/inference/adapter-models.json')
const managed = new Map(load<{ models: ModelRow[] }>('tools/inference/managed-adapter-models.json').models.map(m => [m.id, m]))
const engines = Object.keys(engineManifest.engines) as EngineId[]

test('engine registry covers every existing image family and video model without alias drift', () => {
  const families = ['anima', 'moss-image', 'qwen-image', 'krea2', 'keyframe', 'manga-screen']
  const videoIds = new Set<string>(videos.map(m => m.id))
  for (const [id, model] of Object.entries(adapters.models)) {
    if (model.media === 'video') videoIds.add(id)
    else assert.ok(families.includes(model.family), id)
  }
  assert.deepEqual(DRAWING_FAMILIES, families)
  assert.deepEqual(FAMILY_ROUTES, ['anima', 'moss', 'qwen', 'creative', 'keyframe', 'manga'])
  assert.deepEqual(engines.filter(id => engineSpec(id)?.kind === 'video').sort(), [...videoIds].sort())
  assert.equal(FAMILY_TO_ROUTE.get('creative'), 'creative')
  assert.equal(FAMILY_TO_ROUTE.get('manga-screen'), 'manga')
  const rustUrl = new URL('../../runtime-rs/crates/huiyu-catalog/src/engine_manifest.rs', import.meta.url)
  try {
    const rust = readFileSync(rustUrl, 'utf8')
    const rustIds = [...rust.matchAll(/^ *(?:#\[serde\(rename = "([^"]+)"\)\]\n *)?([A-Z][A-Za-z0-9_]*),$/gm)]
      .map(([, id, variant]) => id ?? variant.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase())
    assert.deepEqual(rustIds.sort(), [...engines].sort())
  } catch {
    const bloodSnapref = readFileSync(new URL('../../blood-runtime/crates/huiyu-contracts/src/snapref.blood', import.meta.url), 'utf8')
    assert.ok(bloodSnapref.includes('enum BaseModelFamily'), 'Blood contracts must define BaseModelFamily')
  }
})

test('metadata points to existing variants, weights and sampling defaults', () => {
  for (const id of engines) {
    const e = engineSpec(id)!
    assert.equal(e.id, id)
    assert.ok(e.name.trim() && e.capabilities.length)
    assert.ok(Object.hasOwn(engineParameters, e.parameters), id)
    assert.ok(e.vram.minimumGiB === null || e.vram.minimumGiB > 0)
    assert.ok(e.vram.recommendedGiB === null || e.vram.recommendedGiB > 0)
    if (e.modelSources.includes('imageCatalog')) {
      const variants = Object.values(images.MODELS).filter(m => m.family === id)
      assert.ok(variants.length)
      for (const m of variants) assert.ok(m.file && m.sizes?.length && Number(m.steps) > 0 && Number.isFinite(m.cfg))
    }
    if (e.modelSources.includes('videoCatalog')) {
      const model = videos.find(m => m.id === id)
      assert.ok(model && Array.isArray(model.requirements))
      if (model.executable) assert.ok(model.requirements.length)
    }
    if (e.modelSources.includes('adapterCatalog')) {
      const variants = Object.entries(adapters.models).filter(([modelId, m]) => e.kind === 'image' ? m.family === id : modelId === id)
      assert.ok(variants.length, id)
      for (const [modelId, m] of variants) {
        assert.ok(Number(m.steps) > 0 && Number.isFinite(m.cfg), modelId)
        assert.ok(m.components || m.blocks || managed.get(modelId)?.files?.length ||
          adapters.keyframeAssets[modelId] || adapters.layouts[m.layout ?? m.pipeline ?? ""], modelId)
      }
    }
  }
})

test('CLI and MCP describe the same bounds without widening or rejecting old request shapes', () => {
  const schemas = load<ToolSchema[]>('tools/cli-anything-huiyu/mcp-tools.json')
  const draw = schemas.find(t => t.name === 'huiyu_draw')!
  const media = schemas.find(t => t.name === 'huiyu_media')!
  const steps = draw.inputSchema.properties.steps
  assert.equal(steps.minimum, engineParameters.anima.steps.min)
  assert.equal(steps.maximum, engineParameters.anima.steps.max)
  assert.deepEqual(draw.inputSchema.required, ['action'])
  assert.ok(media.inputSchema.properties.duration)
  const legacy = load<{ function: { parameters: { properties: { action: { enum: string[] } } } } }>('tools/cli-anything-huiyu/tool.json')
  const common = schemas.filter(t => t.name !== 'huiyu_setup').flatMap(t => t.inputSchema.properties.action.enum ?? [])
  assert.deepEqual(new Set(common), new Set(legacy.function.parameters.properties.action.enum))
  assert.deepEqual(engineManifest.parameterMapping.lastFrame, { cli: 'last-frame', mcp: 'lastFrame' })
})

test('Anima compatibility is declared by architecture, including 2.9B no-LoRA', () => {
  const adapterAnima = Object.entries(adapters.models).filter(([, model]) => model.family === 'anima')
  assert.ok(adapterAnima.length)
  for (const [id, model] of adapterAnima) {
    const architecture = id.includes('2.9b') ? 'anima-2.9b' : 'anima-2b'
    assert.equal(model.architecture, architecture, id)
    assert.equal(model.capabilities?.noLora, true, id)
    assert.equal(model.capabilities?.lora, architecture === 'anima-2b', id)
  }
  const catalogAnima = Object.entries(images.MODELS).filter(([, model]) => model.family === 'anima')
  assert.ok(catalogAnima.length)
  for (const [id, model] of catalogAnima) {
    const architecture = id.includes('2.9b') ? 'anima-2.9b' : 'anima-2b'
    assert.equal(model.architecture, architecture, id)
    assert.equal(model.capabilities?.noLora, true, id)
    assert.equal(model.capabilities?.lora, architecture === 'anima-2b', id)
  }
  for (const [id, lora] of Object.entries(images.LORAS)) {
    assert.ok(lora.compatibleArchitectures?.includes('anima-2b'), id)
  }
  const endfield = load<{ compatibleArchitectures?: string[] }>('contracts/endfield-lora.json')
  assert.deepEqual(endfield.compatibleArchitectures, ['anima-2b'])
})

test('resolveEngineSpec and capability helpers handle aliases, case, legacy sd, and LoRA casing', () => {
  assert.equal(resolveEngineSpec('anima')?.id, 'anima')
  assert.equal(resolveEngineSpec('CREATIVE')?.id, 'krea2')
  assert.equal(resolveEngineSpec('moss')?.id, 'moss-image')
  assert.equal(resolveEngineSpec('qwen')?.id, 'qwen-image')
  assert.equal(resolveEngineSpec('manga')?.id, 'manga-screen')
  assert.equal(resolveEngineSpec('sd'), undefined)
  assert.equal(resolveEngineSpec('unknown-engine'), undefined)
  assert.equal(engineSupportsLora(resolveEngineSpec('anima')!), true)
  assert.equal(engineSupportsLora(resolveEngineSpec('krea2')!), true)
  assert.equal(engineSupportsLora(resolveEngineSpec('moss-image')!), false)
  assert.equal(engineSupportsLora(resolveEngineSpec('manga-screen')!), false)
  assert.equal(engineSupportsCapability(resolveEngineSpec('anima')!, 'characterLoRA'), true)
  assert.equal(engineSupportsCapability(resolveEngineSpec('anima')!, 'nonexistent'), false)
})
