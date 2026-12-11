import { grayLinePixels } from './imagePixels.ts'
import type { CardPreviewImage, ImageJob, ImageOperation, ImageReply } from './imageWorkerProtocol.ts'

async function processImage(operation: ImageOperation): Promise<CardPreviewImage | null> {
  let bitmap: ImageBitmap | undefined
  let canvas: OffscreenCanvas | undefined
  try {
    if (operation.kind === 'thumbnail' && operation.resizeDecode) {
      try {
        bitmap = await createImageBitmap(operation.blob, { resizeWidth: operation.width, resizeQuality: 'high', imageOrientation: 'from-image' })
        // Codecs that apply EXIF rotation last can leave an undersized card.
        if (bitmap.width < operation.width) { bitmap.close(); bitmap = undefined }
      } catch { /* A codec may not support decode-time resizing. */ }
    }
    bitmap ??= await createImageBitmap(operation.blob)
    const scale = operation.kind === 'thumbnail' ? Math.min(1, operation.width / bitmap.width) : 1
    const width = operation.kind === 'thumbnail' ? Math.max(1, Math.round(bitmap.width * scale)) : operation.width
    const height = operation.kind === 'thumbnail' ? Math.max(1, Math.round(bitmap.height * scale)) : operation.height
    canvas = new OffscreenCanvas(width, height)
    const opaque = operation.kind === 'thumbnail' && operation.format === 'image/jpeg'
    const context = canvas.getContext('2d', { alpha: !opaque })
    if (!context) return null
    if (operation.kind !== 'thumbnail') {
      context.fillStyle = operation.kind === 'line-preview' && operation.inverted ? '#000' : '#fff'
      context.fillRect(0, 0, width, height)
    } else {
      context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high'
    }
    if (operation.kind === 'line-preview') context.drawImage(bitmap, 0, 0)
    else context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close(); bitmap = undefined
    if (operation.kind === 'line-preview') {
      const pixels = context.getImageData(0, 0, width, height)
      grayLinePixels(pixels.data, operation.inverted)
      context.putImageData(pixels, 0, 0)
    }
    const options = operation.kind === 'thumbnail'
      ? { type: operation.format, quality: operation.quality } : { type: 'image/png' }
    return { blob: await canvas.convertToBlob(options), width, height }
  } finally {
    bitmap?.close()
    if (canvas) canvas.width = canvas.height = 0
  }
}

const endpoint = self as unknown as {
  onmessage: (event: MessageEvent<ImageJob>) => void
  postMessage: (reply: ImageReply) => void
}
endpoint.onmessage = async ({ data: { id, operation } }) => {
  try { endpoint.postMessage({ id, result: await processImage(operation) }) }
  catch { endpoint.postMessage({ id, result: null }) }
}
