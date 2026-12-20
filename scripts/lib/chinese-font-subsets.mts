import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { normalizePath, type Plugin } from 'vite'

const request = /^virtual:huiyu-noto-(?:common-(400|600|700)|supplemental-([1-3]))\.css$/
const weights = ['400', '600', '700'] as const
// Match ordinary Chinese and Home/navigation labels by glyph, not by the
// upstream's changeable shard numbers. These are hints, never a coverage limit.
const commonGlyphs = new Set(Array.from('的了是在我有和不人这一个为上来时你说以要地生到作出可于种能对后年当中把喜欢的角色画进你的故事首页画室创作作品角色房间灵感设置保存取消搜索最近继续浏览换语言绘遇绫地宁宁四季夏目恢复。', c => c.codePointAt(0)!))

function codePoints(declaration: string) {
  const points = new Set<number>()
  for (const token of declaration.split(',')) {
    const m = /^U\+([0-9a-f?]+)(?:-([0-9a-f]+))?$/i.exec(token.trim())
    if (!m) throw new Error(`Unexpected Noto Sans SC unicode range: ${token}`)
    const first = parseInt(m[1].replaceAll('?', '0'), 16), last = parseInt(m[2] || m[1].replaceAll('?', 'F'), 16)
    if (first > last || last > 0x10ffff) throw new Error(`Invalid Noto Sans SC range: ${token}`)
    for (let cp = first; cp <= last; cp++) points.add(cp)
  }
  return points
}

function partition(css: string) {
  const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map(([, body]) => {
    const range = /\bunicode-range\s*:\s*([^;]+);/i.exec(body)?.[1]
    const file = /url\((['"]?)(\.\/files\/[^\s)'"]+\.woff2)\1\)\s*format\(['"]woff2['"]\)/i.exec(body)?.[2]
    if (!range || !file) throw new Error('Noto Sans SC must supply a ranged, WOFF2-backed font face')
    return { points: codePoints(range), common: false,
      // Vite otherwise embeds short WOFF and WOFF2 files as base64 in each CSS
      // payload. The browser should request only the fonts the page actually uses.
      css: `@font-face {${body.replace(/\bsrc\s*:[^;]+;/, `src: url("${file}?no-inline") format("woff2");`)}}` }
  })
  const used = new Set(commonGlyphs)
  // Punctuation overlaps across several CJK and Latin shards. Keep overlapping
  // faces together and in upstream order, so the new CSS files cannot reverse
  // the winner or fallback ordering for ANY code point, including rare Han.
  let changed: boolean
  do {
    changed = false
    for (const face of faces) {
      if (face.common) continue
      for (const p of face.points) if (used.has(p)) {
        face.common = changed = true
        for (const cp of face.points) used.add(cp)
        break
      }
    }
  } while (changed)
  if (!faces.some(f => f.common) || !faces.some(f => !f.common)) throw new Error('Review changed Noto Sans SC subset layout')
  return {
    common: faces.filter(f => f.common).map(f => f.css).join('\n'),
    supplemental: faces.filter(f => !f.common).map(f => f.css),
  }
}

/** Derive six lazy stylesheets from the installed font, without copying character tables or font binaries. */
export function chineseFontSubsets(): Plugin {
  const ids = new Map<string, { files: string[]; batch: number }>()
  const sheets = new Map<string, ReturnType<typeof partition>>()
  let fromRoot = createRequire(import.meta.url)
  return {
    name: 'huiyu-chinese-font-subsets', enforce: 'pre',
    configResolved(config) { fromRoot = createRequire(resolve(config.root, 'package.json')) },
    resolveId(source) {
      const match = request.exec(source)
      if (!match) return
      const files = (match[1] ? [match[1]] : weights).map(w => normalizePath(fromRoot.resolve(`@fontsource/noto-sans-sc/${w}.css`)))
      // Its real parent lets Vite resolve WOFF2 URLs in dev, web and file-relative desktop builds.
      const id = normalizePath(join(dirname(files[0]), source.slice('virtual:'.length)))
      ids.set(id, { files, batch: Number(match[2] || 0) })
      return id
    },
    load(id) {
      const entry = ids.get(id.split('?', 1)[0])
      if (!entry) return
      return entry.files.map(file => {
        this.addWatchFile(file)
        if (!sheets.has(file)) sheets.set(file, partition(readFileSync(file, 'utf8')))
        const sheet = sheets.get(file)!
        if (!entry.batch) return sheet.common
        // Batch cold shards across weights: Brotli sees the repeated exact
        // Unicode ranges in ONE response, without publishing 216 rules at once.
        // Batches load in source order; weights never compete with each other.
        const count = sheet.supplemental.length
        return sheet.supplemental.slice(Math.floor(count * (entry.batch - 1) / 3), Math.floor(count * entry.batch / 3)).join('\n')
      }).join('\n')
    },
    watchChange(id) { sheets.delete(id) },
  }
}
