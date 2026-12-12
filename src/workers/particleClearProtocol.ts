export type ParticleClearCommand =
  | { kind: 'start'; canvas: OffscreenCanvas; bitmap: ImageBitmap; viewport: [number, number]; rect: [number, number, number, number]; light: boolean; paused: boolean }
  | { kind: 'visibility'; paused: boolean }
  | { kind: 'appearance'; light: boolean }
export type ParticleClearEvent = 'ready' | 'handoff' | 'done' | 'unsupported'
