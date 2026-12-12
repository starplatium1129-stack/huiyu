import manifest from '../tools/cli-anything-huiyu/engine-manifest.json' with { type: 'json' }

export type EngineId = keyof typeof manifest.engines
type EngineSpec = {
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
