import { basename, extname } from 'node:path'
import { createRequire } from 'node:module'
import type { ElementNode, TemplateChildNode } from '@vue/compiler-dom'
import type tsType from 'typescript'
import { han, loadTs, scriptFile, slots, staticName, unbox, type Document, type Problem, type Script } from './source.mts'

const require = createRequire(import.meta.url)
let _compilerDom: typeof import('@vue/compiler-dom') | undefined
const loadCompilerDom = () => (_compilerDom ??= require('@vue/compiler-dom') as typeof import('@vue/compiler-dom'))

export interface Hit {
  file: string; line: number; column: number; offset: number; kind: string; text: string
  suggestedKey: string; placeholders: string[]
}
export interface IgnoredHit extends Hit { reason: string }
export type Range = readonly [number, number]

const DIRECTIVE_RE = /(?:<!--\s*(i18n-ignore)(?::\s*(.*?))?\s*-->|\/\*\s*(i18n-ignore)(?::\s*(.*?))?\s*\*\/|(?<!:)\/\/\s*(i18n-ignore)(?::\s*(.*))?$)/i

/**
 * Parse single-line non-UI exemptions:
 *   // i18n-ignore: <reason>
 *   /* i18n-ignore: <reason> *\/
 *   <!-- i18n-ignore: <reason> -->
 * Inline directives apply only to that line; standalone comment lines apply only to the next line.
 * Bare directives without a non-empty reason are reported as errors and never suppress hits.
 */
export function parseIgnoreDirectives(doc: Document, problem?: Problem): Map<number, string> {
  const map = new Map<number, string>()
  const lines = doc.text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.replace(/\r$/, '')
    if (!raw.includes('i18n-ignore')) continue
    const match = raw.match(DIRECTIVE_RE)
    if (!match) continue
    const lineNo = i + 1
    const reason = (match[2] ?? match[4] ?? match[6] ?? '').trim()
    if (!reason) {
      problem?.(doc.path, lineNo, 'i18n-ignore requires a non-empty reason (use "i18n-ignore: <reason>")')
      continue
    }
    const before = raw.slice(0, match.index ?? 0).trim()
    const targetLine = before.length > 0 ? lineNo : lineNo + 1
    map.set(targetLine, reason)
  }
  return map
}
const normalize = (s: string) => s.trim()
const displayAttrs = new Set(['title', 'placeholder', 'alt', 'label', 'message', 'description', 'hint', 'caption',
  'tooltip', 'eyebrow', 'heading', 'subtitle', 'summary', 'text', 'aria-label', 'aria-description', 'aria-valuetext'])
const labelAttr = (s: string): boolean => displayAttrs.has(s.toLowerCase()) ||
  /(?:-(?:label|title|hint|text|placeholder|description|caption)|(?:Label|Title|Hint|Text|Placeholder|Description|Caption))$/.test(s)
const techProp = /^(?:(?:[a-z]+_)*(?:id|key|path|url|class|regex)|id|key|slug|class(?:es|Name)?|style|href|src|url|path|selector|pattern|regex|testId|data-testid|event|eventName|routeName|mimeType|queryKey|storageKey|commandId|keywords|searchAliases|searchTerms|modelId|fileName)$/i
const nonUiString = /^(?:(?:(?:https?|wss?|ftp|data|file|mailto|blob):|\/\/|\.\.?\/|[A-Za-z]:[\\/]|\/(?:api|assets|models|src|data)\/)\S+)$/iu
const technicalCalls = new Set(['querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'matches', 'closest', 'fetch', 'RegExp', 'URL', 'require', 'debug', 'trace'])
const technicalFirst = new Set(['emit', '$emit', 'dispatchEvent', 'addEventListener', 'removeEventListener', 'setItem', 'getItem', 'removeItem', 'getAttribute', 'hasAttribute', 'has', 'startsWith', 'endsWith', 'includes', 'indexOf', 'match', 'matchAll', 'replace', 'replaceAll'])
let _comparisons: Set<tsType.SyntaxKind> | undefined
function getComparisons(): Set<tsType.SyntaxKind> {
  if (!_comparisons) {
    const ts = loadTs()
    _comparisons = new Set<tsType.SyntaxKind>([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.InKeyword])
  }
  return _comparisons
}
function callee(n: tsType.Expression): string {
  const ts = loadTs()
  return ts.isPropertyAccessExpression(n) ? n.name.text : (staticName(n) ?? '')
}
function mutedCall(n: tsType.Expression): boolean {
  const ts = loadTs()
  const path = n.getText().replace(/\?\./g, '.').replace(/\s/g, '')
  return n.kind === ts.SyntaxKind.ImportKeyword || technicalCalls.has(callee(n)) ||
    /^(?:(?:window|globalThis)\.)?(?:console|logger|debugLog)(?:\.|\[|$)/.test(path) ||
    /(?:^|\.)classList\.(?:add|remove|toggle|replace|contains)$|\.style\.(?:setProperty|getPropertyValue)$/.test(path)
}
function isIgnoredChild(n: tsType.Node): boolean {
  const ts = loadTs()
  const p = n.parent
  if (!p) return false
  if ((ts.isPropertyAssignment(p) || ts.isBindingElement(p) || ts.isPropertyDeclaration(p) ||
       ts.isModuleDeclaration(p) || ts.isEnumMember(p) || ts.isMethodDeclaration(p)) && p.name === n) return true
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isVariableDeclaration(p)) && p.initializer === n && techProp.test(staticName(p.name) || '')) return true
  if (ts.isElementAccessExpression(p) && p.argumentExpression === n) return true
  if ((ts.isCaseClause(p) || ts.isComputedPropertyName(p)) && p.expression === n) return true
  if (ts.isBinaryExpression(p) && getComparisons().has(p.operatorToken.kind)) return true
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === n) {
    const left = unbox(p.left)
    if (ts.isPropertyAccessExpression(left) && techProp.test(left.name.text)) return true
  }
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments) {
    if (p.arguments[0] === n && technicalFirst.has(callee(p.expression))) return true
    if (callee(p.expression) === 'setAttribute') {
      const name = p.arguments[0]
      if (n === name || (name && ts.isStringLiteral(name) && !labelAttr(name.text))) return true
    }
  }
  return false
}
function hintAt(n: tsType.Node): string {
  const ts = loadTs()
  for (let edge: tsType.Node | undefined = n; edge && !ts.isSourceFile(edge); edge = edge.parent) {
    if (ts.isPropertyAssignment(edge) || ts.isVariableDeclaration(edge) || ts.isFunctionDeclaration(edge) || ts.isMethodDeclaration(edge)) {
      const name = staticName(edge.name)
      if (name && /^[a-z][a-z\d]*$/i.test(name)) return name
    }
    if (ts.isCallExpression(edge) && callee(edge.expression)) return callee(edge.expression)
  }
  return 'text'
}
class Bindings {
  readonly byExpr = new Map<string, string>()
  token(raw: string): string {
    const identity = raw.trim()
    let key = this.byExpr.get(identity)
    if (!key) {
      const fields = identity.match(/^[a-zA-Z_$][\w$]*(?:\??\.[\w$]+)*$/)?.[0].split(/\??\./)
      const label = fields?.filter(p => p !== 'value').at(-1)?.replace(/\W/g, '') || 'value'
      key = label
      const used = new Set(this.byExpr.values())
      for (let i = 2; used.has(key); i++) key = `${label}${i}`
      this.byExpr.set(identity, key)
    }
    return `{${key}}`
  }
}
function suggestion(file: string, context: string, text: string): string {
  const domain = basename(file, extname(file)).replace(/View$/, '').replace(/[^\w]/g, '').replace(/^./, c => c.toLowerCase()) || 'ui'
  const field = context.replace(/[^\w]+(.)?/g, (_, c: string | undefined) => c?.toUpperCase() || '').replace(/^./, c => c.toLowerCase()) || 'text'
  // Location-independent suffix: moving lines doesn't invalidate a translator's work list.
  let hash = 2166136261
  for (const c of text) hash = Math.imul(hash ^ c.codePointAt(0)!, 16777619)
  return `${domain}.${field}_${(hash >>> 0).toString(36)}`
}

export function extract(doc: Document, catalogRanges: Range[]): Hit[] {
  const ts = loadTs()
  const { NodeTypes } = loadCompilerDom()
  const hits: Hit[] = []
  function hit(offset: number, raw: string, kind: string, hint: string): void {
    const text = normalize(raw)
    if (!han.test(text) || nonUiString.test(text)) return
    hits.push({ file: doc.path, ...doc.at(offset), offset, kind, text, suggestedKey: suggestion(doc.path, hint, text), placeholders: slots(text) })
  }
  function scan({sf, base}: Script, kind: string, hint?: string): void {
    function visit(n: tsType.Node): void {
      if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ||
          ts.isEnumDeclaration(n) || isIgnoredChild(n)) return
      if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && mutedCall(n.expression)) return
      if (ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n)) {
        const start = base + n.getStart(sf)
        if (catalogRanges.some(([lo, hi]) => lo <= start && base+n.end <= hi)) return
      }
      if (ts.isStringLiteralLike(n)) { hit(base + n.getStart(sf), n.text, kind, hint || hintAt(n)); return }
      if (ts.isTemplateExpression(n)) {
        const binds = new Bindings()
        const text = n.head.text + n.templateSpans.map(s => binds.token(s.expression.getText(sf)) + s.literal.text).join('')
        hit(base + n.getStart(sf), text, kind, hint || hintAt(n))
        for (const s of n.templateSpans) visit(s.expression)
        return
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const terms: tsType.Expression[] = []
        function unpack(e: tsType.Expression): void {
          const v = unbox(e)
          if (ts.isBinaryExpression(v) && v.operatorToken.kind === ts.SyntaxKind.PlusToken) { unpack(v.left); unpack(v.right) }
          else terms.push(v)
        }
        unpack(n)
        if (terms.some(t => ts.isStringLiteralLike(t) && han.test(t.text))) {
          const binds = new Bindings()
          const text = terms.map(t => ts.isStringLiteralLike(t) ? t.text : binds.token(t.getText(sf))).join('')
          hit(base + n.getStart(sf), text, kind, hint || hintAt(n))
          for (const t of terms) if (!ts.isStringLiteralLike(t)) visit(t)
          return
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  for (const s of doc.scripts) scan(s, 'script')
  function expression(content: string, offset: number, kind: string, hint: string, statements = false): void {
    if (!han.test(content) && !/\\u(?:[a-f\d]{4}|\{[a-f\d]+\})/i.test(content)) return
    const raw = statements ? content : `(${content})`
    scan({ sf: scriptFile(doc.file, raw, 'ts'), base: offset - (statements ? 0 : 1) }, kind, hint)
  }
  function element(n: ElementNode): void {
    // Inline SVG <title>/<desc>/<text> is visible/accessibility copy as well.
    if (['style', 'script'].includes(n.tag)) return
    const buttonInput = n.tag === 'input' && n.props.some(p => p.type === NodeTypes.ATTRIBUTE && p.name === 'type' && /^(submit|reset|button)$/.test(p.value?.content || ''))
    for (const p of n.props) {
      if (p.type === NodeTypes.ATTRIBUTE) {
        if (p.value && (labelAttr(p.name) || (buttonInput && p.name === 'value'))) {
          const raw = p.value.loc.source, begin = /^['"]/.test(raw) ? 1 : 0
          const body = raw.slice(begin)
          hit(p.value.loc.start.offset + begin + body.length - body.trimStart().length, p.value.content, 'attribute', p.name)
        }
      } else if (p.type === NodeTypes.DIRECTIVE && p.exp?.type === NodeTypes.SIMPLE_EXPRESSION) {
        const name = p.arg?.type === NodeTypes.SIMPLE_EXPRESSION && p.arg.isStatic ? p.arg.content : ''
        if ((p.name === 'bind' && (labelAttr(name) || !p.arg || (buttonInput && name === 'value'))) || p.name === 'text' || p.name === 'html' || p.name === 'on')
          expression(p.exp.content, p.exp.loc.start.offset, p.name === 'on' ? 'event' : 'binding', name || p.name, p.name === 'on')
      }
    }
    children(n.children, n.tag)
  }
  function children(nodes: readonly TemplateChildNode[], tag: string): void {
    for (let i = 0; i < nodes.length;) {
      const n = nodes[i]
      if (n.type === NodeTypes.ELEMENT) { element(n); i++; continue }
      if (n.type !== NodeTypes.TEXT && n.type !== NodeTypes.INTERPOLATION) { i++; continue }
      const binds = new Bindings()
      const start = n.loc.start.offset + (n.type === NodeTypes.TEXT ? n.loc.source.length - n.loc.source.trimStart().length : 0)
      let text = '', plainHan = false
      while (i < nodes.length) {
        const part = nodes[i]
        if (part.type === NodeTypes.TEXT) { text += part.content; plainHan ||= han.test(part.content) }
        else if (part.type === NodeTypes.INTERPOLATION) {
          const e = part.content, expr = e.type === NodeTypes.SIMPLE_EXPRESSION ? e.content : e.loc.source
          text += binds.token(expr)
          expression(expr, e.loc.start.offset, 'interpolation', tag)
        } else break
        i++
      }
      if (plainHan) hit(start, text, 'template', tag)
    }
  }
  if (doc.template?.ast) children(doc.template.ast.children, 'template')
  return hits.sort((a, b) => a.offset - b.offset || a.kind.localeCompare(b.kind))
}
