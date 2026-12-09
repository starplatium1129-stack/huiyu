import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { createRenderer, effectScope, nextTick, ref } from 'vue'
import { setImmediate } from 'node:timers/promises'
import { PreviewQueue } from '../../src/components/inpaint/previewQueue.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

test('rapid strokes keep one in-flight preview and render only the latest pending stroke', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: number[] = [], frames: number[] = []
  const first = deferred<number>()
  let signal: AbortSignal | undefined
  const queue = new PreviewQueue<number>(n => frames.push(n), error => assert.fail(String(error)))
  queue.schedule(async current => {
    calls.push(1)
    signal = current
    return first.promise
  })
  t.mock.timers.tick(180)
  queue.schedule(async () => { calls.push(2); return 2 })
  t.mock.timers.tick(180)
  queue.schedule(async () => { calls.push(3); return 3 })
  t.mock.timers.tick(180)
  assert.equal(signal?.aborted, true)
  assert.deepEqual(calls, [1])
  first.resolve(1)
  await setImmediate()
  assert.deepEqual(calls, [1, 3])
  assert.deepEqual(frames, [3])
})

test('closing or clearing a mask drops delayed submissions, old failures and late frames', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: string[] = []
  const queue = new PreviewQueue<string>(frame => events.push(frame), () => events.push('error'))
  queue.schedule(async () => { events.push('sent'); return 'old' })
  queue.clear()
  t.mock.timers.tick(500)
  const old = deferred<string>()
  queue.schedule(() => old.promise)
  t.mock.timers.tick(180)
  queue.clear()
  old.reject(new Error('cancelled'))
  await setImmediate()
  queue.schedule(async () => 'obsolete')
  t.mock.timers.tick(180)
  queue.clear()
  await setImmediate()
  assert.deepEqual(events, [])
  queue.schedule(async () => 'new')
  t.mock.timers.tick(180)
  await setImmediate()
  assert.deepEqual(events, ['new'])
})


function mockCanvasRuntime(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const base = new URL('../../src/', import.meta.url)
  const mocks: Record<string, string> = {
    'api/client.ts': 'export class ApiClientError extends Error {} export const apiClient = { request: (...args) => globalThis.liveRenderRequest(...args) }',
    'application/artwork/taskResultIdentity.ts': 'export class AcceptedTaskTerminalError extends Error {}',
    'platform/runtimeUrl.ts': 'export const resolveRuntimeUrl = p => p, runtimeResourceIdentity = () => "local", runtimeFetch = async () => new Response("preview", {headers: {"Content-Type":"image/png"}})',
    'platform/imageMediaSession.ts': 'export const imageMediaSession = () => "studio"',
    'platform/desktop/runtime.ts': 'export const hasRuntimeTasks = () => true',
    'platform/desktop/workspaceMediaSource.ts': 'export const workspaceMediaSource = () => undefined, assertWorkspaceMediaAuthority = () => {}',
  }
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name.startsWith('@/')) name = new URL(name.slice(2) + '.ts', base).href
      if (context.parentURL?.startsWith(base.href) && name.startsWith('.') && !name.endsWith('.ts')) name += '.ts'
      return next(name, context)
    },
    load(url, context, next) {
      const key = url.slice(base.href.length)
      if (url.startsWith(base.href) && mocks[key]) return { format: 'module', source: mocks[key], shortCircuit: true }
      if (key === 'api/directImageApi.ts') {
        const source = transpileModule(readFileSync(new URL(url), 'utf8'), {
          compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ESNext },
        }).outputText
        return { format: 'module', source, shortCircuit: true }
      }
      return next(url, context)
    },
  })
  Reflect.set(globalThis, 'document', { hidden: false })
  t.after(() => {
    hooks.deregister()
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'liveRenderRequest')
  })
  return base
}

test('only a settled change of drawing model can replace an idle context across tabs', async t => {
  const base = mockCanvasRuntime(t)
  const { useSdCppPrewarm } = await import(new URL('composables/prompt/useSdCppPrewarm.ts', base).href)
  const requests: { url: string; body: Record<string, unknown>; signal: AbortSignal }[] = []
  const anima = { family: 'anima', modelId: 'anima-base-v1.0-sdcpp', width: 832, height: 1216 }
  const moss = { family: 'moss', modelId: 'moss-miaomiao-base-v1.1-sdcpp', width: 768, height: 1280 }
  const current = ref<typeof anima | null>(anima)
  let idle = true
  Reflect.set(globalThis, 'liveRenderRequest', async (url: string, { body, signal }: typeof requests[number]) => {
    requests.push({ url, body, signal })
    return { state: 'busy' }
  })
  const scope = effectScope()
  scope.run(() => useSdCppPrewarm(() => current.value, () => idle))
  t.after(() => scope.stop())
  async function advance(ms: number) {
    await nextTick()
    t.mock.timers.tick(ms)
    await setImmediate()
  }
  await advance(1499)
  assert.equal(requests.length, 0)
  await advance(1)
  assert.equal(requests[0]!.body.modelSwitch, undefined)
  current.value = { ...anima, width: 896 }
  await advance(1500)
  assert.equal(requests[1]!.body.modelSwitch, undefined)
  current.value = null
  await advance(100)
  current.value = moss
  await advance(200)
  current.value = { ...moss, modelId: 'moss-miaomiao-realskin-v1.0-sdcpp' }
  await advance(450)
  assert.equal(requests.length, 3)
  assert.equal(requests[2]!.url, '/api/moss/prewarm')
  assert.deepEqual(requests[2]!.body, { modelId: current.value.modelId, width: 768, height: 1280, modelSwitch: true })
  current.value = anima
  await advance(450)
  assert.equal(requests[2]!.signal.aborted, true)
  assert.equal(requests[3]!.url, '/api/anima/prewarm')
  assert.equal(requests[3]!.body.modelSwitch, true)
  idle = false
  await advance(1000)
  assert.equal(requests.length, 4)
  scope.stop()
  assert.equal(requests[3]!.signal.aborted, true)
})

test('the live canvas reuses its source, checks a pending receipt once and cancels on close', async t => {
  const base = mockCanvasRuntime(t)
  const { useLiveInpaintPreview } = await import(new URL('components/inpaint/useLiveInpaintPreview.ts', base).href)
  const active = ref(true), painting = ref(false), stroke = ref(0), prompt = ref('')
  const warms: { body: Record<string, unknown>; signal: AbortSignal }[] = []
  const submissions: Record<string, unknown>[] = [], cancelled: string[] = []
  const drained = deferred<void>()
  let uploads = 0, checks = 0
  Reflect.set(globalThis, 'liveRenderRequest', async (path: string, { method, body, signal }: { method?: string; body: Record<string, unknown>; signal: AbortSignal }) => {
    if (path === '/api/anima/prewarm') {
      assert.equal(method, 'POST')
      warms.push({ body, signal })
      return { state: warms.length === 1 ? 'busy' : 'ready' }
    }
    if (path.endsWith('images/raw')) return { ok: true, name: 'upload-' + ++uploads }
    if (path.endsWith('/jobs') && method === 'POST') {
      submissions.push(body)
      return { ok: true, requestKey: body.requestKey, job: null }
    }
    const requestKey = path.split('/').at(-1)!
    if (method === 'DELETE') {
      cancelled.push(requestKey)
      const job = cancelled.length === 1
        ? { id: 'stopping', status: 'cancelling', resultAvailable: false, resultUrl: null, upstreamSettled: false }
        : null
      return { ok: true, requestKey, cancelRequested: true, job }
    }
    if (path.endsWith('/jobs/stopping')) {
      await drained.promise
      return { ok: true, job: { id: 'stopping', status: 'cancelled', resultAvailable: false, resultUrl: null, upstreamSettled: true, unknown: false } }
    }
    if (path.includes('/requests/')) checks++
    return { ok: true, requestKey, job: { id: 'frame', status: 'succeeded', resultAvailable: true, resultUrl: '/image' } }
  })
  const renderer = createRenderer<object, object>({
    patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}),
    createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null,
  })
  let live!: ReturnType<typeof useLiveInpaintPreview>
  const app = renderer.createApp({
    setup() {
      live = useLiveInpaintPreview({
        available: () => active.value, revision: () => 1, stroke: () => stroke.value, painting: () => painting.value,
        draft: () => ({ width: 832, height: 1216, prompt: prompt.value, negative: '', strength: 0.65, grow: 4 }),
        mask: async () => new Blob(['mask']), original: async () => new Blob(['base']), apply() {},
      })
      return () => null
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  t.mock.timers.tick(2000)
  assert.equal(warms.length, 0)
  live.enabled.value = true
  await nextTick()
  t.mock.timers.tick(0)
  await setImmediate()
  assert.deepEqual(warms.map(warm => warm.body), [{
    modelId: 'anima-miaomiao-8step-v1.0-sdcpp', width: 832, height: 1216, livePreview: true,
  }])
  t.mock.timers.tick(500)
  await setImmediate()
  assert.equal(warms.length, 2)
  assert.equal(submissions.length, 0)
  prompt.value = 'blue scarf'
  await nextTick()
  stroke.value++
  t.mock.timers.tick(180)
  await setImmediate()
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0]!.steps, 8)
  assert.equal(submissions[0]!.cfg, 1)
  assert.equal(checks, 0)
  t.mock.timers.tick(80)
  await setImmediate()
  assert.equal(checks, 1)
  assert.ok(live.previewUrl.value.startsWith('blob:'))
  painting.value = true
  assert.equal(live.previewUrl.value, '')
  assert.equal(warms.length, 2)
  assert.equal(warms[1]!.signal.aborted, false)
  stroke.value++
  painting.value = false
  t.mock.timers.tick(180)
  await setImmediate()
  assert.equal(submissions.length, 2)
  assert.equal(uploads, 3)
  assert.equal(submissions[0]!.initImage, submissions[1]!.initImage)
  assert.notEqual(submissions[0]!.maskImage, submissions[1]!.maskImage)
  stroke.value++
  await setImmediate()
  assert.deepEqual(cancelled, [submissions[1]!.requestKey])
  t.mock.timers.tick(180)
  await setImmediate()
  assert.equal(submissions.length, 2)
  drained.resolve()
  await setImmediate()
  assert.equal(submissions.length, 3)
  active.value = false
  await setImmediate()
  assert.deepEqual(cancelled, [submissions[1]!.requestKey, submissions[2]!.requestKey])
  assert.equal(live.enabled.value, false)
  assert.equal(warms[1]!.signal.aborted, true)
  assert.equal(live.busy.value, false)
  assert.equal(live.previewUrl.value, '')
})

test('live canvas forwards character LoRA to prewarm and render and promotes preview blob', async t => {
  const base = mockCanvasRuntime(t)
  const { useLiveInpaintPreview } = await import(new URL('components/inpaint/useLiveInpaintPreview.ts', base).href)
  const stroke = ref(0)
  const warms: Record<string, unknown>[] = []
  const submissions: Record<string, unknown>[] = []
  const promoted: Blob[] = []
  Reflect.set(globalThis, 'liveRenderRequest', async (path: string, { method, body }: { method?: string; body: Record<string, unknown> }) => {
    if (path === '/api/anima/prewarm') { warms.push(body); return { state: 'ready' } }
    if (path.endsWith('images/raw')) return { ok: true, name: 'img.png' }
    if (path.endsWith('/jobs') && method === 'POST') {
      submissions.push(body)
      return { ok: true, requestKey: body.requestKey, job: { id: 'lora-frame', status: 'succeeded', resultAvailable: true, resultUrl: '/image' } }
    }
    return { ok: true, job: { id: 'lora-frame', status: 'succeeded', resultAvailable: true, resultUrl: '/image' } }
  })
  const renderer = createRenderer<object, object>({
    patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}),
    createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null,
  })
  let live!: ReturnType<typeof useLiveInpaintPreview>
  const app = renderer.createApp({
    setup() {
      live = useLiveInpaintPreview({
        available: () => true, revision: () => 1, stroke: () => stroke.value, painting: () => false,
        draft: () => ({
          width: 832, height: 1216, prompt: 'ayachi_nene, red ribbon', negative: '',
          strength: 0.65, grow: 4, loraId: 'L_NENE_V21_ANIMA', loraStrength: 0.85,
        }),
        mask: async () => new Blob(['mask']), original: async () => new Blob(['base']),
        apply() {},
        promote(blob: Blob) { promoted.push(blob) },
      })
      return () => null
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  live.enabled.value = true
  await nextTick()
  t.mock.timers.tick(0)
  await setImmediate()
  assert.deepEqual(warms[0], {
    modelId: 'anima-miaomiao-8step-v1.0-sdcpp', width: 832, height: 1216, livePreview: true,
    loraId: 'L_NENE_V21_ANIMA', loraStrength: 0.85,
  })
  stroke.value++
  await nextTick()
  t.mock.timers.tick(180)
  await setImmediate()
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0]!.loraId, 'L_NENE_V21_ANIMA')
  assert.equal(submissions[0]!.loraStrength, 0.85)
  assert.ok(live.status.value.includes('LoRA'))
  live.promote()
  assert.equal(promoted.length, 1)
  assert.equal(live.enabled.value, false)
})
