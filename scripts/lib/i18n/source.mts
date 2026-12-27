import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { relative, resolve, sep } from 'node:path'
import type { SFCTemplateBlock } from '@vue/compiler-sfc'
import type tsType from 'typescript'

const require = createRequire(import.meta.url)
let _ts: typeof tsType | undefined
let _sfc: typeof import('@vue/compiler-sfc') | undefined
export const loadTs = (): typeof tsType => (_ts ??= require('typescript') as typeof tsType)
const loadSfc = () => (_sfc ??= require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc'))

export const han = /\p{Script=Han}/u
const sourceName = /\.(?:vue|[cm]?tsx?)$/i
const declarationName = /\.d\.[cm]?ts$/i
export const displayPath = (file: string): string => relative(process.cwd(), file).split(sep).join('/')
export const slots = (s: string): string[] => [...new Set(Array.from(s.matchAll(/\{(\w+)\}/g), m => m[1]))].sort()
export function collectFiles(path: string): string[] {
  const abs = resolve(path)
  if (!statSync(abs).isDirectory()) {
    if (!sourceName.test(abs) || declarationName.test(abs)) throw Error(`Unsupported source: ${path} (expected a Vue or TypeScript implementation)`)
    return [abs]
  }
  const files: string[] = []
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name, file = resolve(dir, name)
      if (entry.isDirectory()) {
        if (!['.git', 'node_modules', '.cache', 'dist'].includes(name)) walk(file)
      } else if (entry.isFile() && sourceName.test(name) && !declarationName.test(name)) files.push(file)
    }
  }
  walk(abs)
  if (!files.length) throw Error(`No Vue/TypeScript implementation files in ${path}`)
  return files.sort()
}

export interface Script { sf: tsType.SourceFile; base: number }
export interface Document {
  file: string; path: string; text: string; template?: SFCTemplateBlock; scripts: Script[]
  at: (offset: number) => { line: number; column: number }
}
export type Problem = (file: string, line: number, message: string) => void
export function scriptFile(file: string, text: string, lang: string): tsType.SourceFile {
  const ts = loadTs()
  const kind = lang === 'tsx' ? ts.ScriptKind.TSX : lang === 'jsx' ? ts.ScriptKind.JSX : lang === 'js' ? ts.ScriptKind.JS : ts.ScriptKind.TS
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
}
export function readDoc(file: string, problem: Problem): Document {
  const ts = loadTs()
  const text = readFileSync(file, 'utf8'), path = displayPath(file)
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  const at = (offset: number) => {
    let low = 0, high = starts.length
    while (low + 1 < high) {
      const mid = (low + high) >>> 1
      if (starts[mid] <= offset) low = mid
      else high = mid
    }
    return { line: low + 1, column: offset - starts[low] + 1 }
  }
  const doc: Document = { file, path, text, at, scripts: [] }
  function script(body: string, base: number, lang: string): void {
    if (!['js', 'ts', 'tsx', 'jsx'].includes(lang)) { problem(path, at(base).line, `Unsupported script language: ${lang}`); return }
    const sf = scriptFile(file, body, lang)
    // createSourceFile exposes the parser's diagnostics without constructing a Program/type checker.
    for (const d of (sf as tsType.SourceFile & { parseDiagnostics: readonly tsType.Diagnostic[] }).parseDiagnostics)
      problem(path, at(base + (d.start ?? 0)).line, ts.flattenDiagnosticMessageText(d.messageText, ' '))
    doc.scripts.push({ sf, base })
  }
  if (!file.endsWith('.vue')) script(text, 0, file.endsWith('tsx') ? 'tsx' : 'ts')
  else {
    const { descriptor, errors } = loadSfc().parse(text, { filename: file, sourceMap: false })
    for (const error of errors) {
      const e = typeof error === 'string' ? { message: error } : error
      const loc = (e as { loc?: { start?: { line?: number } } }).loc
      problem(path, loc?.start?.line || 1, e.message)
    }
    const t = descriptor.template
    if (t?.src || (t?.lang && t.lang !== 'html') || (t && !t.ast))
      problem(path, t.loc.start.line, 'External, preprocessed or unparsed Vue template: inventory incomplete')
    else if (t) doc.template = t
    for (const b of [descriptor.script, descriptor.scriptSetup]) if (b) {
      if (b.src) problem(path, b.loc.start.line, 'External Vue script: inventory incomplete')
      else script(b.content, b.loc.start.offset, b.lang || 'js')
    }
  }
  return doc
}
export function unbox<T extends tsType.Expression>(node: T): tsType.Expression {
  const ts = loadTs()
  let n: tsType.Expression = node
  while (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n) ||
         ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)) n = n.expression
  return n
}
export function staticName(n: tsType.Node | undefined): string | undefined {
  const ts = loadTs()
  return n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) ? n.text : undefined
}
