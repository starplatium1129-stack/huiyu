import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Book } from './catalogs.mts'
import type { Hit, IgnoredHit, Range } from './extract.mts'

export const I18N_CACHE_VERSION = 1
export const DEFAULT_I18N_CACHE_PATH = '.cache/i18n-audit.json'

export interface FileStatKey {
  size: string
  mtimeNs: string
}

export interface CachedFileAnalysis {
  size: string
  mtimeNs: string
  hasFactory: boolean
  hasHanOrIgnore: boolean
  parseErrors?: string[]
  ignoreErrors: string[]
  hits: Hit[]
  ignoredHits: IgnoredHit[]
}

export interface CachedCatalogFileResult {
  ignoreErrors: string[]
  hits: Hit[]
  ignoredHits: IgnoredHit[]
}

export interface CachedCatalogAudit {
  fingerprint: string
  linkedPaths: string[]
  books: Book[]
  errors: string[]
  rangesByFile: Record<string, Range[]>
  fileResults: Record<string, CachedCatalogFileResult>
}

export interface I18nAuditCache {
  version: number
  scriptsSha256: string
  files: Record<string, CachedFileAnalysis>
  catalog?: CachedCatalogAudit
}

export function computeI18nScriptsSha256(): string {
  const libDir = import.meta.dirname
  const auditScript = resolve(libDir, '../../maintenance/i18n-audit.mts')
  const libFiles = readdirSync(libDir)
    .filter(name => name.endsWith('.mts'))
    .sort()
    .map(name => join(libDir, name))
  const hash = createHash('sha256')
  for (const file of [auditScript, ...libFiles]) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function readFileStatKey(absFile: string): FileStatKey | null {
  try {
    const st = statSync(absFile, { bigint: true })
    if (!st.isFile()) return null
    return { size: String(st.size), mtimeNs: String(st.mtimeNs) }
  } catch {
    return null
  }
}

export function statKeyMatches(entry: { size: string; mtimeNs: string } | undefined, key: FileStatKey | null): boolean {
  return Boolean(entry && key && entry.size === key.size && entry.mtimeNs === key.mtimeNs)
}

export function fingerprintFileStats(entries: ReadonlyArray<readonly [string, FileStatKey]>): string {
  const hash = createHash('sha256')
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  for (const [rel, key] of sorted) {
    hash.update(`${rel}\0${key.size}:${key.mtimeNs}\n`)
  }
  return hash.digest('hex')
}

export function loadI18nAuditCache(cachePath: string, scriptsSha256: string): I18nAuditCache {
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<I18nAuditCache>
    if (
      raw
      && raw.version === I18N_CACHE_VERSION
      && raw.scriptsSha256 === scriptsSha256
      && raw.files
      && typeof raw.files === 'object'
      && !Array.isArray(raw.files)
    ) {
      return {
        version: I18N_CACHE_VERSION,
        scriptsSha256,
        files: raw.files as Record<string, CachedFileAnalysis>,
        ...(raw.catalog && typeof raw.catalog === 'object' ? { catalog: raw.catalog } : {}),
      }
    }
  } catch {
    // Missing, unreadable, or corrupt cache starts cold.
  }
  return { version: I18N_CACHE_VERSION, scriptsSha256, files: Object.create(null) as Record<string, CachedFileAnalysis> }
}

export function saveI18nAuditCache(cachePath: string, cache: I18nAuditCache): void {
  const tmp = `${cachePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(tmp, JSON.stringify(cache), 'utf8')
    renameSync(tmp, cachePath)
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}
