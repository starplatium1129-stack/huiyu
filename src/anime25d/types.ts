export interface Anime25DCapabilityItem {
  id: string
  label: string
}

export type IkiSourceKind = 'iki' | 'psd' | 'banana'

export interface Anime25DModelRecord {
  characterId: string
  schemaVersion: 3
  name: string
  sourceKind: IkiSourceKind
  ikiJson: string
  layerCount?: number
  warnings?: string[]
  updatedAt: number
}

/** Legacy v1/v2 IndexedDB record from the previous Anime2.5DRig implementation. */
export interface LegacyAnime25DRecord {
  characterId?: string
  name?: string
  file?: ArrayBuffer
  updatedAt?: number
}

export interface IkiBuildResult {
  serialized: string
  sourceKind: IkiSourceKind
  layerCount: number
  warnings: string[]
}

export interface IkiRuntimeHandle {
  expressions: Anime25DCapabilityItem[]
  motions: Anime25DCapabilityItem[]
  setVisible(visible: boolean): void
  setBattery(onBattery: boolean): void
  setReducedMotion(reduced: boolean): void
  setSpeaking(speaking: boolean): void
  setMouth(value: number): void
  setAudioLevel(level: number, peak?: number): void
  setEmotion(emotion: string): void
  setExpression(id: string): boolean
  playMotion(group: string): boolean
  setGazeTarget(nx: number, ny: number): void
  clearGazeTarget(): void
  resize(): void
  destroy(): void
}
