import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'

const base = new URL('../../src/', import.meta.url)
const baseOfGeneration = new URL('composables/generation/', base)
const baseOfLive2d = new URL('composables/live2d/', base)

const mocks: Record<string, string> = {
  'utils/kreaStyleSelection.ts': 'export const kreaStyleState = () => ({ styleLoraId: "", styleLoraStrength: 1, secondaryStyleLoraId: "", secondaryStyleLoraStrength: 1 })',
  'api/client.ts': 'export class ApiClientError extends Error { kind = "network" } export const apiClient = { request: () => Promise.reject(new Error("unmocked")) }',
  'platform/runtimeUrl.ts': 'export const runtimeResourceIdentity = () => "local"',
  'composables/generation/useAnimaTask.ts': 'export const useAnimaTask = () => ({ hasPending: { value: false }, generate: async () => {}, cancel: async () => {}, review: async () => {}, recover: async () => {}, dispose: () => {} })',
  'composables/usePolling.ts': 'export const usePolling = () => ({ start: () => {}, stop: () => {} })',
  'composables/useTaskCenter.ts': 'export const useTrackedTask = () => ({})',
  'utils/loraCatalog.ts': 'export const endfieldAnimaBinding = () => null, isNoLoraNativeAnimaModel = () => false',
  'storage/drawingSettings.ts': 'export const extractModelMemory = () => null, readDrawingSettings = () => null, readModelDrawingSettings = () => null, saveDrawingSettings = async () => {}',
  'composables/generation/animaRequest.ts': 'export const backendReadiness = () => ({ online: true, checkMsg: "ready" })',
  'config/animaHires.ts': 'export const ANIMA_HIRES_PRESET = { hiresFix: false, hiresScale: 1.5, hiresDenoise: 0.8, hiresSteps: 10, hiresCfg: 5.5, hiresUpscaler: "4x-UltraSharp" }',
  'composables/generation/animaSessionContract.ts': 'export const ANIMA_LORA_BY_CHARACTER = { nene: "L_NENE", natsume: "L_NATSUME" }, closestSupportedSize = (_m, s) => s || "832x1216", supportsDrawingSize = () => true, resolveInpaintRequestBinding = () => null',
  'config/characters.ts': 'export const DEFAULT_LIVE2D_OUTFIT = "default"',
  'utils/motionPreference.ts': 'export const prefersReducedMotion = () => false',
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, base).href
    if (context.parentURL?.startsWith(baseOfGeneration.href) && specifier.startsWith('./') && !specifier.endsWith('.ts')) specifier += '.ts'
    if (context.parentURL?.startsWith(baseOfLive2d.href) && specifier.startsWith('./') && !specifier.endsWith('.ts')) specifier += '.ts'
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const source = mocks[url.slice(base.href.length)]
    if (url.startsWith(base.href) && source) return { format: 'module', source, shortCircuit: true }
    return nextLoad(url, context)
  },
})

const { useAnimaSession } = await import(new URL('useAnimaSession.ts', baseOfGeneration).href)
const { useSDQueue } = await import(new URL('useSDQueue.ts', baseOfGeneration).href)
const { readLive2DCatalog } = await import(new URL('context.ts', baseOfLive2d).href)

if (typeof globalThis.document === 'undefined') {
  Object.defineProperty(globalThis, 'document', {
    value: { hidden: false, addEventListener() {}, removeEventListener() {} },
    configurable: true,
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function makeStatusResponse() {
  return {
    ok: true,
    online: true,
    provider: 'native',
    models: [
      { id: 'anima-miaomiao-v1.6-sdcpp', family: 'anima', label: 'Anima 1.6', available: true, defaults: { steps: 18, cfg: 4.5, sampler: 'euler', scheduler: 'normal' }, sizes: ['832x1216'] },
      { id: 'anima-miaomiao-8step-v1.0-sdcpp', family: 'anima', label: 'Anima 8-Step', available: true, defaults: { steps: 8, cfg: 1.0, sampler: 'euler', scheduler: 'normal' }, sizes: ['832x1216'] },
    ],
    loras: [],
    styleLoras: [],
  }
}

test('useAnimaSession blocks model switching and default reset while busy', { timeout: 2000 }, async (t: TestContext) => {
  const client = { request: async () => makeStatusResponse() }
  const session = useAnimaSession({
    client,
    getFamily: () => 'anima',
    getCharacter: () => 'nene',
    isPopular: () => false,
    preferredSize: () => '832x1216',
    activateResult: () => {},
    onResult: async () => {},
    flash: () => {},
  })
  t.after(() => session.dispose())

  await session.refreshBackend()
  assert.equal(session.state.value.modelId, 'anima-miaomiao-v1.6-sdcpp')
  assert.equal(session.state.value.steps, 18)

  for (const phase of ['submitting', 'running', 'cancelling'] as const) {
    session.patchState({ phase, steps: 22 })
    session.applyModel('anima-miaomiao-8step-v1.0-sdcpp')
    assert.equal(session.state.value.modelId, 'anima-miaomiao-v1.6-sdcpp', `model must not switch during ${phase}`)
    assert.equal(session.resetModelDefaults(), false, `reset must be blocked during ${phase}`)
    assert.equal(session.state.value.steps, 22)
  }

  session.patchState({ phase: 'idle' })
  session.applyModel('anima-miaomiao-8step-v1.0-sdcpp')
  assert.equal(session.state.value.modelId, 'anima-miaomiao-8step-v1.0-sdcpp')
  assert.equal(session.state.value.steps, 8)
})

test('rapid preset edits during an in-flight status poll are not overwritten by stale defaults', { timeout: 2000 }, async (t: TestContext) => {
  const pending = deferred<ReturnType<typeof makeStatusResponse>>()
  const client = { request: () => pending.promise }
  const session = useAnimaSession({
    client,
    getFamily: () => 'anima',
    getCharacter: () => 'nene',
    isPopular: () => false,
    preferredSize: () => '832x1216',
    activateResult: () => {},
    onResult: async () => {},
    flash: () => {},
  })
  t.after(() => session.dispose())

  const refreshPromise = session.refreshBackend()
  // User edits steps & cfg while discovery is still in flight
  session.patchState({ modelId: 'anima-miaomiao-8step-v1.0-sdcpp', steps: 12, cfg: 2.5 })
  pending.resolve(makeStatusResponse())
  await refreshPromise

  assert.equal(session.state.value.modelId, 'anima-miaomiao-8step-v1.0-sdcpp')
  assert.equal(session.state.value.steps, 12)
  assert.equal(session.state.value.cfg, 2.5)
})

test('useSDQueue retains head job on persist failure and rolls back failed remove', { timeout: 2000 }, async () => {
  const flashes: string[] = []
  let failPersist = true
  let failRemove = true
  const job = {
    id: 'job-1', title: 'Test', prompt: '1girl', negative: '', sceneId: null, sceneTitle: '',
    char: 'nene', story: '', size: '832x1216', seed: 1, cfg: 5, steps: 20, sampler: 'euler',
    scheduler: 'normal', checkpoint: 'anima', hiresFix: false, hiresScale: 1.5,
    hiresUpscaler: 'Auto', hiresSteps: 10, denoisingStrength: 0.5, faceDetailer: false,
  }

  const q = useSDQueue({
    run: async () => ({ status: 'success' }),
    onFlash: (msg: string) => flashes.push(msg),
    persist: async () => { if (failPersist) throw new Error('磁盘写入失败') },
    beforeRemove: async () => { if (failRemove) throw new Error('删除远端任务失败') },
  })

  assert.equal(q.restore([job]), 1)
  assert.equal(q.queue.value.length, 1)

  // Resume with failing persist -> must pause and retain job at head
  q.resume()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(q.paused.value, true)
  assert.equal(q.queue.value.length, 1)
  assert.equal(q.queue.value[0]?.id, 'job-1')

  // Remove fails in beforeRemove -> job stays in queue, queue stays paused
  await q.remove('job-1')
  assert.equal(q.queue.value.length, 1)
  assert.equal(q.queue.value[0]?.id, 'job-1')
  assert.ok(flashes.some(msg => msg.includes('删除远端任务失败')))

  // Once both succeed, removal commits cleanly
  failPersist = false
  failRemove = false
  await q.remove('job-1')
  assert.equal(q.queue.value.length, 0)
})

test('readLive2DCatalog parses valid live2dExtension and ignores malformed payloads', () => {
  const withExt = readLive2DCatalog({
    models: { nene: { available: false, modelUrl: '', source: 'builtin', missing: ['nene.model3.json'] } },
    live2dExtension: {
      state: 'missing',
      directory: 'C:\\workspace\\extensions',
      version: '1.3.1',
      downloadUrl: 'https://example.com/HUIYU-Live2D-1.3.1.zip',
    },
  })
  assert.equal(withExt.live2dExtension?.state, 'missing')
  assert.equal(withExt.live2dExtension?.version, '1.3.1')

  const badExt = readLive2DCatalog({
    models: {},
    live2dExtension: { state: 'bogus', directory: 123 },
  })
  assert.equal(badExt.live2dExtension, undefined)
})

test.after(() => hooks.deregister())
