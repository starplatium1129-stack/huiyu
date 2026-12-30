import { tConfigCatalog } from '../i18n/configCatalog.ts'
export type AnimaPixelUpscaler =
  | '2x-AnimeSharpV2_MoSR_Sharp'
  | 'kandinsky-imagesr-2b'
  | '4x-UltraSharp'
export const ANIMA_PIXEL_UPSCALERS = {
  '2x-AnimeSharpV2_MoSR_Sharp': { get label() { return tConfigCatalog('hiresAnimeSharp') }, resource: 'mosr-anime-2x' },
  'kandinsky-imagesr-2b': { get label() { return tConfigCatalog('hiresKandinsky') }, resource: 'kandinsky-imagesr-2b' },
  '4x-UltraSharp': { get label() { return tConfigCatalog('hiresUltraSharp') }, resource: 'ultrasharp-4x' },
} as const

/** UltraSharp refinement settings. The first pass uses the selected model's sampling settings. */
export const ANIMA_HIRES_PRESET = {
  hiresFix: true, hiresScale: 1.5, hiresDenoise: 0.8,
  hiresSteps: 10, hiresCfg: 5.5, hiresUpscaler: '4x-UltraSharp',
} as const

export function animaUpscaleResourceId(query: string): string {
  if (query === 'animesharp' || query === 'animesharp-2x' || query === 'upscaler-animesharp' || query === 'mosr' || query === 'mosr-4x' || query === 'upscaler-mosr') {
    return ANIMA_PIXEL_UPSCALERS['2x-AnimeSharpV2_MoSR_Sharp'].resource
  }
  if (query === 'kandinsky' || query === 'kandinsky-sr' || query === 'upscaler-kandinsky' || query === 'seedvr2' || query === 'seedvr2-3b' || query === 'upscaler-seedvr2' || query === 'upscaler-seedvr2-3b') {
    return ANIMA_PIXEL_UPSCALERS['kandinsky-imagesr-2b'].resource
  }
  if (query === 'ultrasharp' || query === 'upscaler-ultrasharp') return ANIMA_PIXEL_UPSCALERS['4x-UltraSharp'].resource
  return query
}

export function animaResultUpscaleSettings(method: AnimaPixelUpscaler, classic = false) {
  const base = { hiresFix: true, hiresOnly: true, hiresScale: method === 'kandinsky-imagesr-2b' ? 2 : ANIMA_HIRES_PRESET.hiresScale, teaCache: false } as const
  return method === '2x-AnimeSharpV2_MoSR_Sharp' || method === 'kandinsky-imagesr-2b'
    ? { ...base, hiresUpscaler: method }
    : { ...ANIMA_HIRES_PRESET, ...base, ...(classic ? { ultraSharpClassic: true } : {}) }
}

export function animaResultSize(metadata: { width: number; height: number; provider?: 'native' | 'comfy'; hiresOnly?: boolean; hiresScale?: number }): string {
  const size = (side: number) => metadata.hiresOnly && metadata.provider !== 'native'
    ? Math.round(side * (metadata.hiresScale ?? ANIMA_HIRES_PRESET.hiresScale) / 8) * 8
    : side
  return `${size(metadata.width)}x${size(metadata.height)}`
}
