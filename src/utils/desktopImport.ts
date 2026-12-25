import { artworkRepository } from '../storage/artworkRepository'
import { imageFormat, withImageMime, imageBlobDigest } from './imageMedia'
import type { ArtworkRecord } from '../types/artwork.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

const MAX_IMPORT_BATCH = 8
const MAX_IMPORT_BYTES = 24 * 1024 * 1024

interface ImportResult { imported: number; skipped: number; pending: string[] }
export interface ImportSourceFile { name: string; size: number; type: string; blob: Blob }

function isImageFile(file: ImportSourceFile): boolean {
  return (/^image\/(?:png|jpeg|webp|gif|bmp|avif)$/i.test(file.type) || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name))
    && file.size > 0 && file.size <= MAX_IMPORT_BYTES
}

function filterImageFiles(files: readonly ImportSourceFile[]): ImportSourceFile[] {
  return files.filter(isImageFile).slice(0, MAX_IMPORT_BATCH)
}

function buildImportedRecord(
  file: ImportSourceFile,
  imageId: string,
  measured: { width: number | null; height: number | null },
): ArtworkRecord {
  const now = Date.now()
  const size = measured.width && measured.height ? `${measured.width}×${measured.height}` : tUtilsDrawing('importLocal')
  return {
    id: `local-${crypto.randomUUID()}`,
    timestamp: now,
    prompt: tUtilsDrawing('importLocalNamed', { name: file.name.replace(/\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i, '') }),
    size,
    width: measured.width,
    height: measured.height,
    rating: {},
    favorite: false,
    image_id: imageId,
    image_url: '',
    version: 1,
  }
}

let importing = false

/** Direct local image import without 2-phase journal or navigator.locks. */
export async function importLocalImages(files: readonly ImportSourceFile[]): Promise<ImportResult> {
  if (importing) throw new Error(tUtilsDrawing('importInProgress'))
  const candidates = filterImageFiles(files.map(file => ({ ...file })))
  let imported = 0
  let skipped = files.length - candidates.length
  const workspaceMode = Boolean(artworkRepository.getWorkspaceMediaReference)
  importing = true
  try {
    const { measureImageBlob } = await import('./imageThumb')
    for (const file of candidates) {
      let blob: Blob
      try {
        const header = await file.blob.slice(0, 12).arrayBuffer()
        const format = imageFormat(header)
        if (workspaceMode && format.mime === 'image/bmp') {
          skipped++
          continue
        }
        blob = await withImageMime(file.blob, format.mime)
      } catch (error) {
        console.warn('[local-image-import] file rejected before upload', error)
        skipped++
        continue
      }
      const measured = await measureImageBlob(blob)
      const digest = await imageBlobDigest(blob, () => {})
      const alias = `image-${crypto.randomUUID()}`
      const name = file.name.slice(0, 1024) || tUtilsDrawing('importLocalImageFallback')
      const input = {
        operationId: `local-import:${crypto.randomUUID()}`,
        artwork: buildImportedRecord({ ...file, name }, alias, measured),
        media: { alias, sha256: digest.sha256, bytes: blob.size, mime: blob.type },
      }
      const outcome = await artworkRepository.withStaging(() =>
        artworkRepository.resolveArtworkImport(input, { kind: 'save', blob }, { check: () => {} }),
      )
      if (outcome === 'saved') imported++
    }
    return { imported, skipped, pending: [] }
  } finally {
    importing = false
  }
}
