// Run from the application root: node scripts/maintenance/i18n-audit.mts --help
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { completed } from '../lib/i18n/scopes.mts'
import { auditCatalogs, type Book } from '../lib/i18n/catalogs.mts'
import { collectFiles, displayPath, readDoc, type Problem } from '../lib/i18n/source.mts'
import { extract, parseIgnoreDirectives, type Hit, type IgnoredHit, type Range } from '../lib/i18n/extract.mts'
import { collectChangedLines } from '../lib/i18n/gitDiff.mts'
import {
  computeI18nScriptsSha256,
  DEFAULT_I18N_CACHE_PATH,
  fingerprintFileStats,
  loadI18nAuditCache,
  readFileStatKey,
  saveI18nAuditCache,
  statKeyMatches,
  type CachedCatalogFileResult,
  type CachedFileAnalysis,
  type FileStatKey,
} from '../lib/i18n/cache.mts'

const HELP = `Usage:
  node scripts/maintenance/i18n-audit.mts --extract <dir-or-file> [more ...]
  node scripts/maintenance/i18n-audit.mts --check [--whitelist <dir-or-file> ...] [--changed [--base <git-ref>]] [--all] [--json]
Extract: deduplicated Chinese candidate text as JSON, retaining every source location.
Check: scan all src, check catalog keys/values/placeholders and fail on hardcoded Chinese in protected scopes.
--whitelist adds finished scopes to the defaults; --changed checks added/modified lines in git diff; --all makes the entire src tree strict.
Non-UI literals may be explicitly annotated on the same or preceding line with "i18n-ignore: <reason>".
Non-zero on invalid input, parse failure, unresolved/malformed catalogs, reasonless i18n-ignore or protected/changed hardcoding.`
const sortText = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0
const HAS_HAN = /\p{Script=Han}/u
const FACTORY_RE = /\bcreate(?:LocaleBook|Translator)\b/

function analyzeStandaloneFile(
  file: string,
  statKey: FileStatKey,
  forceParseCheck: boolean,
): CachedFileAnalysis {
  const raw = readFileSync(file, 'utf8')
  const hasFactory = FACTORY_RE.test(raw)
  const hasHanOrIgnore = HAS_HAN.test(raw) || raw.includes('i18n-ignore')
  if (hasFactory) {
    return {
      size: statKey.size,
      mtimeNs: statKey.mtimeNs,
      hasFactory: true,
      hasHanOrIgnore,
      ignoreErrors: [],
      hits: [],
      ignoredHits: [],
    }
  }
  if (!hasHanOrIgnore && !forceParseCheck) {
    return {
      size: statKey.size,
      mtimeNs: statKey.mtimeNs,
      hasFactory: false,
      hasHanOrIgnore: false,
      ignoreErrors: [],
      hits: [],
      ignoredHits: [],
    }
  }
  const parseErrors: string[] = []
  const doc = readDoc(file, (f, line, message) => { parseErrors.push(`${f}:${line}: ${message}`) })
  if (!hasHanOrIgnore) {
    return {
      size: statKey.size,
      mtimeNs: statKey.mtimeNs,
      hasFactory: false,
      hasHanOrIgnore: false,
      parseErrors,
      ignoreErrors: [],
      hits: [],
      ignoredHits: [],
    }
  }
  const ignoreErrors: string[] = []
  const ignores = parseIgnoreDirectives(doc, (f, line, message) => { ignoreErrors.push(`${f}:${line}: ${message}`) })
  const allFound = extract(doc, [])
  const hits: Hit[] = []
  const ignoredHits: IgnoredHit[] = []
  for (const h of allFound) {
    const reason = ignores.get(h.line)
    if (reason) ignoredHits.push({ ...h, reason })
    else hits.push(h)
  }
  return {
    size: statKey.size,
    mtimeNs: statKey.mtimeNs,
    hasFactory: false,
    hasHanOrIgnore: true,
    parseErrors,
    ignoreErrors,
    hits,
    ignoredHits,
  }
}

function run(args: string[]): number {
  if (args.includes('--help') || args.includes('-h')) { console.log(HELP); return 0 }
  const mode = args.shift()
  if (mode !== '--extract' && mode !== '--check') throw Error(HELP)
  const input: string[] = [], extra: string[] = []
  let all = false, json = false, whitelist = false, changedOnly = false, baseRef = 'HEAD'
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (mode === '--check' && (a === '--whitelist' || a === '--allowlist')) {
      if (!args[i+1] || args[i+1].startsWith('--')) throw Error(`Expected at least one path after ${a}`)
      whitelist = true
    } else if (mode === '--check' && a === '--changed') { changedOnly = true; whitelist = false }
    else if (mode === '--check' && a === '--base') {
      if (!args[i+1] || args[i+1].startsWith('--')) throw Error('Expected a git ref after --base')
      baseRef = args[++i]!
      changedOnly = true
      whitelist = false
    } else if (mode === '--check' && a === '--all') { all = true; whitelist = false }
    else if (mode === '--check' && a === '--json') { json = true; whitelist = false }
    else if (!a.startsWith('-') && (whitelist || mode === '--extract')) (whitelist ? extra : input).push(a)
    else throw Error(`Unexpected argument "${a}".\n${HELP}`)
  }
  if (mode === '--extract' && !input.length) throw Error('Pass at least one directory or source file to --extract.')
  const scopes = mode === '--check' ? Array.from(new Set([...completed,...extra,...(all ? ['src'] : [])])) : []
  const strict = new Set(scopes.flatMap(collectFiles))
  const changedLines = mode === '--check' && changedOnly ? collectChangedLines(baseRef) : null
  const files = [...new Set(mode === '--extract' ? input.flatMap(collectFiles) : [...collectFiles('src'), ...strict])].sort()
  const errors = new Set<string>()
  const problem: Problem = (file,line,message) => { errors.add(`${file}:${line}: ${message}`) }
  const hits: Hit[] = []
  const ignoredHits: IgnoredHit[] = []
  const dirs = new Map<string,{ files: number; affectedFiles: number; occurrences: number }>()
  let books: Book[] = []

  if (mode === '--extract') {
    const {ranges,books: foundBooks,parsed} = auditCatalogs(files,problem,false)
    books = foundBooks
    for (const file of files) {
      let doc = parsed.get(file)
      if (!doc) {
        const raw = readFileSync(file, 'utf8')
        if (!HAS_HAN.test(raw) && !raw.includes('i18n-ignore')) {
          const dir = dirname(displayPath(file)).split(sep).join('/')
          const row = dirs.get(dir) || { files: 0, affectedFiles: 0, occurrences: 0 }
          row.files++
          dirs.set(dir, row)
          continue
        }
        doc = readDoc(file, problem)
      }
      const ignores = parseIgnoreDirectives(doc, undefined)
      const allFound = extract(doc,ranges.get(file) || [])
      const found: Hit[] = []
      for (const h of allFound) {
        const reason = ignores.get(h.line)
        if (reason) ignoredHits.push({ ...h, reason })
        else found.push(h)
      }
      hits.push(...found)
      const dir = dirname(doc.path).split(sep).join('/')
      const row = dirs.get(dir) || { files:0, affectedFiles:0, occurrences:0 }
      row.files++; row.affectedFiles += Number(found.length > 0); row.occurrences += found.length
      dirs.set(dir,row)
    }
  } else {
    const cacheDisabled = process.env.AICS_I18N_AUDIT_CACHE === '0'
    const cachePath = resolve(process.env.AICS_I18N_AUDIT_CACHE_PATH || DEFAULT_I18N_CACHE_PATH)
    const scriptsSha256 = cacheDisabled ? '' : computeI18nScriptsSha256()
    const cache = cacheDisabled
      ? { version: 1, scriptsSha256: '', files: Object.create(null) as Record<string, CachedFileAnalysis> }
      : loadI18nAuditCache(cachePath, scriptsSha256)
    let cacheDirty = !cacheDisabled && !existsSync(cachePath)

    const catalogRoot = resolve('src/i18n')
    const catalogTreeFiles = existsSync(catalogRoot) ? collectFiles(catalogRoot) : []
    const catalogTreeSet = new Set(catalogTreeFiles)
    const statKeys = new Map<string, FileStatKey>()
    const getStatKey = (absFile: string): FileStatKey | null => {
      const existing = statKeys.get(absFile)
      if (existing) return existing
      const key = readFileStatKey(absFile)
      if (key) statKeys.set(absFile, key)
      return key
    }

    // Layer 1: stat-keyed cache for every non-catalog file in `files`.
    const nextFileCache = Object.create(null) as Record<string, CachedFileAnalysis>
    const factoryFiles: string[] = []
    const knownNoFactory = new Set<string>()
    for (const file of files) {
      if (catalogTreeSet.has(file)) continue
      const rel = displayPath(file)
      const key = getStatKey(file)
      const cached = Object.hasOwn(cache.files, rel) ? cache.files[rel] : undefined
      const isChanged = Boolean(changedLines?.has(resolve(file)))
      let analysis: CachedFileAnalysis
      if (key && statKeyMatches(cached, key)) {
        analysis = cached!
        if (!analysis.hasFactory && !analysis.hasHanOrIgnore && isChanged && analysis.parseErrors === undefined) {
          const parseErrors: string[] = []
          readDoc(file, (f, line, message) => { parseErrors.push(`${f}:${line}: ${message}`) })
          analysis = { ...analysis, parseErrors }
          cacheDirty = true
        }
      } else {
        analysis = analyzeStandaloneFile(file, key ?? { size: '0', mtimeNs: '0' }, isChanged)
        cacheDirty = true
      }
      nextFileCache[rel] = analysis
      if (analysis.hasFactory) factoryFiles.push(file)
      else knownNoFactory.add(file)
    }

    // Layer 2: stat-keyed cache for `auditCatalogs()` over src/i18n/** + factory files + linked modules.
    const buildCatalogFingerprint = (extraLinkedRel: readonly string[]): string | null => {
      const scopeSet = new Set<string>([...catalogTreeFiles, ...factoryFiles])
      for (const rel of extraLinkedRel) scopeSet.add(resolve(rel))
      const tuples: Array<readonly [string, FileStatKey]> = []
      for (const absFile of scopeSet) {
        const key = getStatKey(absFile)
        if (!key) return null
        tuples.push([displayPath(absFile), key])
      }
      return fingerprintFileStats(tuples)
    }

    let catalogFileResults: Record<string, CachedCatalogFileResult>
    const cachedCatalog = cache.catalog
    const candidateFp = cachedCatalog ? buildCatalogFingerprint(cachedCatalog.linkedPaths) : null
    if (cachedCatalog && candidateFp && candidateFp === cachedCatalog.fingerprint) {
      books = cachedCatalog.books
      for (const err of cachedCatalog.errors) errors.add(err)
      catalogFileResults = cachedCatalog.fileResults
    } else {
      const catalogErrors: string[] = []
      const catalogProblem: Problem = (f, line, message) => {
        const formatted = `${f}:${line}: ${message}`
        catalogErrors.push(formatted)
        errors.add(formatted)
      }
      const { ranges, books: auditedBooks, parsed, linked } = auditCatalogs(files, catalogProblem, true, { knownNoFactory })
      books = auditedBooks
      catalogFileResults = Object.create(null) as Record<string, CachedCatalogFileResult>
      const rangesByFile = Object.create(null) as Record<string, Range[]>
      for (const [absFile, list] of ranges) rangesByFile[displayPath(absFile)] = list
      const allCatalogAbs = new Set<string>([...catalogTreeFiles, ...factoryFiles, ...parsed.keys()])
      for (const absFile of allCatalogAbs) {
        const doc = parsed.get(absFile)
        if (!doc) continue
        const rel = displayPath(absFile)
        const ignoreErrors: string[] = []
        const ignores = parseIgnoreDirectives(doc, (f, line, message) => { ignoreErrors.push(`${f}:${line}: ${message}`) })
        const allFound = extract(doc, ranges.get(absFile) || [])
        const found: Hit[] = []
        const ignored: IgnoredHit[] = []
        for (const h of allFound) {
          const reason = ignores.get(h.line)
          if (reason) ignored.push({ ...h, reason })
          else found.push(h)
        }
        catalogFileResults[rel] = { ignoreErrors, hits: found, ignoredHits: ignored }
      }
      const baseScope = new Set<string>([...catalogTreeFiles, ...factoryFiles])
      const extraLinkedPaths = [...linked]
        .filter(absFile => !baseScope.has(absFile))
        .map(displayPath)
        .sort()
      const freshFp = buildCatalogFingerprint(extraLinkedPaths)
      if (freshFp) {
        cache.catalog = {
          fingerprint: freshFp,
          linkedPaths: extraLinkedPaths,
          books,
          errors: catalogErrors,
          rangesByFile,
          fileResults: catalogFileResults,
        }
        cacheDirty = true
      }
    }

    if (!books.length) problem('src/i18n', 1, 'No recognized translation catalogs')

    for (const file of files) {
      const rel = displayPath(file)
      const dir = dirname(rel).split(sep).join('/')
      const row = dirs.get(dir) || { files: 0, affectedFiles: 0, occurrences: 0 }
      if (Object.hasOwn(catalogFileResults, rel)) {
        const res = catalogFileResults[rel]!
        for (const err of res.ignoreErrors) errors.add(err)
        hits.push(...res.hits)
        ignoredHits.push(...res.ignoredHits)
        row.files++
        row.affectedFiles += Number(res.hits.length > 0)
        row.occurrences += res.hits.length
        dirs.set(dir, row)
        continue
      }
      const analysis = nextFileCache[rel]
      if (!analysis) {
        // Fallback safety net if a file inside src/i18n was somehow unparsed by auditCatalogs.
        const doc = readDoc(file, problem)
        const ignores = parseIgnoreDirectives(doc, problem)
        const allFound = extract(doc, [])
        const found: Hit[] = []
        for (const h of allFound) {
          const reason = ignores.get(h.line)
          if (reason) ignoredHits.push({ ...h, reason })
          else found.push(h)
        }
        hits.push(...found)
        row.files++
        row.affectedFiles += Number(found.length > 0)
        row.occurrences += found.length
        dirs.set(dir, row)
        continue
      }
      if (!analysis.hasHanOrIgnore) {
        if (changedLines?.has(resolve(file)) && analysis.parseErrors) {
          for (const err of analysis.parseErrors) errors.add(err)
        }
        row.files++
        dirs.set(dir, row)
        continue
      }
      if (analysis.parseErrors) for (const err of analysis.parseErrors) errors.add(err)
      for (const err of analysis.ignoreErrors) errors.add(err)
      hits.push(...analysis.hits)
      ignoredHits.push(...analysis.ignoredHits)
      row.files++
      row.affectedFiles += Number(analysis.hits.length > 0)
      row.occurrences += analysis.hits.length
      dirs.set(dir, row)
    }

    if (!cacheDisabled) {
      if (!cacheDirty && Object.keys(nextFileCache).length !== Object.keys(cache.files).length) {
        cacheDirty = true
      }
      cache.files = nextFileCache
      if (cacheDirty) saveI18nAuditCache(cachePath, cache)
    }
  }
  if (mode === '--extract') {
    const grouped = new Map<string, Hit[]>()
    for (const h of hits) {
      const list = grouped.get(h.text)
      if (list) list.push(h); else grouped.set(h.text,[h])
    }
    console.log(JSON.stringify([...grouped.values()].map(list => {
      const {file,line,text,suggestedKey,placeholders} = list[0]
      return {file,line,text,suggestedKey,placeholders,locations:list.map(({file,line,column,kind}) => ({file,line,column,kind}))}
    }),null,2))
  } else {
    const violations = hits.filter(h => {
      const abs = resolve(h.file)
      return strict.has(abs) || Boolean(changedLines?.get(abs)?.has(h.line))
    })
    const directories = Object.fromEntries([...dirs].sort(([a],[b]) => sortText(a,b)))
    const keyCount = books.reduce((total,book) => total+book.keys,0)
    const affectedFiles = [...dirs.values()].reduce((sum,d) => sum+d.affectedFiles,0)
    if (json) console.log(JSON.stringify({scannedFiles:files.length, books, keys:keyCount, scopes:scopes.map(p=>displayPath(resolve(p))),
      changedMode:changedOnly ? { baseRef, files:changedLines?.size ?? 0 } : null,
      strictFiles:strict.size, ignoredCount:ignoredHits.length, ignored:ignoredHits, directories,
      hardcoded:{occurrences:hits.length,affectedFiles,uniqueTexts:new Set(hits.map(h=>h.text)).size}, violations, errors:[...errors], ok:!violations.length&&!errors.size},null,2))
    else {
      console.log(`Catalogs: ${books.length} books / ${keyCount} entries (tuple, lazy and Chinese-key pair catalogs). Checked zh-CN / en / ja.\nRemaining Chinese candidates by directory (occurrences; affected/scanned files):`)
      for (const [dir,r] of Object.entries(directories)) console.log(`  ${dir}: ${r.occurrences}; ${r.affectedFiles}/${r.files} files`)
      const changedNote = changedOnly ? ` Changed gate: ${changedLines?.size ?? 0} file(s) vs ${baseRef}.` : ''
      console.log(`Inventory: ${hits.length} occurrences, ${affectedFiles}/${files.length} files (${ignoredHits.length} explicit i18n-ignore). Strict: ${strict.size} files; ${violations.length} hardcoded occurrences.${changedNote}\nProtected: ${scopes.join(', ')}`)
      for (const v of violations) console.error(`${v.file}:${v.line}:${v.column}: [${v.kind}] ${JSON.stringify(v.text)}`)
    }
    if (violations.length) { if (!json) for (const e of errors) console.error(e); return 1 }
  }
  if (!json) for (const e of errors) console.error(e)
  return errors.size ? 1 : 0
}
try { process.exitCode = run(process.argv.slice(2)) }
catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 2 }
