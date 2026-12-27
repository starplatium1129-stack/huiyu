import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import type tsType from 'typescript'
import { collectFiles, displayPath, loadTs, readDoc, han, slots, staticName, unbox, type Document, type Problem, type Script } from './source.mts'
import type { Range } from './extract.mts'

type Format = 'tuple' | 'lazy' | 'zh-key/pair'
export interface Book { file: string; line: number; domain: string; format: Format; keys: number }
type Locale = 'zh-CN' | 'en' | 'ja'
type ValueMap = Map<string, tsType.Expression>
type Context = { doc: Document; script: Script }
const factories = new Set(['createTranslator', 'createLocaleBook'])
// A real catalog expressed as Chinese keys with [English, Japanese] values; not a blanket file exception.
const pairBooks = new Map([['src/i18n/chatRoom.ts', 'fixedStatuses']])
function factoryNames(sf: tsType.SourceFile): Map<string, string> {
  const ts = loadTs()
  const names = new Map([...factories].map(n => [n, n]))
  for (const stmt of sf.statements) if (ts.isImportDeclaration(stmt)) {
    const b = stmt.importClause?.namedBindings
    if (b && ts.isNamedImports(b)) for (const e of b.elements) {
      const original = (e.propertyName || e.name).text
      if (factories.has(original)) names.set(e.name.text, original)
    }
  }
  return names
}
export interface AuditCatalogsOptions {
  /** Absolute file paths already known (e.g. from Layer 1 stat cache) not to contain catalog factories. */
  knownNoFactory?: ReadonlySet<string>
}

export function auditCatalogs(files: string[], problem: Problem, full: boolean, options: AuditCatalogsOptions = {}) {
  const ts = loadTs()
  const ranges = new Map<string, Range[]>(), books: Book[] = [], parsed = new Map<string, Document>()
  const read = (file: string) => {
    if (!parsed.has(file)) parsed.set(file, readDoc(file, problem))
    return parsed.get(file)!
  }
  const locate = (ctx: Context, n: tsType.Node) => ctx.doc.at(ctx.script.base+n.getStart(ctx.script.sf)).line
  const err = (ctx: Context, n: tsType.Node, s: string) => problem(ctx.doc.path, locate(ctx,n), s)
  function mark(ctx: Context, n: tsType.Node): void {
    const list = ranges.get(ctx.doc.file) || []
    list.push([ctx.script.base+n.getStart(ctx.script.sf), ctx.script.base+n.end])
    ranges.set(ctx.doc.file, list)
  }
  function literal(ctx: Context, node: tsType.Expression, chain = new Set<tsType.Node>()): tsType.Expression | undefined {
    const n = unbox(node)
    if (!ts.isIdentifier(n)) return n
    if (chain.has(n)) return
    chain.add(n)
    // Use the nearest lexical declaration, not an identically named outer constant.
    for (let part: tsType.Node | undefined = n.parent; part; part = part.parent) {
      if (ts.isFunctionLike(part) && part.parameters.some(p => staticName(p.name) === n.text)) return
      if (!ts.isSourceFile(part) && !ts.isBlock(part)) continue
      for (const stmt of part.statements) if (ts.isVariableStatement(stmt))
        for (const d of stmt.declarationList.declarations) if (staticName(d.name) === n.text) {
          if (!(stmt.declarationList.flags & ts.NodeFlags.Const) || !d.initializer) return
          return literal(ctx, d.initializer, chain)
        }
    }
    return
  }
  function properties(ctx: Context, value: tsType.Expression | undefined, why: string, site: tsType.Node): ValueMap {
    const obj = value && literal(ctx, value), map: ValueMap = new Map()
    if (!obj || !ts.isObjectLiteralExpression(obj)) { err(ctx, site, `${why}: cannot resolve a static object literal`); return map }
    const active = new Set<tsType.Node>()
    function add(n: tsType.ObjectLiteralExpression): void {
      if (active.has(n)) { err(ctx,n,`${why}: circular spread`); return }
      active.add(n)
      mark(ctx,n)
      for (const prop of n.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const other = literal(ctx,prop.expression)
          if (other && ts.isObjectLiteralExpression(other)) add(other)
          else err(ctx,prop,`${why}: unresolved spread`)
          continue
        }
        const key = staticName(prop.name)
        if (key === undefined || (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop))) {
          err(ctx,prop,`${why}: unresolved key or nonliteral property`); continue
        }
        if (map.has(key)) err(ctx,prop,`${why}: duplicate key "${key}"`)
        map.set(key,ts.isPropertyAssignment(prop) ? prop.initializer : prop.name)
      }
      active.delete(n)
    }
    add(obj)
    if (!map.size) err(ctx,site,`${why}: empty catalog/object`)
    return map
  }
  function text(ctx: Context, v: tsType.Expression | undefined, label: string, at: tsType.Node): string | undefined {
    const n = v && literal(ctx,v)
    if (!n || !ts.isStringLiteralLike(n) || !n.text.trim()) { err(ctx, v || at, `${label}: missing, blank, or nonliteral text`); return }
    return n.text
  }
  function compare(ctx: Context, node: tsType.Node, label: string, zh: string | undefined, translated: string | undefined): void {
    if (zh === undefined || translated === undefined) return
    const source = slots(zh), target = slots(translated)
    if (source.join(',') !== target.join(',')) err(ctx,node,`${label}: placeholder mismatch; zh-CN [${source.join(', ')}] vs [${target.join(', ')}]`)
  }
  function pairs(ctx: Context, node: tsType.Node, domain: string, rows: ValueMap, pair = false): void {
    books.push({ file: ctx.doc.path, line: locate(ctx,node), domain, format: pair ? 'zh-key/pair' : 'tuple', keys: rows.size })
    for (const [key, expr] of rows) {
      const a = literal(ctx,expr), label = `${domain}.${key}`
      if (!a || !ts.isArrayLiteralExpression(a)) { err(ctx,expr,`${label}: unresolved translation tuple`); continue }
      mark(ctx,a)
      if (a.elements.length !== (pair ? 2 : 3)) err(ctx,expr,`${label}: expected ${pair ? '2 (en, ja)' : '3 (zh-CN, en, ja)'} entries, found ${a.elements.length}`)
      const cell = (index: number, lang: Locale) => text(ctx,a.elements[index],`${label} [${lang}]`,expr)
      const zh = pair ? key : cell(0,'zh-CN')
      for (const [i,lang] of (['en','ja'] as const).entries())
        compare(ctx,expr,`${label} [${lang}]`,zh,cell(i+(pair?0:1),lang))
    }
  }
  const linked = new Set<string>()
  function bundle(ctx: Context, expr: tsType.Expression, why: string): { ctx: Context; rows: ValueMap } | undefined {
    const fn = literal(ctx,expr)
    if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) { err(ctx,expr,`${why}: unresolved locale loader`); return }
    const body = fn.body
    const result = ts.isBlock(body) ? (body.statements.length === 1 && ts.isReturnStatement(body.statements[0]) ? body.statements[0].expression : undefined) : body
    const call = result && unbox(result)
    if (!call || !ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword || call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0])) {
      err(ctx,expr,`${why}: expected () => import('literal relative module')`); return
    }
    const spec = call.arguments[0].text
    if (!spec.startsWith('.')) { err(ctx,expr,`${why}: unsupported non-relative locale import "${spec}"`); return }
    const base = resolve(dirname(ctx.doc.file), spec)
    const file = [base.endsWith('.ts') ? base : `${base}.ts`, resolve(base, 'index.ts')].find(f => existsSync(f))
    if (!file) { err(ctx,expr,`${why}: missing locale module "${spec}"`); return }
    const declared = displayPath(file).match(/^src\/i18n\/(en|ja)\//)?.[1]
    if (declared && !why.endsWith(`[${declared}]`)) err(ctx,expr,`${why}: loader points to the wrong language: ${displayPath(file)}`)
    linked.add(file)
    const doc = read(file), script = doc.scripts[0], mod = {doc, script}
    const exported = script.sf.statements.find(s => ts.isExportAssignment(s) && !s.isExportEquals)
    if (!exported || !ts.isExportAssignment(exported)) { problem(doc.path,1,`${why}: cannot resolve default-exported translations`); return }
    return {ctx:mod,rows:properties(mod,exported.expression,why,exported)}
  }
  const domainNames = new Set<string>()
  function lazy(ctx: Context, n: tsType.CallExpression): void {
    const name = n.arguments[0], value = name && literal(ctx,name)
    const domain = value && ts.isStringLiteralLike(value) ? value.text : ''
    if (!domain.trim()) err(ctx,n,'createLocaleBook: missing or unresolved domain')
    if (domainNames.has(domain)) err(ctx,n,`Duplicate lazy domain "${domain}"`)
    domainNames.add(domain)
    const zh = properties(ctx,n.arguments[1],`${domain} [zh-CN]`,n)
    const loaders = properties(ctx,n.arguments[2],`${domain} loaders`,n)
    for (const key of loaders.keys()) if (key !== 'en' && key !== 'ja') err(ctx,n,`${domain}: unexpected locale loader "${key}"`)
    books.push({ file:ctx.doc.path, line:locate(ctx,n), domain, format:'lazy', keys:zh.size })
    const source = new Map([...zh].map(([key,v])=>[key,text(ctx,v,`${domain}.${key} [zh-CN]`,n)]))
    const seenModules = new Set<string>()
    for (const lang of ['en','ja'] as const) {
      const loader = loaders.get(lang)
      if (!loader) { err(ctx,n,`${domain}: missing ${lang} loader`); continue }
      const part = bundle(ctx,loader,`${domain} [${lang}]`)
      if (!part) continue
      if (seenModules.has(part.ctx.doc.file)) err(ctx,loader,`${domain}: en and ja resolve to the same locale module`)
      seenModules.add(part.ctx.doc.file)
      for (const [key,baseline] of source) {
        const ed = part.rows.get(key)
        if (!ed) { err(ctx,zh.get(key)!,`${domain}.${key}: missing from ${part.ctx.doc.path} [${lang}]`); continue }
        const label = `${domain}.${key} [${lang}]`
        compare(part.ctx,ed,label,baseline,text(part.ctx,ed,label,ed))
      }
      for (const [key,ed] of part.rows) if (!zh.has(key)) err(part.ctx,ed,`${domain}.${key}: extra key in ${lang}, absent from zh-CN`)
    }
  }
  const catalogRoot = resolve('src/i18n')
  // Single-file extraction is independent of unrelated unfinished language packs.
  const catalogFiles = full && existsSync(catalogRoot) ? collectFiles(catalogRoot) :
    files.filter(f => f.startsWith(catalogRoot + sep))
  const catalogSet = new Set(catalogFiles)
  for (const file of new Set([...catalogFiles,...files])) {
    // Cheap prefilter only for locating factory declarations/calls: actual catalogs are always AST-validated.
    if (!catalogSet.has(file)) {
      if (options.knownNoFactory?.has(file)) continue
      if (!/\bcreate(?:LocaleBook|Translator)\b/.test(readFileSync(file,'utf8'))) continue
    }
    const doc = read(file)
    for (const script of doc.scripts) {
      const ctx = {doc,script}, names = factoryNames(script.sf)
      if (!full && /^src\/i18n\/(?:en|ja)\//.test(doc.path)) {
        for (const st of script.sf.statements) if (ts.isExportAssignment(st))
          properties(ctx,st.expression,'locale default export',st)
      }
      function inspect(n: tsType.Node): void {
        if (ts.isCallExpression(n)) {
          const symbol = ts.isIdentifier(n.expression) ? names.get(n.expression.text) :
            ts.isPropertyAccessExpression(n.expression) && factories.has(n.expression.name.text) ? n.expression.name.text : undefined
          if (symbol === 'createTranslator') {
            const owner = ts.isVariableDeclaration(n.parent) ? staticName(n.parent.name) : undefined
            const domain = owner || 'createTranslator'
            pairs(ctx,n,domain,properties(ctx,n.arguments[0],domain,n))
          } else if (symbol === 'createLocaleBook') lazy(ctx,n)
        }
        if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && pairBooks.get(doc.path) === n.name.text)
          pairs(ctx,n,n.name.text,properties(ctx,n.initializer,n.name.text,n),true)
        ts.forEachChild(n,inspect)
      }
      inspect(script.sf)
    }
  }
  if (full) for (const f of catalogFiles) if (/^src\/i18n\/(?:en|ja)\//.test(displayPath(f)) && !linked.has(f))
    problem(displayPath(f),1,'Unreferenced locale module: no audited lazy book loads it')
  // A message-looking object in the catalog tree must be linked to an audited book.
  // This catches an unregistered file or a nonstandard hand-written map rather than reporting zero.
  if (full) for (const file of catalogFiles) {
    const doc = read(file)
    for (const script of doc.scripts) {
      function visit(n: tsType.Node): void {
        if (ts.isObjectLiteralExpression(n)) {
          const start = script.base + n.getStart(script.sf)
          if (ranges.get(file)?.some(([lo,hi]) => lo <= start && script.base+n.end <= hi)) return
          const properties = n.properties.filter(ts.isPropertyAssignment)
          // The native language-name selector is identity metadata, not a translation catalog.
          const nativeName = doc.path === 'src/i18n/locales.ts' && properties.length === 2 &&
            properties.every(p => ['id','name'].includes(staticName(p.name) || ''))
          if (!nativeName && properties.some(p => {
            const v = unbox(p.initializer)
            return ts.isStringLiteralLike(v) ? han.test(v.text) :
              ts.isArrayLiteralExpression(v) && v.elements.some(e => ts.isStringLiteralLike(e) && han.test(e.text))
          })) {
            problem(doc.path,locate({doc,script},n),'Unregistered message-like object in catalog tree; use an audited factory or register its exact legacy shape')
            return
          }
        }
        ts.forEachChild(n,visit)
      }
      visit(script.sf)
    }
  }
  return { ranges, books, parsed, linked }
}
