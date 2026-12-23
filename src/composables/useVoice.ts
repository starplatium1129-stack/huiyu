import { computed, effectScope, getCurrentScope, onScopeDispose, shallowRef } from 'vue'
import type { VoiceAvailability } from './useVoicePreparation.ts'
import type { createVoiceController, SpeculativeVoiceHint, VoiceTurnMetrics } from './useVoiceController.ts'

export type { VoiceAvailability, SpeculativeVoiceHint, VoiceTurnMetrics }

type VoiceController = ReturnType<typeof createVoiceController>
type VoiceOptions = Parameters<typeof createVoiceController>[0]
type StartTurnMeta = Parameters<VoiceController['startTurn']>[0]
type StopOptions = Parameters<VoiceController['stop']>[0]

const EMPTY_AVAILABILITY: VoiceAvailability = { online: false, voices: {} }

export function useVoice(options: VoiceOptions) {
  const impl = shallowRef<VoiceController | null>(null)
  const scope = effectScope(true)
  let disposed = false
  let pending: Promise<VoiceController> | null = null
  let pendingVolume: number | undefined
  let queuedTurn: Array<(controller: VoiceController) => void> = []
  let activeQueuedMid: string | null = null

  function ensureImpl(): Promise<VoiceController> {
    if (impl.value) return Promise.resolve(impl.value)
    if (!pending) {
      pending = import('./useVoiceController.ts').then(({ createVoiceController }) => {
        const created = scope.run(() => createVoiceController(options))!
        if (disposed) {
          created.destroy()
          scope.stop()
          return created
        }
        if (pendingVolume !== undefined) created.setVolume(pendingVolume)
        impl.value = created
        const ops = queuedTurn
        queuedTurn = []
        activeQueuedMid = null
        for (const op of ops) op(created)
        return created
      }).catch(error => {
        pending = null
        throw error
      })
    }
    return pending
  }

  function destroy() {
    if (disposed) return
    disposed = true
    queuedTurn = []
    activeQueuedMid = null
    impl.value?.destroy()
    scope.stop()
    impl.value = null
  }

  if (getCurrentScope()) {
    onScopeDispose(destroy)
  }

  const availability = computed<VoiceAvailability>(() => impl.value?.availability.value ?? EMPTY_AVAILABILITY)

  return {
    availability,
    refreshAvailability: async (...args: Parameters<VoiceController['refreshAvailability']>) => {
      if (disposed) return EMPTY_AVAILABILITY
      const controller = await ensureImpl()
      return disposed ? EMPTY_AVAILABILITY : controller.refreshAvailability(...args)
    },
    readyFor: (voice: string) => impl.value?.readyFor(voice) ?? false,
    prepare: async (...args: Parameters<VoiceController['prepare']>) => {
      if (disposed) return false
      const controller = await ensureImpl()
      return disposed ? false : controller.prepare(...args)
    },
    ensureAudioContext: () => {
      if (impl.value) { impl.value.ensureAudioContext(); return }
      if (!disposed) void ensureImpl().then(c => { if (!disposed) c.ensureAudioContext() }).catch(() => {})
    },
    isActive: () => impl.value?.isActive() ?? queuedTurn.length > 0,
    ownsTurn: (mid: string) => impl.value ? impl.value.ownsTurn(mid) : activeQueuedMid === mid,
    wantsJapanese: (voice: string) => impl.value?.wantsJapanese(voice) ?? false,
    speculativeVoiceHint: (voice: string): SpeculativeVoiceHint | undefined => impl.value?.speculativeVoiceHint(voice),
    startTurn: (meta: StartTurnMeta) => {
      if (impl.value) { impl.value.startTurn(meta); return }
      if (disposed) return
      activeQueuedMid = meta.mid
      queuedTurn = [c => c.startTurn(meta)]
      void ensureImpl().catch(() => { queuedTurn = []; activeQueuedMid = null })
    },
    setTurnEmotion: (emotion: string, explicit = false) => {
      if (impl.value) { impl.value.setTurnEmotion(emotion, explicit); return }
      if (queuedTurn.length) queuedTurn.push(c => c.setTurnEmotion(emotion, explicit))
    },
    append: (text: string) => {
      if (impl.value) { impl.value.append(text); return }
      if (queuedTurn.length) queuedTurn.push(c => c.append(text))
    },
    appendJapanese: (text: string) => {
      if (impl.value) { impl.value.appendJapanese(text); return }
      if (queuedTurn.length) queuedTurn.push(c => c.appendJapanese(text))
    },
    finishTurn: () => {
      if (impl.value) { impl.value.finishTurn(); return }
      if (queuedTurn.length) queuedTurn.push(c => c.finishTurn())
    },
    stop: (opts?: StopOptions) => {
      queuedTurn = []
      activeQueuedMid = null
      impl.value?.stop(opts)
    },
    destroy,
    playMessage: (mid: string) => impl.value?.playMessage(mid) ?? false,
    hasAudio: (mid: string) => impl.value?.hasAudio(mid) ?? false,
    cachedAudio: (mid: string) => impl.value?.cachedAudio(mid) ?? [],
    clearMessages: (mids: string[]) => { impl.value?.clearMessages(mids) },
    setVolume: (value: number) => {
      pendingVolume = value
      impl.value?.setVolume(value)
    },
    lastTurnMetrics: () => impl.value?.lastTurnMetrics() ?? null,
  }
}
