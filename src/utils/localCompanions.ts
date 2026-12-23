import { runtimeFetch } from '../platform/runtimeUrl.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { registerCompanionCharacter, type CompanionAvatarDefinition, type CompanionCharacterDefinition } from './companionRegistry.ts'
import { registerCompanionAvatar } from './companionAvatarProfiles.ts'
import { validateAdapterProfile, type Live2DAdapterProfile } from '../live2d/adapterProfile.ts'
import { tUtilsCompanionLazy } from '../i18n/utilsCompanionLazy.ts'

let loaded: Promise<void> | undefined

/** Load one saved companion on startup, or the complete directory on demand. */
export function loadLocalCompanions(id?: string): Promise<void> {
  if (!isLocalStudioHost()) return Promise.resolve()
  if (loaded) return loaded
  let current: Promise<void>
  current = (async () => {
    const query = id ? `?id=${encodeURIComponent(id)}` : ''
    const response = await runtimeFetch(`/api/live2d-companions${query}`, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(tUtilsCompanionLazy('localCompanionsHttpError', { status: response.status }))
    const entries: unknown = await response.json()
    if (!Array.isArray(entries)) throw new Error(tUtilsCompanionLazy('localCompanionsInvalidFormat'))
    for (const value of entries) {
      const entry = value as { character: CompanionCharacterDefinition; avatar: CompanionAvatarDefinition; profile: Live2DAdapterProfile }
      if (!entry.character || id && entry.character.id !== id || ['nene', 'natsume'].includes(entry.character.id)
        || entry.avatar?.characterId !== entry.character.id
        || entry.character.defaultAvatarId !== entry.avatar.id
        || entry.avatar.profileId !== entry.profile?.profileId || entry.profile.avatarId !== entry.avatar.id
        || !entry.avatar.modelPath.startsWith(`/api/live2d-local/${entry.character.id}/`)
        || !validateAdapterProfile(entry.profile).valid) continue
      registerCompanionCharacter(entry.character)
      registerCompanionAvatar(entry.avatar, entry.profile)
    }
  })().catch((error) => {
    if (loaded === current) loaded = undefined
    console.warn('本机 Live2D 角色目录暂不可用', error)
  })
  if (!id) loaded = current
  return current
}
