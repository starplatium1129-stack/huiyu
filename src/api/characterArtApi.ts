import { isRecord as object } from '../utils/dataRecords.ts'
import { apiErrorsText } from '../i18n/apiErrors.ts'
import { apiClient } from './client.ts'
import { adoptCharacterArtManifest, type CharacterArtEntry, type CharacterArtManifest } from '../platform/characterArtState.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { runtimeResourceIdentity } from '../platform/runtimeUrl.ts'

export const CHARACTER_ART_CHANNEL = 'huiyu-character-art'
export const CHARACTER_ART_SENDER = crypto.randomUUID()
type CharacterArtSavePayload = { baseVersion: string; id: string; image?: string; reset?: true }

function parseCharacterArtManifest(value: unknown): CharacterArtManifest {
  if (!object(value) || value.ok !== true || typeof value.version !== 'string' || !object(value.entries)) {
    throw new Error(apiErrorsText('artManifestInvalid'))
  }
  return { version: value.version, entries: value.entries as Record<string, CharacterArtEntry> }
}

let sequence = 0
async function request(body?: CharacterArtSavePayload, signal?: AbortSignal): Promise<CharacterArtManifest> {
  if (!isLocalStudioHost()) throw new Error(apiErrorsText('artLocalOnly'))
  const token = ++sequence
  const identity = runtimeResourceIdentity()
  const response = await apiClient.request('/api/maintenance/character-art', {
    method: body ? 'POST' : 'GET', ...(body ? { body } : {}), signal,
    cache: 'no-store', cachePolicy: 'bypass', timeoutMs: body ? 120_000 : 10_000,
  })
  const value = parseCharacterArtManifest(response)
  if (!signal?.aborted && identity === runtimeResourceIdentity() && (body || token === sequence)) {
    if (body) sequence++
    adoptCharacterArtManifest(value)
  }
  if (body && typeof BroadcastChannel !== 'undefined') {
    let channel: BroadcastChannel | undefined
    try {
      channel = new BroadcastChannel(CHARACTER_ART_CHANNEL)
      channel.postMessage({ sender: CHARACTER_ART_SENDER, identity })
    } catch { /* Local state already adopted the saved manifest. */ }
    finally { channel?.close() }
  }
  return value
}
export const characterArtApi = {
  get: (options: { signal?: AbortSignal } = {}) => request(undefined, options.signal),
  save: (body: CharacterArtSavePayload, options: { signal?: AbortSignal } = {}) => request(body, options.signal),
}
