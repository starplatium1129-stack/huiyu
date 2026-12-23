import { runtimeFetch } from '../platform/runtimeUrl.ts'
import { downloadBlob } from '../utils/artworkDownload'
import { writeProfileLocal, type ProfileWriteReceipt, profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { computed, onUnmounted, reactive, ref, shallowRef } from 'vue'
import { apiClient } from '../api/client.ts'
import {
  buildCalibratedProfile, calibratedBinding, calibrationValue, connectModelPreview,
  createModelPreviewUrls, inspectModelFiles,
  type CalibrationBinding, type ModelInspection, type ModelParameter,
} from '../live2d/modelInspector.ts'
import { validateAdapterProfile, type Live2DAdapterProfile } from '../live2d/adapterProfile.ts'
import type { Live2DModelHandle, Live2DStageSession } from '../live2d/types.ts'
import { getCompanionCharacter } from '../utils/companionRegistry.ts'
import { resolveCompanionAvatar } from '../utils/companionAvatarProfiles.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { tComposablesRoot } from '@/i18n/composablesRoot'

interface SavedModel { id: string; revision: string; fingerprint: string; profile: Live2DAdapterProfile; disabled?: boolean; canRollback?: boolean }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const emptyBinding = (): CalibrationBinding => ({ id: '', closed: 0, open: 1 })
const emptyIdentity = () => ({ id: '', name: '', persona: '', author: '', terms: '' })
function profileBindings(profile?: Live2DAdapterProfile): [CalibrationBinding, CalibrationBinding, CalibrationBinding] {
  const bindings: [CalibrationBinding, CalibrationBinding, CalibrationBinding] = [emptyBinding(), emptyBinding(), emptyBinding()]
  const mouth = profile?.parameterBindings.mouth
  if (mouth) bindings[0] = { id: mouth.id, closed: mouth.closed ?? 0, open: mouth.open ?? mouth.scale }
  for (const [index, id] of (profile?.parameterBindings.blink || []).slice(0, 2).entries()) {
    const calibration = profile?.parameterBindings.blinkCalibration?.[id]
    bindings[index + 1] = { id, closed: calibration?.closed ?? 0, open: calibration?.open ?? 1 }
  }
  return bindings
}

export function useModelStudio(hostId: string) {
  const inspection = shallowRef<ModelInspection | null>(null)
  const parameters = ref<ModelParameter[]>([])
  const busy = ref(false), ready = ref(false), message = ref(tComposablesRoot('msInitHint'))
  const previewLoading = ref(false), previewFailed = ref(false)
  const saved = shallowRef<SavedModel | null>(null)
  const needsReload = ref(false)
  const identity = reactive(emptyIdentity())
  const mouth = reactive(emptyBinding()), leftEye = reactive(emptyBinding()), rightEye = reactive(emptyBinding())
  const formSnapshot = () => JSON.stringify({ identity, mouth, leftEye, rightEye })
  const savedForm = ref(formSnapshot())
  const dirty = computed(() => formSnapshot() !== savedForm.value)
  const draftSaving = ref(false)
  // Parameter ranges and endpoints change independently of the frame's level.
  const previewMouth = computed(() => {
    if (mouth.id) calibratedBinding(mouth, parameters.value)
    return { ...mouth }
  })
  const previewEyes = computed(() => [leftEye, rightEye].filter(eye => eye.id).map(eye => {
    calibratedBinding(eye, parameters.value)
    return { ...eye }
  }))
  const level = ref(0), blinkLevel = ref(1)
  const previewChannel = ref<'none' | 'mouth' | 'blink' | 'focus'>('none')
  const focusX = ref(0), focusY = ref(0)
  const expressions = ref<string[]>([]), motions = ref<{ group: string; index: number }[]>([])
  let session: Live2DStageSession | null = null, model: Live2DModelHandle | null = null
  let generation = 0, abort: AbortController | null = null, releaseUrls: (() => void) | null = null
  let request: AbortController | null = null
  let inspectionRequest: AbortController | null = null, disposed = false
  let baseline = new Map<string, number>()
  let loadTimer: ReturnType<typeof setTimeout> | undefined
  let playbackTimer: ReturnType<typeof setTimeout> | undefined
  let playbackVersion = 0
  let playback: { group: string; started: boolean } | null = null
  const fingerprint = computed(() => saved.value?.fingerprint || inspection.value?.fingerprint || '')
  const endpoint = () => `/api/live2d-import/${encodeURIComponent(saved.value?.id || identity.id)}`
  const rawProfile = () => buildCalibratedProfile(identity.id, parameters.value, mouth, [leftEye, rightEye], saved.value?.profile)

  function stopTest() {
    playbackVersion++; clearTimeout(playbackTimer); playback = null
    previewChannel.value = 'none'
    try { model?.stopAnimation?.() } catch { /* A released SDK must not prevent teardown. */ }
    for (const [id, value] of baseline) {
      try { model?.setParameterValueById(id, value, 1) } catch { /* Continue restoring remaining parameters. */ }
    }
    try { model?.focus(0, 0) } catch { /* Best effort for a released model. */ }
  }
  function stopPreview() {
    generation++; clearTimeout(loadTimer); abort?.abort(); abort = null
    inspectionRequest?.abort(); inspectionRequest = null
    stopTest()
    const previous = session; session = null; model = null; baseline.clear()
    try { previous?.destroy() } catch { /* Continue cleanup even when a renderer has already failed. */ } finally {
      releaseUrls?.(); releaseUrls = null; ready.value = false; parameters.value = []; busy.value = false
      previewLoading.value = false; previewFailed.value = false
    }
  }
  function releasePreview() {
    const loading = previewLoading.value
    stopPreview(); message.value = loading ? tComposablesRoot('msPreviewCancelled') : tComposablesRoot('msPreviewReleased')
  }
  function failPreview(token: number, error: unknown) {
    if (token !== generation) return
    stopPreview(); previewFailed.value = true; message.value = errorText(error)
  }
  function dispose() { disposed = true; request?.abort(); request = null; stopPreview() }
  function checkMaintenance() {
    if (busy.value || request) throw new Error('MODEL_BUSY')
    if (inspection.value && !saved.value) throw new Error('UNSAVED_MODEL_IMPORT')
    if (!fingerprint.value && dirty.value) throw new Error('UNSAVED_MODEL_FORM')
  }
  let draftReceipt: ProfileWriteReceipt | null = null
  const releaseMaintenance = registerMaintenanceParticipant(async () => {
    checkMaintenance()
    if (!dirty.value && !draftSaving.value) return
    // A draft can recover edits, but never replaces the saved configuration baseline.
    await draftReceipt?.confirm()
    checkMaintenance()
    if (dirty.value && localStorage.getItem(draftKey()) !== formSnapshot()) throw new Error('UNSAVED_MODEL_FORM')
  })
  onUnmounted(() => { releaseMaintenance(); dispose() })

  function applyTest() {
    if (!model) return
    try {
      if (playback) {
        const group = model.getActiveMotionGroup?.()
        if (group === playback.group) playback.started = true
        else if (playback.started && group !== undefined) stopTest()
      }
      if (previewChannel.value === 'mouth' && mouth.id) {
        const binding = previewMouth.value
        model.setParameterValueById(binding.id, calibrationValue(binding, level.value), 1)
      }
      if (previewChannel.value === 'blink') for (const eye of previewEyes.value)
        model.setParameterValueById(eye.id, calibrationValue(eye, blinkLevel.value), 1)
    } catch (error) {
      stopTest(); message.value = errorText(error)
    }
  }
  function test(channel: 'mouth' | 'blink' | 'focus') {
    try {
      if (!ready.value) throw new Error(tComposablesRoot('msLoadPreviewFirst'))
      stopTest()
      for (const binding of channel === 'mouth' ? [mouth] : channel === 'blink' ? [leftEye, rightEye] : []) {
        if (binding.id) calibratedBinding(binding, parameters.value)
      }
      previewChannel.value = channel
      if (channel === 'focus') {
        if (![focusX.value, focusY.value].every(Number.isFinite)) throw new Error(tComposablesRoot('msGazeInvalidNumber'))
        model?.focus(Math.max(-1, Math.min(1, focusX.value)), Math.max(-1, Math.min(1, focusY.value)))
      }
      applyTest()
    } catch (error) { message.value = errorText(error) }
  }
  function selectBinding(binding: CalibrationBinding) {
    stopTest()
    const parameter = parameters.value.find(item => item.id === binding.id)
    if (parameter) { binding.closed = parameter.min; binding.open = parameter.max }
  }
  function restoreBindings(profile?: Live2DAdapterProfile) {
    const bindings = profileBindings(profile)
    for (const [index, binding] of [mouth, leftEye, rightEye].entries()) Object.assign(binding, bindings[index])
  }
  async function selectFiles(files: readonly File[]) {
    if (disposed) return
    const leavingSaved = saved.value !== null
    request?.abort(); request = null
    stopPreview(); saved.value = null; needsReload.value = false; inspection.value = null; restoreBindings()
    if (leavingSaved) {
      Object.assign(identity, emptyIdentity())
      savedForm.value = formSnapshot()
    }
    const token = generation, controller = new AbortController(); inspectionRequest = controller; busy.value = true
    try {
      const result = await inspectModelFiles(files, controller.signal)
      if (token !== generation || controller.signal.aborted) return
      inspection.value = result
      expressions.value = result.candidates.expressions.map(item => item.name)
      motions.value = result.candidates.motions
      message.value = result.valid ? tComposablesRoot('msInspectPassed') : tComposablesRoot('msInspectFailed')
    } catch (error) { if (token === generation && !controller.signal.aborted) message.value = errorText(error) }
    finally { if (token === generation) busy.value = false; if (inspectionRequest === controller) inspectionRequest = null }
  }
  async function openExisting(id: string) {
    request?.abort(); request = null
    stopPreview(); inspection.value = null; saved.value = null; restoreBindings(); needsReload.value = false
    const token = generation, controller = new AbortController(); request = controller; busy.value = true
    try {
      const value = await apiClient.request<SavedModel>(`/api/live2d-import/${encodeURIComponent(id)}`, { cache: 'no-store', signal: controller.signal })
      if (token !== generation || controller.signal.aborted) return
      const character = getCompanionCharacter(id)
      if (value.id !== id || !validateAdapterProfile(value.profile).valid || !value.fingerprint) throw new Error(tComposablesRoot('msSavedConfigInvalid'))
      saved.value = value
      Object.assign(identity, { id, name: character?.name || id, persona: character?.personaPrompt || '', author: '', terms: '' })
      restoreBindings(value.profile); savedForm.value = formSnapshot()
      const avatar = resolveCompanionAvatar(id)?.avatar
      expressions.value = avatar?.expressions?.map(item => item.id) || []
      motions.value = Object.values(value.profile.interactions || {}).map(item => ({ group: item.group, index: 0 }))
      message.value = value.disabled ? tComposablesRoot('msModelDisabled') : tComposablesRoot('msConfigLoaded')
    } catch (error) { if (token === generation && !controller.signal.aborted) message.value = errorText(error) }
    finally { if (token === generation) busy.value = false; if (request === controller) request = null }
  }
  async function preview() {
    if (busy.value) return
    if (saved.value?.disabled) { message.value = tComposablesRoot('msDisabledReloadHint'); return }
    stopPreview(); const token = generation; busy.value = true; previewLoading.value = true
    message.value = tComposablesRoot('msLoadingModel')
    try {
      const controller = new AbortController(); abort = controller
      loadTimer = setTimeout(() => failPreview(token, new Error(tComposablesRoot('msLoadTimeout'))), 30000)
      let modelUrl = saved.value ? resolveCompanionAvatar(identity.id)?.avatar.modelPath : undefined
      if (!saved.value && inspection.value) {
        const urls = await createModelPreviewUrls(inspection.value, controller.signal)
        if (token !== generation) { urls.release(); return }
        modelUrl = urls.modelUrl; releaseUrls = urls.release
      }
      if (!modelUrl) throw new Error(tComposablesRoot('msNoPreviewableModel'))
      // Connecting creates a session; only the model callbacks complete this load.
      const connected = await connectModelPreview(`#${hostId}`, modelUrl, controller.signal, value => {
        if (token !== generation) return
        model = value
        const enumeration = value.enumerateParameters?.()
        parameters.value = enumeration?.supported ? enumeration.parameters.map(item => ({ id: item.id, min: item.minimum, max: item.maximum, default: item.defaultValue, value: item.value })) : []
        baseline = new Map(parameters.value.map(item => [item.id, item.value ?? item.default]))
        value.onBeforeModelUpdate(() => { if (token === generation && model === value) applyTest() })
        clearTimeout(loadTimer); ready.value = true; previewLoading.value = false; busy.value = false
        message.value = parameters.value.length ? tComposablesRoot('msPreviewLoadedParams', { count: parameters.value.length }) : tComposablesRoot('msPreviewNoParamEnum')
      }, error => failPreview(token, error))
      if (token !== generation) connected.destroy()
      else session = connected
    } catch (error) { failPreview(token, error) }
  }
  async function play(kind: 'expression' | 'motion', name: string, index = 0) {
    stopTest(); const current = model, token = generation, playbackToken = playbackVersion
    try {
      if (!current || !ready.value) throw new Error(tComposablesRoot('msLoadPreviewFirst'))
      if (kind === 'expression' ? !expressions.value.includes(name) : !motions.value.some(item => item.group === name && item.index === index)) throw new Error(tComposablesRoot('msItemNotInCandidates'))
      if (kind === 'motion') playback = { group: name, started: false }
      playbackTimer = setTimeout(() => {
        if (token === generation && playbackToken === playbackVersion) stopTest()
      }, kind === 'expression' ? 5000 : 30000)
      const result = kind === 'expression' ? await current?.expression(name) : await current?.motion(name, index, 3)
      if (token !== generation || current !== model || playbackToken !== playbackVersion) return
      if (!result) stopTest()
      message.value = result ? tComposablesRoot('msPreviewPlaying') : tComposablesRoot('msPreviewPlayFailed')
    } catch (error) { if (token === generation && playbackToken === playbackVersion) { stopTest(); message.value = errorText(error) } }
  }
  function draftKey() { if (!fingerprint.value) throw new Error(tComposablesRoot('msSelectModelFirst')); return `aics-model-draft-${fingerprint.value}` }
  async function saveDraft() {
    if (draftSaving.value || busy.value || disposed) return
    const token = generation
    draftSaving.value = true
    try {
      const key = draftKey(), snapshot = formSnapshot()
      draftReceipt = writeProfileLocal(key, snapshot)
      await draftReceipt.confirm()
      if (token === generation && !disposed) message.value = snapshot === formSnapshot()
        ? tComposablesRoot('msDraftSaved')
        : tComposablesRoot('msPrevDraftSaved')
    } catch (error) { if (token === generation && !disposed) message.value = tComposablesRoot('msDraftSaveFailed', { reason: errorText(error) }) }
    finally { draftSaving.value = false }
  }
  function restoreDraft() {
    try {
      const text = localStorage.getItem(draftKey()); if (!text) throw new Error(tComposablesRoot('msNoDraft'))
      if (!ready.value || !parameters.value.length) throw new Error(tComposablesRoot('msLoadPreviewForDraft'))
      if (text.length > 65536) throw new Error(tComposablesRoot('msDraftTooLarge'))
      const value = JSON.parse(text)
      const readBinding = (binding: unknown): CalibrationBinding => {
        if (!binding || typeof binding !== 'object') throw new Error(tComposablesRoot('msDraftBindingsInvalid'))
        const b = binding as CalibrationBinding
        if (typeof b.id !== 'string' || ![b.closed, b.open].every(Number.isFinite)) throw new Error(tComposablesRoot('msDraftBindingsInvalid'))
        return { id: b.id, closed: b.closed, open: b.open }
      }
      const bindings = [readBinding(value.mouth), readBinding(value.leftEye), readBinding(value.rightEye)] as const
      const candidateIdentity = { ...identity }
      if (!saved.value) for (const key of Object.keys(candidateIdentity) as (keyof typeof identity)[]) {
        if (typeof value.identity?.[key] !== 'string' || value.identity[key].length > 8000) throw new Error(tComposablesRoot('msDraftProfileInvalid'))
        candidateIdentity[key] = value.identity[key]
      }
      buildCalibratedProfile(candidateIdentity.id, parameters.value, bindings[0], bindings.slice(1), saved.value?.profile)
      stopTest(); Object.assign(identity, candidateIdentity)
      for (const [index, binding] of [mouth, leftEye, rightEye].entries()) Object.assign(binding, bindings[index])
      message.value = tComposablesRoot('msDraftRestored')
    } catch (error) { message.value = errorText(error) }
  }
  function undo() { stopTest(); restoreBindings(saved.value?.profile); message.value = tComposablesRoot('msCalibrationReverted') }
  async function save() {
    if (!isLocalStudioHost() || busy.value || saved.value?.disabled) return
    const token = generation, controller = new AbortController(), previous = saved.value
    busy.value = true; request = controller
    try {
      if (!ready.value || !parameters.value.length) throw new Error(tComposablesRoot('msLoadModelBeforeSave'))
      if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(identity.id) || ['nene', 'natsume'].includes(identity.id)) throw new Error(tComposablesRoot('msInvalidCharId'))
      const profile = rawProfile()
      if (previous) {
        if (identity.id !== previous.id) throw new Error(tComposablesRoot('msCannotRenameId'))
        const result = await apiClient.request<SavedModel>(endpoint(), { method: 'PUT', signal: controller.signal, body: { profile, revision: previous.revision, fingerprint: previous.fingerprint } })
        if (token !== generation || controller.signal.aborted) return
        saved.value = { ...previous, ...result, profile }
      } else {
        if (!identity.name.trim() || !identity.persona.trim() || !identity.author.trim() || !identity.terms.trim()) throw new Error(tComposablesRoot('msMissingProfileFields'))
        if (!inspection.value?.valid) throw new Error(tComposablesRoot('msInspectNotPassed'))
        const form = new FormData()
        for (const item of inspection.value.entries) form.append('files', item.file, item.file.name)
        form.append('paths', JSON.stringify(inspection.value.entries.map(item => item.path)))
        form.append('metadata', JSON.stringify({ ...identity, entryPath: inspection.value.entryPath, profile }))
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])
        const response = await runtimeFetch('/api/live2d-import', { method: 'POST', body: form, signal })
        const result = await response.json()
        signal.throwIfAborted()
        if (token !== generation || controller.signal.aborted) return
        if (!response.ok) throw new Error(result.error || tComposablesRoot('msImportFailed'))
        saved.value = { ...result, profile, fingerprint: result.fingerprint || fingerprint.value }
      }
      needsReload.value = true; message.value = tComposablesRoot('msSavedReloadHint')
      savedForm.value = formSnapshot()
    } catch (error) { if (token === generation) message.value = tComposablesRoot('msImportUnconfirmed', { reason: error instanceof Error && error.name === 'TimeoutError' ? tComposablesRoot('msImportTimeout') : errorText(error) }) }
    finally { if (token === generation) busy.value = false; if (request === controller) request = null }
  }
  async function rollback() {
    if (!saved.value || busy.value || saved.value.disabled || !isLocalStudioHost()) return
    const token = generation, controller = new AbortController(), previous = saved.value
    busy.value = true; request = controller
    try {
      const value = await apiClient.request<SavedModel>(`${endpoint()}/rollback`, { method: 'POST', signal: controller.signal, body: { revision: previous.revision, fingerprint: previous.fingerprint } })
      if (token !== generation || controller.signal.aborted) return
      if (!validateAdapterProfile(value.profile).valid) throw new Error(tComposablesRoot('msHistoryConfigInvalid'))
      stopTest(); saved.value = { ...previous, ...value }; restoreBindings(saved.value.profile); savedForm.value = formSnapshot(); needsReload.value = true
      message.value = tComposablesRoot('msHistoryRestored')
    } catch (error) { if (token === generation) message.value = errorText(error) }
    finally { if (token === generation) busy.value = false; if (request === controller) request = null }
  }
  function exportProfile() {
    try {
      downloadBlob(new Blob([JSON.stringify({ fingerprint: fingerprint.value, profile: rawProfile() }, null, 2)], { type: 'application/json' }), `${identity.id || 'model'}-profile.json`)
    } catch (error) { message.value = errorText(error) }
  }
  async function deactivate() {
    if (!saved.value || saved.value.disabled || busy.value || !isLocalStudioHost()) return
    const token = generation, controller = new AbortController(), previous = saved.value
    busy.value = true; request = controller
    try {
      const value = await apiClient.request<SavedModel>(endpoint(), { method: 'DELETE', signal: controller.signal, body: { revision: previous.revision, fingerprint: previous.fingerprint } })
      if (token !== generation || controller.signal.aborted) return
      if (value.disabled !== true || value.id !== previous.id) throw new Error(tComposablesRoot('msDisableUnconfirmed'))
      stopPreview(); saved.value = { ...previous, ...value }; needsReload.value = true
      message.value = tComposablesRoot('msDisabledSuccess')
    } catch (error) {
      if (token === generation) message.value = tComposablesRoot('msDisableError', { reason: errorText(error) })
    } finally { if (token === generation) busy.value = false; if (request === controller) request = null }
  }
  async function importProfile(file: File) {
    if (busy.value) return
    busy.value = true
    const token = generation, expectedFingerprint = fingerprint.value
    try {
      if (!ready.value || !parameters.value.length || !expectedFingerprint) throw new Error(tComposablesRoot('msLoadPreviewForConfig'))
      if (file.size > 65536) throw new Error(tComposablesRoot('msConfigTooLarge'))
      const data = JSON.parse(await file.text())
      if (token !== generation || expectedFingerprint !== fingerprint.value) return
      if (data.fingerprint !== expectedFingerprint || !validateAdapterProfile(data.profile).valid) throw new Error(tComposablesRoot('msConfigFingerprintMismatch'))
      const p = data.profile as Live2DAdapterProfile
      const expected = saved.value?.profile
      if (expected && (p.avatarId !== expected.avatarId || p.profileId !== expected.profileId)) throw new Error(tComposablesRoot('msConfigOtherVariant'))
      const [candidateMouth, ...candidateEyes] = profileBindings(p)
      buildCalibratedProfile(identity.id, parameters.value, candidateMouth, candidateEyes, expected)
      stopTest(); restoreBindings(p); message.value = tComposablesRoot('msCalibrationLoaded')
    } catch (error) { if (token === generation) message.value = errorText(error) }
    finally { if (token === generation) busy.value = false }
  }
  return { inspection, parameters, busy, ready, previewLoading, previewFailed, message, identity, saved, needsReload, dirty, draftSaving, mouth, leftEye, rightEye,
    level, blinkLevel, focusX, focusY, expressions, motions, fingerprint, selectFiles, openExisting, preview, test,
    selectBinding, stopTest, releasePreview, dispose, play, saveDraft, restoreDraft, undo, save, rollback, deactivate, exportProfile, importProfile }
}
