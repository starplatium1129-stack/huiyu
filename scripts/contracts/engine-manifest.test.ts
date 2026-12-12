import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createRequire } from 'node:module'
import type { EngineId } from '../../types/engine-manifest.mts' with { 'resolution-mode': 'import' }

const require = createRequire(new URL('../../package.json', import.meta.url))
const { engineManifest, engineParameters, engineSpec } = require('./types/engine-manifest.mts') as typeof import('../../types/engine-manifest.mts', { with: { 'resolution-mode': 'import' } })
type Property = { description?: string; minimum?: number; maximum?: number }
type ToolSchema = { name: string; inputSchema: { properties: Record<string, Property>; required: string[] } }
const { describeMcpEngineParameters, imageParameterHelp, videoParameterHelp } = require('./tools/cli-anything-huiyu/engines.mjs') as {
  describeMcpEngineParameters: (tool: ToolSchema) => ToolSchema
  imageParameterHelp: string
  videoParameterHelp: string
}
const { DRAWING_FAMILIES, FAMILY_ROUTES, FAMILY_TO_ROUTE } = require('./tools/cli-anything-huiyu/muse.mjs') as {
  DRAWING_FAMILIES: string[]
  FAMILY_ROUTES: string[]
  FAMILY_TO_ROUTE: Map<string, string>
}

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
}
function load<T>(path: string): T {
  return JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')) as T
}
const images = load<{ MODELS: Record<string, ModelRow> }>('runtime-rs/src/images/catalog.json')
const videos = load<{ constants: { MODEL_CATALOG: ModelRow[] } }>('runtime-rs/src/video/catalog.json').constants.MODEL_CATALOG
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
  const rust = readFileSync(new URL('../../runtime-rs/src/engine_manifest.rs', import.meta.url), 'utf8')
  const rustIds = [...rust.matchAll(/^ *(?:#\[serde\(rename = "([^"]+)"\)\]\n *)?([A-Z][A-Za-z0-9_]*),$/gm)]
    .map(([, id, variant]) => id ?? variant.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase())
  assert.deepEqual(rustIds.sort(), [...engines].sort())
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
  const augmented = describeMcpEngineParameters(draw)
  assert.match(augmented.inputSchema.properties.steps.description ?? "", /1–60.+1–100/)
  assert.equal(augmented.inputSchema.properties.steps.minimum, engineParameters.anima.steps.min)
  assert.equal(augmented.inputSchema.properties.steps.maximum, engineParameters.anima.steps.max)
  assert.deepEqual(augmented.inputSchema.required, draw.inputSchema.required)
  assert.equal(describeMcpEngineParameters(media).inputSchema.properties.duration.description, videoParameterHelp)
  assert.match(imageParameterHelp, /固定采样/)
  assert.deepEqual(engineManifest.parameterMapping.lastFrame, { cli: 'last-frame', mcp: 'lastFrame' })
})
