import assert from 'node:assert/strict'
import test from 'node:test'
import { grayPixels, normalizeMangaPreview } from '../../src/utils/mangaPixelPreview.ts'

test('manga preview retains rounding and processing when WebGL2 cannot start', async () => {
  const sample = new Uint8ClampedArray([1, 2, 2, 255, 252, 254, 255, 255])
  grayPixels(sample, false)
  assert.deepEqual([...sample], [2, 2, 2, 255, 254, 254, 254, 255])

  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement: () => ({ getContext: () => null }),
  } })
  try {
    const canvas = { width: 2, height: 1, toBlob: (callback: BlobCallback) => callback(new Blob(['png'], { type: 'image/png' })) } as HTMLCanvasElement
    let stored = false
    const context = {
      getImageData: () => ({ data: sample }),
      putImageData: () => { stored = true },
    } as unknown as CanvasRenderingContext2D
    const blob = await normalizeMangaPreview(canvas, context, true)
    assert.ok(stored)
    assert.equal(blob.type, 'image/png')
    assert.deepEqual([...sample], [253, 253, 253, 255, 1, 1, 1, 255])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
