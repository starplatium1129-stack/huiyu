import type { ShmDecodedHeader } from '../webviewShmProtocol.ts'

export type PreviewThemeStyle = 'atelier' | 'manga' | 'terraria'

export interface SamplerPreviewPalette {
  paper: [number, number, number]
  ink: [number, number, number]
  accent: [number, number, number]
  secondary: [number, number, number]
}

export interface SamplerPreviewOptions {
  getAmbientCanvas?: () => HTMLCanvasElement | null
  onDimensions?: (width: number, height: number) => void
  onDominantColor?: (cssRgb: string | null) => void
}

export interface SamplerPreviewEffectState {
  clarity?: number
  progress?: number | null
  decoding?: boolean
  darkMode?: boolean
  themeStyle?: PreviewThemeStyle
  palette?: SamplerPreviewPalette
  animate?: boolean
}

export interface SamplerPreviewRenderer {
  readonly backend: 'webgpu' | 'canvas2d' | 'uninitialized'
  readonly hasFinalFrame: boolean
  renderStandby(aspect: number): Promise<boolean>
  resetStandby(aspect: number): Promise<boolean>
  renderShmFrame(payload: Uint8Array, header: ShmDecodedHeader): Promise<boolean>
  renderImageUrl(url: string): Promise<boolean>
  handoverFinalImage(source: HTMLImageElement): Promise<boolean>
  setEffectState(state: SamplerPreviewEffectState): void
  pause(): void
  clear(): void
  dispose(): void
}
