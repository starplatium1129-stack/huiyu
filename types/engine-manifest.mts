import manifest from '../tools/cli-anything-huiyu/engine-manifest.json' with { type: 'json' }

export type EngineId = keyof typeof manifest.engines
export type LegacyEngineId = 'sd'
export type KnownEngineId = EngineId | LegacyEngineId
export type EngineSpec = {
  readonly id: string
  readonly kind: 'image' | 'video'
  readonly name: string
  readonly route: string
  readonly aliases: readonly string[]
  readonly capabilities: readonly string[]
  readonly parameters: keyof typeof manifest.parameters
  readonly modelSources: readonly (keyof typeof manifest.modelSources)[]
  readonly vram: { readonly minimumGiB: number | null; readonly recommendedGiB: number | null }
}

export const engineManifest = manifest
export const engineParameters = manifest.parameters
export function engineSpec(id: string): EngineSpec | undefined {
  return Object.hasOwn(manifest.engines, id) ? manifest.engines[id as EngineId] as EngineSpec : undefined
}
export function resolveEngineSpec(id: string): EngineSpec | undefined {
  const normalized = id.trim().toLowerCase()
  if (!normalized) return undefined
  const direct = engineSpec(normalized)
  if (direct) return direct
  for (const spec of Object.values(manifest.engines) as readonly EngineSpec[]) {
    if (spec.route.toLowerCase() === normalized || spec.aliases.some(alias => alias.toLowerCase() === normalized)) {
      return spec
    }
  }
  return undefined
}
export function engineSupportsCapability(spec: EngineSpec, capability: string): boolean {
  const target = capability.toLowerCase()
  return spec.capabilities.some(cap => cap.toLowerCase() === target)
}
export function engineSupportsLora(spec: EngineSpec): boolean {
  return spec.capabilities.some(cap => /lora/i.test(cap))
}
