import { computed, effectScope, onDeactivated, onScopeDispose, ref, shallowRef } from 'vue'
import type { NativeScreenSource } from '@/api/desktopScreenApi'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import type { createCompanionScreenWatchEngine, ScreenWatchOptions, ScreenWatchPace } from './companionScreenWatchEngine'
import { tComposablesCompanion } from '@/i18n/composablesCompanion'

export type { ScreenWatchPace }

type ScreenWatchEngine = ReturnType<typeof createCompanionScreenWatchEngine>
const EMPTY_SOURCES: NativeScreenSource[] = []

export function useCompanionScreenWatch(options: ScreenWatchOptions) {
  const pace = ref<ScreenWatchPace>('live')
  const listenForGaps = ref(false)
  const selectedSourceId = ref('monitor:0')
  const notice = ref('')
  const engine = shallowRef<ScreenWatchEngine | null>(null)
  const scope = effectScope(true)
  let disposed = false
  let pending: Promise<ScreenWatchEngine> | null = null

  const nativeMode = computed(() => isLocalStudioHost())
  const browserSupported = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const supported = computed(() => nativeMode.value || browserSupported)
  const origin = computed(() => options.connection()?.origin || '')

  function ensureEngine(): Promise<ScreenWatchEngine> {
    if (engine.value) return Promise.resolve(engine.value)
    if (!pending) {
      pending = import('./companionScreenWatchEngine').then(({ createCompanionScreenWatchEngine }) => {
        const created = scope.run(() => createCompanionScreenWatchEngine(options, { pace, listenForGaps, selectedSourceId, notice }))!
        if (disposed) {
          scope.stop()
          return created
        }
        engine.value = created
        return created
      }).catch(error => {
        pending = null
        throw error
      })
    }
    return pending
  }

  onDeactivated(() => { engine.value?.stop() })
  onScopeDispose(() => {
    disposed = true
    scope.stop()
    engine.value = null
  })

  return {
    state: computed<'idle' | 'choosing' | 'watching' | 'paused'>(() => engine.value?.state.value ?? 'idle'),
    pace,
    listenForGaps,
    audioAvailable: computed(() => engine.value?.audioAvailable.value ?? false),
    comment: computed(() => engine.value?.comment.value ?? ''),
    notice,
    supported,
    nativeMode,
    sources: computed<NativeScreenSource[]>(() => engine.value?.sources.value ?? EMPTY_SOURCES),
    loadingSources: computed(() => engine.value?.loadingSources.value ?? false),
    selectedSourceId,
    activeSourceTitle: computed(() => engine.value?.activeSourceTitle.value ?? ''),
    origin,
    canInspect: computed(() => engine.value?.canInspect.value ?? false),
    status: computed(() => engine.value?.status.value ?? (nativeMode.value ? tComposablesCompanion('screenStatusWaitingTarget') : tComposablesCompanion('screenStatusWaitingShare'))),
    inspecting: computed(() => engine.value?.inspecting.value ?? false),
    refreshSources: async () => (await ensureEngine()).refreshSources(),
    selectSource: (id: string) => {
      if (engine.value) engine.value.selectSource(id)
      else selectedSourceId.value = id
    },
    start: async (sourceId?: string) => (await ensureEngine()).start(sourceId),
    pause: (message?: string) => { engine.value?.pause(message) },
    resume: () => { engine.value?.resume() },
    inspectNow: () => { engine.value?.inspectNow() },
    stopForChange: () => { engine.value?.stopForChange() },
    stop: () => { engine.value?.stop() },
  }
}
