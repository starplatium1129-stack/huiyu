// Run from the application root: node scripts/maintenance/i18n-audit.mts --help
import { readFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { completed } from '../lib/i18n/scopes.mts'
import { auditCatalogs } from '../lib/i18n/catalogs.mts'
import { collectFiles, displayPath, readDoc, type Problem } from '../lib/i18n/source.mts'
import { extract, parseIgnoreDirectives, type Hit, type IgnoredHit } from '../lib/i18n/extract.mts'
import { collectChangedLines } from '../lib/i18n/gitDiff.mts'

const HELP = `Usage:
  node scripts/maintenance/i18n-audit.mts --extract <dir-or-file> [more ...]
  node scripts/maintenance/i18n-audit.mts --check [--whitelist <dir-or-file> ...] [--changed [--base <git-ref>]] [--all] [--json]
Extract: deduplicated Chinese candidate text as JSON, retaining every source location.
Check: scan all src, check catalog keys/values/placeholders and fail on hardcoded Chinese in protected scopes.
--whitelist adds finished scopes to the defaults; --changed checks added/modified lines in git diff; --all makes the entire src tree strict.
Non-UI literals may be explicitly annotated on the same or preceding line with "i18n-ignore: <reason>".
Non-zero on invalid input, parse failure, unresolved/malformed catalogs, reasonless i18n-ignore or protected/changed hardcoding.`
const sortText = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0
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
  const {ranges,books,parsed} = auditCatalogs(files,problem,mode === '--check')
  if (mode === '--check' && !books.length) problem('src/i18n',1,'No recognized translation catalogs')
  const hits: Hit[] = []
  const ignoredHits: IgnoredHit[] = []
  const dirs = new Map<string,{ files: number; affectedFiles: number; occurrences: number }>()
  const HAS_HAN = /\p{Script=Han}/u
  for (const file of files) {
    let doc = parsed.get(file)
    if (!doc && !changedLines?.has(resolve(file))) {
      const raw = readFileSync(file, 'utf8')
      if (!HAS_HAN.test(raw) && !raw.includes('i18n-ignore')) {
        const dir = dirname(displayPath(file)).split(sep).join('/')
        const row = dirs.get(dir) || { files: 0, affectedFiles: 0, occurrences: 0 }
        row.files++
        dirs.set(dir, row)
        continue
      }
    }
    if (!doc) doc = readDoc(file, problem)
    const ignores = parseIgnoreDirectives(doc, mode === '--check' ? problem : undefined)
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
