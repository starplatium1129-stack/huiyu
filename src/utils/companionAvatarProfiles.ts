import {
  type Live2DAdapterProfile,
  NENE_BUILTIN_PROFILE,
  NATSUME_BUILTIN_PROFILE,
  validateAdapterProfile,
} from '../live2d/adapterProfile.ts'
import {
  getCompanionAvatar,
  getCompanionCharacter,
  registerCompanionAvatarEntry,
  type CompanionAvatarDefinition,
  type CompanionCharacterDefinition,
} from './companionRegistry.ts'

const profiles = new Map<string, Live2DAdapterProfile>([
  [NENE_BUILTIN_PROFILE.profileId, NENE_BUILTIN_PROFILE],
  [NATSUME_BUILTIN_PROFILE.profileId, NATSUME_BUILTIN_PROFILE],
])

export function registerCompanionAvatar(
  avatar: CompanionAvatarDefinition,
  profile?: Live2DAdapterProfile,
): void {
  if (!avatar.id || typeof avatar.id !== 'string') {
    throw new Error('Invalid companion avatar ID')
  }
  if (!avatar.characterId || !getCompanionCharacter(avatar.characterId)) {
    throw new Error(`Companion avatar references unknown characterId: "${avatar.characterId}"`)
  }
  if (!avatar.profileId || typeof avatar.profileId !== 'string') {
    throw new Error('profileId is required on avatar')
  }
  const targetProfile = profile || profiles.get(avatar.profileId)
  if (!targetProfile) {
    throw new Error(`Companion avatar references unknown profileId: "${avatar.profileId}"`)
  }
  if (targetProfile.profileId !== avatar.profileId || targetProfile.avatarId !== avatar.id) {
    throw new Error('Adapter profile identity must match its avatar')
  }
  if (profile) {
    const { valid, errors } = validateAdapterProfile(profile)
    if (!valid) {
      throw new Error(`Invalid adapter profile: ${errors.join(', ')}`)
    }
    profiles.set(profile.profileId, profile)
  }
  registerCompanionAvatarEntry(avatar)
}

export function resolveCompanionAvatar(
  characterId: string,
  avatarId?: string,
): { character: CompanionCharacterDefinition; avatar: CompanionAvatarDefinition; profile: Live2DAdapterProfile } | null {
  const character = getCompanionCharacter(characterId)
  if (!character) return null

  const avatar = getCompanionAvatar(characterId, avatarId)
  if (!avatar) return null

  const profile = profiles.get(avatar.profileId)
  if (!profile || profile.avatarId !== avatar.id) return null

  return { character, avatar, profile }
}
