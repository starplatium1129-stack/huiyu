import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { downloadBlob } from '@/utils/artworkDownload'
import { mangaManifest } from '@/api/mangaApi'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { artworkRepository } from '@/storage/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export interface DrawingImage { blob: Blob; width: number; height: number; name: string }
export async function readDrawingSource(url: string, artwork: ArtworkRecord | undefined, signal: AbortSignal): Promise<Blob> {
  if (artwork?.image_id) {
    const blob = await artworkRepository.getImage(artwork.image_id, signal)
    if (blob) return blob
  }
  if (!url) throw new Error(tUtilsDrawing('imgCannotRead'))
  const response = await runtimeFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
  if (!response.ok) throw new Error(tUtilsDrawing('imgFetchFailed', { status: response.status }))
  return response.blob()
}

export async function inspectDrawingImage(blob: Blob, name: string): Promise<DrawingImage> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(blob.type.split(';')[0] || '')) throw new Error(tUtilsDrawing('imgUnsupportedType'))
  if (blob.size > 16 * 1024 * 1024) throw new Error(tUtilsDrawing('imgTooLarge'))
  const bitmap = await createImageBitmap(blob)
  try {
    if (Math.min(bitmap.width, bitmap.height) < mangaManifest.minInputSide) throw new Error(tUtilsDrawing('imgTooSmall'))
    return { blob, name, width: bitmap.width, height: bitmap.height }
  } finally { bitmap.close() }
}
export function drawingInputSize(image: DrawingImage) {
  const scale = Math.min(1, mangaManifest.maxInputSide / Math.max(image.width, image.height),
    Math.sqrt(mangaManifest.maxInputPixels / (image.width * image.height)))
  return { width: Math.floor(image.width * scale), height: Math.floor(image.height * scale), resized: scale < 1 }
}
export async function prepareDrawingImage(image: DrawingImage, resize: boolean, resizeInWorker = false, signal?: AbortSignal): Promise<Blob> {
  const size = drawingInputSize(image)
  if (!size.resized) return image.blob
  if (!resize) throw new Error(tUtilsDrawing('imgExceedsLimit'))
  if (resizeInWorker) return image.blob
  if (Math.min(size.width, size.height) < mangaManifest.minInputSide) throw new Error(tUtilsDrawing('imgAspectTooExtreme'))
  const processed = await import('@/workers/offscreenImages').then(worker => worker.runOffscreenImage({
    kind:'resize-drawing', blob:image.blob, width:size.width, height:size.height,
  }, signal)).catch(() => null)
  signal?.throwIfAborted()
  if (processed) return processed.blob
  const bitmap = await createImageBitmap(image.blob)
  try {
    const canvas = document.createElement('canvas'); canvas.width = size.width; canvas.height = size.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(tUtilsDrawing('imgCopyPrepareFailed'))
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size.width, size.height); ctx.drawImage(bitmap, 0, 0, size.width, size.height)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error(tUtilsDrawing('imgCopyEncodeFailed'))), 'image/png'))
  } finally { bitmap.close() }
}

export async function downloadDrawingPng(blob: Blob, name: string): Promise<boolean> {
  const desktop = getDesktopCapabilities()
  if (desktop) {
    const result = await desktop.saveImage({ data: new Uint8Array(await blob.arrayBuffer()), name })
    if (result.error) throw new Error(result.error)
    return result.saved
  }
  downloadBlob(blob, name)
  return true
}

/** The historical source filename is file metadata, not localized interface text. */
export function canvasSourceFile(blob: Blob): File {
  return new File([blob], tUtilsDrawing('imgCanvasFallback'), { type: blob.type })
}
