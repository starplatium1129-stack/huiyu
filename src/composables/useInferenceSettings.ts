import { computed, onScopeDispose, reactive, ref } from 'vue'
import { inferenceSettingsApi, inferenceSettingKeys } from '@/api/inferenceSetupApi'
import type {
  InferenceSettings, InferenceSettingsResponse, InferenceDiagnostics,
  InferenceProbeResponse, InferenceDiscovery, LocalPythonCandidate,
} from '@/types/generation'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { tComposablesRoot } from '@/i18n/composablesRoot'

export function useInferenceSettings() {
  const isLocal = isLocalStudioHost()
  const draft = reactive<InferenceSettings>({ engine: 'native', videoEngine: 'comfy', acceleration: 'auto', memoryPolicy: 'auto', adapterMemoryPolicy: 'offload', modelsRoot: '', lorasRoot: '', python: '', adapterPython: null, worker: '', remoteUrl: '', remoteKey: '', remoteServe: false, remotePort: 3211 })
  const snapshot = ref<InferenceSettingsResponse | null>(null)
  const diagnostics = ref<InferenceDiagnostics | null>(null)
  const discovery = ref<InferenceDiscovery | null>(null)
  const probe = ref<InferenceProbeResponse | null>(null)
  const probing = ref(false)
  const probeError = ref('')
  let probeController: AbortController | null = null
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  const notice = ref('')
  const dirty = computed(() => !!snapshot.value && inferenceSettingKeys.some(key => draft[key] !== snapshot.value!.configured[key]))
  const adoptionChanges = computed(() => !!snapshot.value && !!discovery.value && inferenceSettingKeys.some(key => discovery.value!.suggested[key] !== snapshot.value!.configured[key]))
  let disposed = false
  let controller: AbortController | null = null
  function apply(result: InferenceSettingsResponse, previous: InferenceSettings) {
    for (const key of inferenceSettingKeys) {
      if (!snapshot.value || draft[key] === previous[key]) {
        if (key === 'engine') draft.engine = result.configured.engine
        else if (key === 'videoEngine') draft.videoEngine = result.configured.videoEngine
        else if (key === 'acceleration') draft.acceleration = result.configured.acceleration
        else if (key === 'memoryPolicy') draft.memoryPolicy = result.configured.memoryPolicy
        else if (key === 'adapterMemoryPolicy') draft.adapterMemoryPolicy = result.configured.adapterMemoryPolicy
        else if (key === 'adapterPython') draft.adapterPython = result.configured.adapterPython
        else if (key === 'remoteServe') draft.remoteServe = result.configured.remoteServe
        else if (key === 'remotePort') draft.remotePort = result.configured.remotePort
        else draft[key] = result.configured[key]
      }
    }
    snapshot.value = { ...result, active: { ...result.active }, configured: { ...result.configured }, environmentOverrides: [...result.environmentOverrides] }
  }
  async function refresh() {
    if (!isLocal || loading.value || saving.value || disposed) return
    loading.value = true
    error.value = ''
    controller = new AbortController()
    const previous = { ...(snapshot.value?.configured ?? draft) }
    try {
      const result = await inferenceSettingsApi.getStatus(controller.signal)
      if (disposed) return
      apply(result, previous)
      diagnostics.value = { ...result.diagnostics, files: { ...result.diagnostics.files } }
      discovery.value = { ...result.discovery, suggested: { ...result.discovery.suggested }, missing: [...result.discovery.missing] }
    } catch (cause) {
      if (!disposed) error.value = cause instanceof Error ? cause.message : tComposablesRoot('isReadFailed')
    } finally { if (!disposed) loading.value = false }
  }
  async function save() {
    if (!isLocal || !snapshot.value || loading.value || saving.value || !dirty.value || disposed) return
    saving.value = true
    error.value = ''
    notice.value = ''
    controller = new AbortController()
    const submitted = { ...draft }
    let saved = false
    try {
      const result = await inferenceSettingsApi.save(submitted, controller.signal)
      if (disposed) return
      apply(result, submitted)
      diagnostics.value = null
      discovery.value = null
      saved = true
      notice.value = result.restartRequired ? tComposablesRoot('isSavedRestart') : tComposablesRoot('isSavedSynced')
    } catch (cause) {
      if (!disposed) error.value = cause instanceof Error ? cause.message : tComposablesRoot('isSaveFailed')
    } finally { if (!disposed) saving.value = false }
    if (saved && !disposed) await refresh()
  }
  async function diagnose() {
    if (!isLocal || probing.value || disposed) return
    probing.value = true
    probeError.value = ''
    probe.value = null
    probeController = new AbortController()
    try {
      const result = await inferenceSettingsApi.diagnose(probeController.signal)
      if (!disposed) probe.value = {
        ...result,
        probe: {
          ...result.probe,
          dependencies: { ...result.probe.dependencies },
          ...(result.probe.accelerationCapabilities
            ? {
                accelerationCapabilities: {
                  ...result.probe.accelerationCapabilities,
                  available: [...result.probe.accelerationCapabilities.available],
                },
              }
            : {}),
        },
      }
    } catch (cause) {
      if (!disposed) probeError.value = cause instanceof Error ? cause.message : tComposablesRoot('isDepCheckFailed')
    } finally { if (!disposed) probing.value = false }
  }
  async function adopt() {
    if (!discovery.value?.canAdopt || !adoptionChanges.value || dirty.value || loading.value || saving.value || disposed) return
    Object.assign(draft, discovery.value.suggested)
    await save()
  }
  function canAdoptPython(candidate: LocalPythonCandidate) {
    const overrides = snapshot.value?.environmentOverrides ?? []
    return candidate.anima && !overrides.includes('python') && candidate.python !== draft.python
      || candidate.adapters && !overrides.includes('adapterPython') && candidate.python !== draft.adapterPython
  }
  async function adoptPython(candidate: LocalPythonCandidate) {
    if (dirty.value || loading.value || saving.value || disposed || !canAdoptPython(candidate)) return
    const overrides = snapshot.value?.environmentOverrides ?? []
    if (candidate.anima && !overrides.includes('python')) draft.python = candidate.python
    if (candidate.adapters && !overrides.includes('adapterPython')) draft.adapterPython = candidate.python
    await save()
  }
  function resetDraft() {
    if (!snapshot.value) return
    const configured = snapshot.value.configured
    for (const key of inferenceSettingKeys) {
      if (key === 'engine') draft.engine = configured.engine
      else if (key === 'videoEngine') draft.videoEngine = configured.videoEngine
      else if (key === 'acceleration') draft.acceleration = configured.acceleration
      else if (key === 'memoryPolicy') draft.memoryPolicy = configured.memoryPolicy
      else if (key === 'adapterMemoryPolicy') draft.adapterMemoryPolicy = configured.adapterMemoryPolicy
      else if (key === 'adapterPython') draft.adapterPython = configured.adapterPython
      else if (key === 'remoteServe') draft.remoteServe = configured.remoteServe
      else if (key === 'remotePort') draft.remotePort = configured.remotePort
      else draft[key] = configured[key]
    }
    error.value = ''
    notice.value = ''
  }
  onScopeDispose(() => { disposed = true; controller?.abort(); probeController?.abort() })
  return { isLocal, draft, snapshot, diagnostics, discovery, adoptionChanges, adopt, adoptPython, canAdoptPython, loading, saving, error, notice, dirty, refresh, save, resetDraft, probe, probing, probeError, diagnose }
}
