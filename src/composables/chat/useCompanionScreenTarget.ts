import { computed, shallowRef, watch } from 'vue'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import type { CompanionScreenTarget } from '@/types/companion'
import type { useCharacterRoomSession } from './useCharacterRoomSession'

/** Only the room writer knows the effective endpoint. Never mirror the key,
 * path, account or model into the companion dialogue's live snapshot. */
export function useCompanionScreenTarget(room: ReturnType<typeof useCharacterRoomSession>) {
  const target = shallowRef<CompanionScreenTarget | null>(null)
  const origin = computed(() => {
    if (!room.chatReady.value) return ''
    if (room.chatProvider.value === 'chatgpt') return room.chatGpt.ready.value ? 'https://api.openai.com' : ''
    if (room.chatProvider.value === 'strata' && room.strataVision.value) {
      const running = room.strataRunningProfile.value
      const port = room.strataProfiles.value.find(profile => profile.id === running)?.port
      return port && Number.isInteger(port) && port > 0 && port <= 65535 ? new URL(`http://127.0.0.1:${port}`).origin : ''
    }
    if (room.chatProvider.value !== 'api') return ''
    if (!room.useHostConfig.value && room.apiModel.value.trim() === 'huiyu-local' && isLocalStudioHost()) return ''
    try {
      const url = new URL(room.useHostConfig.value ? room.hostApiBaseUrl.value : room.apiBaseUrl.value)
      if (!url.username && !url.password && ['http:', 'https:'].includes(url.protocol) && url.origin.length <= 500) return url.origin
    } catch { /* An unresolved host configuration must never authorize a fallback. */ }
    return ''
  })
  // Include the room and credentials in the *in-memory* invalidation only.
  // Returning to the original endpoint does not revive an in-flight approval.
  watch([origin, runtimeResourceIdentity, room.activeChar, room.branchId, room.chatProvider,
    room.apiBaseUrl, room.apiKey, room.apiModel, room.useHostConfig, room.hostApiBaseUrl, room.hostApiModel,
    room.chatGpt.activeClientId, room.chatGpt.selectedModel, room.strataProfile, room.strataRunningProfile], () => {
    target.value = origin.value && typeof crypto.randomUUID === 'function'
      ? { origin: origin.value, revision: crypto.randomUUID() } : null
  }, { immediate: true, flush: 'sync' })
  return target
}
