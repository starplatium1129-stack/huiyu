import { apiClient } from '@/api/client'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'

export type SpeculativeLane = 'voice' | 'recipe' | 'all'

export interface CancelSpeculativeOptions {
  lane?: SpeculativeLane
  sessionId?: string
  accountId?: string
  reason?: 'client-cancel' | 'regenerate' | 'account-switch' | 'session-switch' | 'character-switch' | 'vram-pressure' | 'tool-call'
}

/**
 * Best-effort cancellation of backend speculative pre-execution work.
 * Never throws and never blocks formal user actions.
 */
export function cancelSpeculative(options: CancelSpeculativeOptions = {}): void {
  if (!isLocalStudioHost()) return
  void apiClient.request('/api/speculative/cancel', {
    method: 'POST',
    body: options,
    timeoutMs: 1500,
    keepalive: true,
  }).catch(() => {})
}
