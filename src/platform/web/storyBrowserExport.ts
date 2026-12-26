import { downloadBlob } from '@/utils/artworkDownload'
import { decodeStoryChapter, storyMediaType, type StoryChapter, type StoryLine } from '@/application/story/storyChapter'
import { renderStoryHtml, type StoryHtmlAppearance } from '@/application/story/storyHtml'
import { tPlatformRuntime } from '@/i18n/platformRuntime'

const fileTitle = (title: string) => title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/g, '').slice(0,80) || tPlatformRuntime('sbDefaultTitle')
function dataUri(blob: Blob, mime: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const reader = new FileReader()
    const abort = () => reader.abort()
    signal.addEventListener('abort', abort, { once: true })
    const finish = () => signal.removeEventListener('abort', abort)
    reader.onload = () => {
      finish()
      const value = String(reader.result)
      resolve(`data:${mime};base64,${value.slice(value.indexOf(',') + 1)}`)
    }
    reader.onerror = () => { finish(); reject(reader.error ?? new Error(tPlatformRuntime('sbAssetUnreadable'))) }
    reader.onabort = () => { finish(); reject(signal.reason) }
    reader.readAsDataURL(blob)
  })
}

export async function downloadStoryHtml(source: StoryChapter, signal: AbortSignal, check: () => void, appearance: StoryHtmlAppearance) {
  const chapter = decodeStoryChapter(source)
  const assets: Record<string, string> = Object.create(null)
  for (const item of chapter.media) {
    const mime = storyMediaType(item.kind, item.blob.type)
    if (mime) assets[item.id] = await dataUri(item.blob, mime, signal)
  }
  const html = renderStoryHtml(chapter, assets, appearance)
  signal.throwIfAborted(); check()
  downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), fileTitle(chapter.title) + '.html')
}

const comicWidth = 960
const maxPageHeight = 6800
const pad = 36
const blockPadding = 22
const pictureHeight = 194
const baseline = 31
const bodyFont = '22px system-ui, sans-serif'

function wrap(ctx: CanvasRenderingContext2D, source: string, width: number) {
  const lines: string[] = []
  const paragraphs = source.split('\n')
  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p]!
    if (!para) {
      lines.push('')
      continue
    }
    const chars = Array.from(para)
    let start = 0
    while (start < chars.length) {
      const rest = chars.slice(start).join('')
      if (ctx.measureText(rest).width <= width) {
        lines.push(rest)
        break
      }
      // Binary search the longest prefix fitting `width` (~O(log L) measureText calls per line instead of O(L)).
      let lo = 1
      let hi = chars.length - start
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1
        if (ctx.measureText(chars.slice(start, start + mid).join('')).width <= width) lo = mid
        else hi = mid - 1
      }
      lines.push(chars.slice(start, start + lo).join(''))
      start += lo
    }
  }
  return lines.length ? lines : ['']
}
interface ComicPanel { line: StoryLine; wraps: string[]; imageId?: string; portraitId?: string; height: number }
function comicPages(chapter: StoryChapter, ctx: CanvasRenderingContext2D): ComicPanel[][] {
  ctx.font = bodyFont
  const pages: ComicPanel[][] = [[]]
  let used = 0
  for (const line of chapter.lines) {
    const wraps = wrap(ctx, line.text, comicWidth - (pad + blockPadding) * 2)
    for (let start = 0; start < wraps.length; start += 42) {
      const imageId = start === 0 ? line.imageIds[0] : undefined
      const portraitId = start === 0 ? line.portraitId : undefined
      const part = wraps.slice(start, start + 42)
      const height = 100 + part.length * baseline + (imageId || portraitId ? pictureHeight : 0)
      if (used + height > maxPageHeight - 150) { pages.push([]); used = 0 }
      pages.at(-1)!.push({ line, wraps: part, imageId, portraitId, height })
      used += height + 14
    }
  }
  return pages
}
async function paint(ctx: CanvasRenderingContext2D, blob: Blob | undefined, x: number, y: number, w: number, h: number) {
  if (!blob) return
  try {
    const bitmap = await createImageBitmap(blob)
    try {
      const scale = Math.min(w / bitmap.width, h / bitmap.height)
      const width = bitmap.width * scale, height = bitmap.height * scale
      ctx.drawImage(bitmap, x + (w - width) / 2, y + (h - height) / 2, width, height)
    } finally { bitmap.close() }
  } catch { /* Text remains readable if a saved picture cannot be decoded on this device. */ }
}

export async function downloadStoryComic(source: StoryChapter, signal: AbortSignal, pixel: boolean, check: () => void): Promise<number> {
  const chapter = decodeStoryChapter(source)
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error(tPlatformRuntime('sbCanvasFailed'))
  const pages = comicPages(chapter, ctx), assets = new Map(chapter.media.map(item => [item.id, item.blob]))
  const skin = pixel ? { page:'#eee4bd', block:'#fff4d7', border:'#6e5535', ink:'#292217', muted:'#514631' }
    : { page:'#211e2a', block:'#302a3b', border:'#9f86aa', ink:'#fff6ed', muted:'#e2d6ec' }
  const exports: Blob[] = []
  for (const [page, panels] of pages.entries()) {
    signal.throwIfAborted()
    canvas.width = comicWidth
    canvas.height = 120 + panels.reduce((n, panel) => n + panel.height + 14, 0)
    ctx.fillStyle = skin.page; ctx.fillRect(0,0,canvas.width,canvas.height)
    ctx.fillStyle = skin.ink; ctx.font = 'bold 30px system-ui, sans-serif'
    ctx.fillText(chapter.title, pad, 52, comicWidth - 2 * pad)
    ctx.fillStyle = skin.muted; ctx.font = '17px system-ui, sans-serif'
    ctx.fillText(tPlatformRuntime('sbComicHeader', { page: page + 1, total: pages.length }), pad, 79)
    let y = 100
    for (const panel of panels) {
      signal.throwIfAborted()
      const x = pad + blockPadding, contentW = canvas.width - x * 2
      ctx.fillStyle = skin.block; ctx.fillRect(pad,y,canvas.width - 2 * pad,panel.height)
      ctx.strokeStyle = skin.border; ctx.lineWidth = pixel ? 3 : 1; ctx.strokeRect(pad,y,canvas.width - 2 * pad,panel.height)
      ctx.fillStyle = skin.ink; ctx.font = 'bold 23px system-ui, sans-serif'
      ctx.fillText(panel.line.speaker,x,y + 35,contentW)
      ctx.fillStyle = skin.muted; ctx.font = '17px system-ui, sans-serif'
      ctx.fillText([panel.line.location,panel.line.outfit,panel.line.mood].filter(Boolean).join(' · '),x,y + 62,contentW)
      let textY = y + 88
      if (panel.imageId || panel.portraitId) {
        const half = panel.imageId && panel.portraitId ? contentW / 2 : contentW
        if (panel.imageId) await paint(ctx, assets.get(panel.imageId), x, textY - 13, half, pictureHeight - 22)
        if (panel.portraitId) await paint(ctx, assets.get(panel.portraitId), x + (panel.imageId ? half : 0), textY - 13, half, pictureHeight - 22)
        textY += pictureHeight
      }
      ctx.fillStyle = skin.ink; ctx.font = bodyFont
      panel.wraps.forEach((row, i) => ctx.fillText(row,x,textY + i * baseline,contentW))
      y += panel.height + 14
    }
    const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!image?.size) throw new Error(tPlatformRuntime('sbEncodeFailed'))
    exports.push(image)
  }
  signal.throwIfAborted(); check()
  for (const [i, image] of exports.entries()) {
    if (exports.length === 1) downloadBlob(image, tPlatformRuntime('sbFileSingle', { title: fileTitle(chapter.title) }))
    else downloadBlob(image, tPlatformRuntime('sbFilePaged', { title: fileTitle(chapter.title), page: i + 1 }))
  }
  return exports.length
}
