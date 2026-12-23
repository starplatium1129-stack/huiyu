import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SOURCE_FILE = /^src\/.+\.(?:vue|[cm]?tsx?)$/i
const DECL_FILE = /\.d\.[cm]?ts$/i

function isAuditableSource(rel: string): boolean {
  return SOURCE_FILE.test(rel) && !DECL_FILE.test(rel)
}

function parseUnifiedDiff(diff: string): Map<string, Set<number>> {
  const changed = new Map<string, Set<number>>()
  let current: Set<number> | undefined
  let newLine = 0
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim()
      if (target === '/dev/null') { current = undefined; continue }
      const rel = target.startsWith('b/') ? target.slice(2) : target
      if (isAuditableSource(rel)) {
        const key = resolve(rel)
        current = changed.get(key)
        if (!current) { current = new Set(); changed.set(key, current) }
      } else current = undefined
      continue
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (hunk) {
      newLine = Number(hunk[1])
      continue
    }
    if (!current || raw.startsWith('\\')) continue
    if (raw.startsWith('+')) {
      current.add(newLine)
      newLine++
    } else if (!raw.startsWith('-')) {
      newLine++
    }
  }
  return changed
}

/**
 * Collect 1-based added/modified line numbers inside `src/` relative to `baseRef`
 * (defaults to `HEAD`, covering staged, unstaged, and untracked files).
 */
export function collectChangedLines(baseRef = 'HEAD'): Map<string, Set<number>> {
  const diff = execFileSync(
    'git',
    ['diff', '--unified=0', '--no-color', '--diff-filter=ACMR', baseRef, '--', 'src'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const changed = parseUnifiedDiff(diff)
  if (baseRef === 'HEAD') {
    const untracked = execFileSync(
      'git',
      ['ls-files', '--others', '--exclude-standard', '--', 'src'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    )
    for (const raw of untracked.split(/\r?\n/)) {
      const rel = raw.trim().replace(/\\/g, '/')
      if (!rel || !isAuditableSource(rel)) continue
      const abs = resolve(rel)
      const lineCount = readFileSync(abs, 'utf8').split('\n').length
      const lines = new Set<number>()
      for (let i = 1; i <= lineCount; i++) lines.add(i)
      changed.set(abs, lines)
    }
  }
  return changed
}
