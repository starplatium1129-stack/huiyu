import { tConfigCatalog } from '../i18n/configCatalog.ts'
export type AnimaPixelUpscaler = '2x-AnimeSharpV2_MoSR_Sharp' | '4xNomos2_hq_mosr' | 'seedvr2-7b-int8' | '4x-UltraSharp'
export const ANIMA_PIXEL_UPSCALERS = {
  '2x-AnimeSharpV2_MoSR_Sharp': { get label() { return tConfigCatalog('hiresAnimeSharp') }, resource: 'mosr-anime-2x' },
  '4xNomos2_hq_mosr': { get label() { return tConfigCatalog('hiresMosr') }, resource: 'mosr-photo-4x' },
  'seedvr2-7b-int8': { get label() { return tConfigCatalog('hiresSeedVr2') }, resource: 'seedvr2-7b-int8' },
  '4x-UltraSharp': { get label() { return tConfigCatalog('hiresUltraSharp') }, resource: 'ultrasharp-4x' },
} as const

/** UltraSharp refinement settings. The first pass uses the selected model's sampling settings. */
export const ANIMA_HIRES_PRESET = {
  hiresFix: true, hiresScale: 1.5, hiresDenoise: 0.8,
  hiresSteps: 10, hiresCfg: 5.5, hiresUpscaler: '4x-UltraSharp',
} as const

export function animaUpscaleResourceId(query: string): string {
  if (query === 'animesharp' || query === 'animesharp-2x' || query === 'upscaler-animesharp') return ANIMA_PIXEL_UPSCALERS['2x-AnimeSharpV2_MoSR_Sharp'].resource
  if (query === 'mosr' || query === 'mosr-4x' || query === 'upscaler-mosr') return ANIMA_PIXEL_UPSCALERS['4xNomos2_hq_mosr'].resource
  if (query === 'seedvr2' || query === 'upscaler-seedvr2') return ANIMA_PIXEL_UPSCALERS['seedvr2-7b-int8'].resource
  if (query === 'ultrasharp' || query === 'upscaler-ultrasharp') return ANIMA_PIXEL_UPSCALERS['4x-UltraSharp'].resource
  return query
}

export function animaResultUpscaleSettings(method: AnimaPixelUpscaler, classic = false) {
  const base = { hiresFix: true, hiresOnly: true, hiresScale: method === 'seedvr2-7b-int8' ? 2 : ANIMA_HIRES_PRESET.hiresScale, teaCache: false } as const
  return method === '2x-AnimeSharpV2_MoSR_Sharp' || method === '4xNomos2_hq_mosr' || method === 'seedvr2-7b-int8'
    ? { ...base, hiresUpscaler: method }
    : { ...ANIMA_HIRES_PRESET, ...base, ...(classic ? { ultraSharpClassic: true } : {}) }
}

export function animaResultSize(metadata: { width: number; height: number; provider?: 'native' | 'comfy'; hiresOnly?: boolean; hiresScale?: number }): string {
  const size = (side: number) => metadata.hiresOnly && metadata.provider !== 'native'
    ? Math.round(side * (metadata.hiresScale ?? ANIMA_HIRES_PRESET.hiresScale) / 8) * 8
    : side
  return `${size(metadata.width)}x${size(metadata.height)}`
}
