import type { PreviewThemeStyle, SamplerPreviewPalette } from './types.ts'

export const DEFAULT_LIGHT_PALETTE: SamplerPreviewPalette = {
  paper: [0.992, 0.984, 0.969],
  ink: [0.106, 0.094, 0.102],
  accent: [0.620, 0.239, 0.369],
  secondary: [0.510, 0.325, 0.078],
}

export const DEFAULT_DARK_PALETTE: SamplerPreviewPalette = {
  paper: [0.082, 0.094, 0.122],
  ink: [0.957, 0.937, 0.914],
  accent: [0.922, 0.643, 0.722],
  secondary: [0.949, 0.733, 0.408],
}

export function themeStyleCode(style: PreviewThemeStyle): number {
  if (style === 'manga') return 1
  if (style === 'terraria') return 2
  return 0
}

export function rgbTupleCss(rgb: [number, number, number], alpha?: number): string {
  const r = Math.round(Math.max(0, Math.min(1, rgb[0])) * 255)
  const g = Math.round(Math.max(0, Math.min(1, rgb[1])) * 255)
  const b = Math.round(Math.max(0, Math.min(1, rgb[2])) * 255)
  return alpha === undefined ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`
}
