import type { ArtworkRecord } from '../../types/artwork.ts'

export interface ArtworkImportInput {
  operationId: string
  artwork: ArtworkRecord
  media: { alias: string; sha256: string; bytes: number; mime: string }
}

export type ArtworkImportOutcome = 'saved' | 'not-live' | 'aborted' | 'superseded'
export type ArtworkImportCommand = { kind: 'save'; blob?: Blob } | { kind: 'abort' }
export interface ArtworkImportAccess { check(): void }
