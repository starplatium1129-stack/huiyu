// Presentation only. No workspace identity, session, runtime admission or API transport.
export interface DesktopBootVisuals {
  readonly version: 1
  readonly windowRole: 'atelier'
  readonly gatewayOrigin: string | null
  readonly startPage: '/' | '/prompt-builder' | '/gallery' | '/video-studio'
  readonly appearance: Readonly<{
    theme: 'light' | 'dark' | 'system' | 'daylight'
    style: 'atelier' | 'terraria' | 'manga'
    palette: 'default' | 'yozakura'
    motion: 'system' | 'reduce' | 'full'
    reducedGlass: boolean
    glass: 'light' | 'liquid'
    glassTint: number
    atmosphereTint?: number
    readingFont?: 'sans' | 'serif' | 'kai'
    readingDensity?: 'compact' | 'comfortable' | 'relaxed'
    uiLocale: 'zh-CN' | 'en' | 'ja'
  }>
}
