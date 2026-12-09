import { chatApiAddressError, chatApiPreset, chatApiVendorFor } from '@/config/chatApi'
import { readChatPreferences } from '@/storage/chatPreferences'
import { abortableTask } from '@/utils/abortableTask'
import { createChatCredentials } from '@/utils/chatApiDrafts'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'

function encodeRoute(payload: Record<string, string>): Record<string, string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  return { 'x-aics-interrogate-api': btoa(String.fromCharCode(...bytes)) }
}

/** Drawing-room image reading must not substitute a different provider. */
export async function interrogateRoomHeaders(signal: AbortSignal, includeSecret: boolean): Promise<Record<string, string>> {
  signal.throwIfAborted()
  if (!isLocalStudioHost()) return {}
  const disabled = () => encodeRoute({ route: 'local-only' })
  try {
    const preferences = readChatPreferences()
    if (preferences?.provider === 'chatgpt') return encodeRoute({ route: 'chatgpt' })
    if (preferences?.provider !== 'api') return disabled()
    if (!preferences.apiConfiguredByUser) return encodeRoute({ route: 'host-api' })
    const personal = await personalInterrogateRoute(signal, includeSecret, preferences)
    return personal ? encodeRoute({ route: 'personal-api', ...personal }) : disabled()
  } catch {
    signal.throwIfAborted()
    return disabled()
  }
}

async function personalInterrogateRoute(signal: AbortSignal, includeSecret: boolean,
  preferences: NonNullable<ReturnType<typeof readChatPreferences>>, requireApiProvider = true): Promise<Record<string, string> | null> {
  if (!preferences.apiConfiguredByUser || !preferences.apiModel.trim()
    || chatApiAddressError(preferences.apiBaseUrl)) return null
  const { apiBaseUrl: baseUrl, apiModel: model, apiSettingsRevision } = preferences
  const vendor = chatApiVendorFor(baseUrl, model)
  if (vendor === 'strata') return null
  const lookup = AbortSignal.any([signal, AbortSignal.timeout(3000)])
  const apiKey = await abortableTask(() => createChatCredentials().load(baseUrl, ''), lookup)
  const current = readChatPreferences()
  if (!current?.apiConfiguredByUser || (requireApiProvider && current.provider !== 'api')
    || current.apiBaseUrl !== baseUrl || current.apiModel !== model
    || current.apiSettingsRevision !== apiSettingsRevision
    || (chatApiPreset(vendor).keyRequired && !apiKey)) return null
  return { baseUrl, model, ...(includeSecret ? { apiKey } : {}) }
}

/** Legacy selector for non-image cast fusion only. */
export async function interrogateChatHeaders(signal: AbortSignal, includeSecret: boolean): Promise<Record<string, string>> {
  if (!isLocalStudioHost()) return {}
  try {
    const preferences = readChatPreferences()
    const personal = preferences && await personalInterrogateRoute(signal, includeSecret, preferences, false)
    return personal ? encodeRoute(personal) : {}
  } catch {
    signal.throwIfAborted()
    return {}
  }
}
