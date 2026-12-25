import { getDesktopUpdater } from '@/platform/desktop/updater'
import { LAST_SEEN_VERSION_KEY } from '@/utils/storageKeys'

const RELEASE_NOTES_EVENT = 'huiyu:release-notes'

interface ReleaseNotesOpenDetail {
  updated?: boolean
  version?: string
  previousVersion?: string | null
}

function parseSemver(raw: string): [number, number, number] | null {
  const match = raw.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

function readLastSeenVersion(): string | null {
  try {
    const raw = window.localStorage.getItem(LAST_SEEN_VERSION_KEY)
    return raw && raw.trim() ? raw.trim() : null
  } catch {
    return null
  }
}

export function acknowledgeReleaseNotes(version: string): void {
  const normalized = version.trim().replace(/^v/i, '')
  if (!normalized) return
  try {
    window.localStorage.setItem(LAST_SEEN_VERSION_KEY, normalized)
  } catch { /* Ignore storage restrictions in private mode. */ }
}

async function resolveCurrentAppVersion(): Promise<string> {
  const fallback = (typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()) ? __APP_VERSION__.trim() : '0.0.0'
  try {
    const updater = getDesktopUpdater()
    const nativeVersion = (await updater?.current())?.trim().replace(/^v/i, '')
    return nativeVersion || fallback
  } catch {
    return fallback
  }
}

export async function checkPostUpdateReleaseNotes(): Promise<{
  shouldShow: boolean
  currentVersion: string
  previousVersion: string | null
}> {
  const currentVersion = await resolveCurrentAppVersion()
  const seen = readLastSeenVersion()
  if (!seen) {
    // Brand-new install: record baseline silently so first-run onboarding stays focused.
    acknowledgeReleaseNotes(currentVersion)
    return { shouldShow: false, currentVersion, previousVersion: null }
  }
  if (seen === currentVersion) {
    return { shouldShow: false, currentVersion, previousVersion: seen }
  }
  if (compareSemver(currentVersion, seen) > 0) {
    return { shouldShow: true, currentVersion, previousVersion: seen }
  }
  // Dev build or rollback: keep stored version aligned without popping a stale dialog.
  acknowledgeReleaseNotes(currentVersion)
  return { shouldShow: false, currentVersion, previousVersion: seen }
}

export function openReleaseNotes(detail: ReleaseNotesOpenDetail = {}): void {
  window.dispatchEvent(new CustomEvent<ReleaseNotesOpenDetail>(RELEASE_NOTES_EVENT, { detail }))
}
