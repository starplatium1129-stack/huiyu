export { isPng } from './imageMedia'
import { isPng } from './imageMedia'
import { crc32 } from './crc32'

interface GenerationMetadata {
  prompt?: string
  negative?: string
  steps?: number
  sampler?: string
  cfg?: number
  seed?: number | string
  size?: string
  model?: string
  character?: string
  [key: string]: unknown
}

/** 格式化为 A1111 / Civitai 通用 parameters 文本块 */
export function formatA1111Parameters(meta: GenerationMetadata): string {
  const parts: string[] = []
  if (meta.prompt) parts.push(meta.prompt.trim())
  if (meta.negative) parts.push(`Negative prompt: ${meta.negative.trim()}`)

  const params: string[] = []
  if (meta.steps !== undefined) params.push(`Steps: ${meta.steps}`)
  if (meta.sampler) params.push(`Sampler: ${meta.sampler}`)
  if (meta.cfg !== undefined) params.push(`CFG scale: ${meta.cfg}`)
  if (meta.seed !== undefined) params.push(`Seed: ${meta.seed}`)
  if (meta.size) params.push(`Size: ${meta.size}`)
  if (meta.model) params.push(`Model: ${meta.model}`)
  if (meta.character) params.push(`Character: ${meta.character}`)

  if (params.length > 0) parts.push(params.join(', '))
  return parts.join('\n')
}

function buildPngTextChunk(parametersText: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const keyBytes = encoder.encode('parameters')
  const valBytes = encoder.encode(parametersText)

  // Chunk Data: keyword + null byte + text
  const chunkData = new Uint8Array(keyBytes.length + 1 + valBytes.length)
  chunkData.set(keyBytes, 0)
  chunkData[keyBytes.length] = 0
  chunkData.set(valBytes, keyBytes.length + 1)

  // Chunk Type: "tEXt"
  const typeBytes = encoder.encode('tEXt')

  // CRC input: Type + Data
  const crcInput = new Uint8Array(typeBytes.length + chunkData.length)
  crcInput.set(typeBytes, 0)
  crcInput.set(chunkData, typeBytes.length)
  const chunkCrc = crc32(crcInput)

  // Total Chunk: Length (4) + Type (4) + Data (N) + CRC (4)
  const chunkLength = chunkData.length
  const totalChunk = new Uint8Array(4 + 4 + chunkLength + 4)
  const view = new DataView(totalChunk.buffer)
  view.setUint32(0, chunkLength, false)
  totalChunk.set(typeBytes, 4)
  totalChunk.set(chunkData, 8)
  view.setUint32(8 + chunkLength, chunkCrc, false)
  return totalChunk
}

function ihdrInsertPosition(headerBuffer: ArrayBuffer, totalBytes: number): number | null {
  if (!isPng(headerBuffer) || headerBuffer.byteLength < 16) return null
  const headBytes = new Uint8Array(headerBuffer, 12, 4)
  // Verify first chunk is IHDR (0x49 0x48 0x44 0x52)
  if (headBytes[0] !== 0x49 || headBytes[1] !== 0x48 || headBytes[2] !== 0x44 || headBytes[3] !== 0x52) return null
  const ihdrLen = new DataView(headerBuffer).getUint32(8, false)
  const insertPos = 8 + 8 + ihdrLen + 4 // 8 header + 4 len + 4 type + ihdrLen + 4 crc
  return insertPos <= totalBytes ? insertPos : null
}

/** 在 PNG 文件中注入 tEXt parameters 数据段并返回新的 Uint8Array */
export function injectPngMetadata(pngBuffer: ArrayBuffer, parametersText: string): Uint8Array<ArrayBuffer> {
  const insertPos = ihdrInsertPosition(pngBuffer, pngBuffer.byteLength)
  if (insertPos === null) return new Uint8Array(pngBuffer)

  const totalChunk = buildPngTextChunk(parametersText)
  const source = new Uint8Array(pngBuffer)
  const result = new Uint8Array(source.length + totalChunk.length)
  result.set(source.subarray(0, insertPos), 0)
  result.set(totalChunk, insertPos)
  result.set(source.subarray(insertPos), insertPos + totalChunk.length)

  return result
}

/**
 * Zero-copy PNG metadata injection for Blob outputs: reads only the first 32 bytes
 * to locate the end of IHDR, then slices and concatenates the original Blob by reference.
 */
export async function injectPngMetadataBlob(blob: Blob, parametersText: string): Promise<Blob | null> {
  if (blob.size < 33) return null
  const head = await blob.slice(0, 32).arrayBuffer()
  const insertPos = ihdrInsertPosition(head, blob.size)
  if (insertPos === null) return null
  const textChunk = buildPngTextChunk(parametersText)
  return new Blob([blob.slice(0, insertPos), textChunk, blob.slice(insertPos)], { type: 'image/png' })
}
