interface ImageDecoderLike {
  decode(): Promise<{ image: VideoFrame }>
  close(): void
}

type ImageDecoderCtor = new (init: { type: string; data: Uint8Array }) => ImageDecoderLike

interface DecodedImageSource {
  source: VideoFrame | ImageBitmap
  width: number
  height: number
  close(): void
}

export async function decodeJpegZeroCopy(payload: Uint8Array): Promise<DecodedImageSource | null> {
  const Decoder = (globalThis as typeof globalThis & { ImageDecoder?: ImageDecoderCtor }).ImageDecoder
  if (typeof Decoder === 'function') {
    let decoder: ImageDecoderLike | null = null
    try {
      decoder = new Decoder({ type: 'image/jpeg', data: payload })
      const result = await decoder.decode()
      const frame = result.image
      const width = frame.displayWidth || frame.codedWidth
      const height = frame.displayHeight || frame.codedHeight
      decoder.close()
      decoder = null
      if (width > 0 && height > 0) {
        return {
          source: frame,
          width,
          height,
          close() { frame.close() },
        }
      }
      frame.close()
    } catch {
      decoder?.close()
    }
  }
  if (typeof createImageBitmap === 'function') {
    // Copy slice into a Blob only if WebCodecs ImageDecoder is absent.
    const view = new Uint8Array(payload.byteLength)
    view.set(payload)
    const bitmap = await createImageBitmap(new Blob([view], { type: 'image/jpeg' }))
    if (bitmap.width > 0 && bitmap.height > 0) {
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() { bitmap.close() },
      }
    }
    bitmap.close()
  }
  return null
}
