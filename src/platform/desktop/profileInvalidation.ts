import type { ProfileDomain } from '../../../types/profile'

export interface ProfileAuthority {
  workspaceId: string
  principalId: string
  runtimeEpoch: string
  generation: number
  windowId: string
}
export interface ProfileInvalidation extends ProfileAuthority {
  changeId: string
  domain?: ProfileDomain
}

const domains: readonly ProfileDomain[] = ['settings', 'chat', 'draft']
export function makeProfileInvalidation(authority: ProfileAuthority, domain?: ProfileDomain): ProfileInvalidation {
  return { ...authority, changeId: crypto.randomUUID(), domain }
}

export function createProfileInvalidationReceiver(
  getAuthority: () => ProfileAuthority | undefined,
  refresh: (domains?: ProfileDomain[]) => void,
) {
  const seen = new Set<string>()
  return (payload: unknown) => {
    const current = getAuthority(), signal = payload as Partial<ProfileInvalidation> | null
    if (!current || !signal || signal.workspaceId !== current.workspaceId || signal.generation !== current.generation
      || signal.principalId !== current.principalId || signal.runtimeEpoch !== current.runtimeEpoch
      || typeof signal.windowId !== 'string' || signal.windowId === current.windowId
      || typeof signal.changeId !== 'string' || signal.changeId.length !== 36
      || signal.domain !== undefined && !domains.includes(signal.domain)
      || seen.has(signal.changeId)) return
    seen.add(signal.changeId)
    if (seen.size > 128) seen.delete(seen.values().next().value!)
    refresh(signal.domain ? [signal.domain] : undefined)
  }
}
