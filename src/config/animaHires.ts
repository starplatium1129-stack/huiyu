import { tConfigCatalog } from '../i18n/configCatalog.ts'
export type AnimaPixelUpscaler = '4xNomos2_hq_mosr' | '4x-UltraSharp' | 'Remacri'
export const ANIMA_PIXEL_UPSCALERS = {
  '4xNomos2_hq_mosr': { get label() { return tConfigCatalog('hiresMosr') }, resource: 'mosr-4x' },
  '4x-UltraSharp': { get label() { return tConfigCatalog('hiresUltraSharp') }, resource: 'ultrasharp-4x' },
  Remacri: { get label() { return tConfigCatalog('hiresRemacri') }, resource: 'remacri-4x' },
} as const

/** UltraSharp refinement settings. The first pass uses the selected model's sampling settings. */
export const ANIMA_HIRES_PRESET = {
  hiresFix: true, hiresScale: 1.5, hiresDenoise: 0.8,
  hiresSteps: 10, hiresCfg: 5.5, hiresUpscaler: '4x-UltraSharp',
} as const

export function animaUpscaleResourceId(query: string): string {
  return query === 'ultrasharp' ? ANIMA_PIXEL_UPSCALERS['4x-UltraSharp'].resource : query
}

export function animaResultUpscaleSettings(method: AnimaPixelUpscaler, classic = false) {
  const base = { hiresFix: true, hiresOnly: true, hiresScale: ANIMA_HIRES_PRESET.hiresScale, teaCache: false } as const
  return method === 'Remacri' || method === '4xNomos2_hq_mosr'
    ? { ...base, hiresUpscaler: method }
    : { ...ANIMA_HIRES_PRESET, ...base, ...(classic ? { ultraSharpClassic: true } : {}) }
}

export function animaResultSize(metadata: { width: number; height: number; provider?: 'native' | 'comfy'; hiresOnly?: boolean; hiresScale?: number }): string {
  const size = (side: number) => metadata.hiresOnly && metadata.provider !== 'native'
    ? Math.round(side * (metadata.hiresScale ?? ANIMA_HIRES_PRESET.hiresScale) / 8) * 8
    : side
  return `${size(metadata.width)}x${size(metadata.height)}`
}
