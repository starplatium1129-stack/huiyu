import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import { ModuleKind, transpileModule } from 'typescript'
import { ref } from 'vue'

interface DrawingState {
  phase: 'idle' | 'submitting' | 'running' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed'
  online: boolean
  backendStatus?: string
  errorMsg?: string
  statusText?: string
  result?: { metadata: { id: string } }
}

const base = new URL('../../src/', import.meta.url)
const baseOfDrawing = new URL('composables/generation/', base)
const terminalUrl = new URL('application/artwork/taskResultIdentity.ts', base).href
const mocks: Record<string, string> = {
  'storage/requestDraft.ts': 'export const assertRequestOwner = () => {}, writeRequestDraft = (_, value) => deps().write(value), clearRequestDraft = () => deps().write(null)',
  'platform/web/profileStorage.ts': 'export const confirmProfileKeys = async () => {}',
  'platform/desktop/runtime.ts': 'export const hasRuntimeTasks = () => true',
  'platform/desktop/hostApi.ts': 'export const isLocalStudioHost = () => false',
  'platform/runtimeUrl.ts': 'export const runtimeResourceIdentity = () => "local"',
  'utils/tempResult.ts': 'export const readTempResult = () => null, resolveTempResultOwner = () => {}, sameTempResultOwner = () => true',
  'utils/storageKeys.ts': 'export const IMAGE_REQUEST_DRAFT_KEY = "drawing"',
  'storage/imageRequestDraft.ts': 'export const readImageRequestDraft = () => deps().read(), newImageRequestDraft = submission => ({ key: "frozen-key", transport: "runtime", submitted: false, submission })',
  'api/directImageApi.ts': 'export class DirectRequestRejected extends Error {} export const assertDirectImageRuntime = () => {}, cancelDirectImageRequest = () => {}, waitForDirectImageJob = () => {}, fetchResultImage = () => {}, acceptDirectImageRequest = () => {}',
  'api/runtimeTasks.ts': 'export const cancelRuntimeTaskKey = (key, signal) => deps().cancel(key, signal), submitRuntimeTask = (_, input, key) => deps().submit(key, input), getRuntimeTaskByKey = key => deps().lookup(key), waitForRuntimeTask = (...args) => deps().observe(...args), fetchRuntimeResult = () => new Blob(["png"]), runtimeResultPath = () => "output", taskMessage = task => task.status',
  'utils/runtimeTaskResult.ts': 'export const runtimeImageMetadata = task => ({ id: task.taskId, seed: 1 }), runtimeTaskResultContext = () => null',
  'utils/sdError.ts': 'export const classifySDError = error => ({ kind: "error", title: "Error", message: error.message })',
  'composables/generation/animaSessionContract.ts': 'export const animaRequestPayload = request => request, metadataFromJob = () => {}',
  'composables/generation/animaRequest.ts': 'export const nativeAnimaRequestBlocker = () => "", automaticMaskBlocker = () => ""',
}
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, base).href
    if (context.parentURL?.startsWith(baseOfDrawing.href) && specifier.startsWith('./') && !specifier.endsWith('.ts')) specifier += '.ts'
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const source = mocks[url.slice(base.href.length)]
    if (url.startsWith(base.href) && source) return { format: 'module', source: `const deps = () => globalThis.drawingStopFixture; ${source}`, shortCircuit: true }
    if (url === terminalUrl) return { format: 'module', source: transpileModule(readFileSync(new URL(url), 'utf8'), { compilerOptions: { module: ModuleKind.ESNext } }).outputText, shortCircuit: true }
    return nextLoad(url, context)
  },
})
const { useAnimaTask } = await import(new URL('useAnimaTask.ts', baseOfDrawing).href)
const { AcceptedTaskTerminalError } = await import(terminalUrl)

type Receipt = { taskId: string; status: 'running' | 'cancelling' | 'succeeded'; recoveryState: 'normal' }
const receipt: Receipt = { taskId: 'accepted-job', status: 'cancelling', recoveryState: 'normal' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

function startDrawing(t: TestContext, acceptancePending = false) {
  let stored: object | null = null
  const firstObserver = deferred<void>(), checkingStop = deferred<void>()
  const stopOutcome = deferred<Receipt>()
  const submitEntered = deferred<void>(), acceptance = deferred<Receipt>()
  const state = ref<DrawingState>({ phase: 'idle', online: true })
  let observationCount = 0
  let oldProgress: ((receipt: Receipt) => void) | undefined
  const observedResult = t.mock.fn(async () => {})
  const fixture = {
    read: () => stored,
    write: async (draft: object | null) => { stored = JSON.parse(JSON.stringify(draft)) as object | null },
    cancel: t.mock.fn(async (key: string) => {
      assert.equal(key, 'frozen-key')
      oldProgress?.({ ...receipt, status: 'running' })
      assert.equal(state.value.phase, 'cancelling')
      return acceptancePending ? null : receipt
    }),
    submit: t.mock.fn(async () => { submitEntered.resolve(); return acceptancePending ? acceptance.promise : receipt }),
    lookup: t.mock.fn(async () => receipt),
    observe: async (id: string, signal: AbortSignal, update: (receipt: Receipt) => void) => {
      assert.equal(id, receipt.taskId)
      if (++observationCount === 1) {
        oldProgress = update
        update({ ...receipt, status: 'running' })
        firstObserver.resolve()
        return new Promise<Receipt>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      checkingStop.resolve()
      return Promise.race([stopOutcome.promise,
        new Promise<Receipt>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
    },
  }
  Object.defineProperty(globalThis, 'drawingStopFixture', { value: fixture, configurable: true })
  const actions = useAnimaTask({ getFamily: () => 'anima', activateResult: () => {}, onResult: observedResult, flash: t.mock.fn() }, {}, state, {
    capture: () => ({ family: 'anima', request: { prompt: 'frozen' }, context: null }),
    patch: (patch: Partial<DrawingState>) => { state.value = { ...state.value, ...patch } },
    stash() {}, discardStashed() {},
  })
  t.after(() => { actions.dispose(); Reflect.deleteProperty(globalThis, 'drawingStopFixture') })
  const initial = actions.generate()
  return { actions, state, fixture, firstObserver, checkingStop, stopOutcome, initial, observedResult, submitEntered, acceptance,
    observations: () => observationCount, oldProgress: (value: Receipt) => oldProgress?.(value) }
}

async function waitForPhase(state: ReturnType<typeof startDrawing>['state'], phase: DrawingState['phase']) {
  for (let attempt = 0; attempt < 50 && state.value.phase !== phase; attempt++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.value.phase, phase, state.value.errorMsg || state.value.statusText || '')
}

test('a stop receipt continues observing the original job until the terminal cancellation', { timeout: 2000 }, async t => {
  const { actions, state, fixture, firstObserver, checkingStop, stopOutcome, initial } = startDrawing(t)
  await firstObserver.promise
  await Promise.all([actions.cancel(), actions.cancel()])
  await checkingStop.promise
  assert.equal(state.value.phase, 'cancelling')
  assert.equal(actions.hasPending.value, true)
  stopOutcome.reject(new AcceptedTaskTerminalError(receipt.taskId, 'cancelled', '已停止'))
  await waitForPhase(state, 'cancelled')
  await initial
  assert.equal(fixture.cancel.mock.callCount(), 1)
  assert.equal(fixture.submit.mock.callCount(), 1)
  assert.equal(fixture.lookup.mock.callCount(), 0)
  assert.equal(actions.hasPending.value, false)
})

test('a result that finishes before cancellation is kept and delivered once', { timeout: 2000 }, async t => {
  const { actions, state, fixture, firstObserver, checkingStop, stopOutcome, observedResult } = startDrawing(t)
  await firstObserver.promise
  await actions.cancel()
  await checkingStop.promise
  stopOutcome.resolve({ ...receipt, status: 'succeeded' })
  await waitForPhase(state, 'succeeded')
  assert.equal(state.value.result?.metadata.id, receipt.taskId)
  assert.equal(observedResult.mock.callCount(), 1)
  assert.equal(fixture.submit.mock.callCount(), 1)
})

test('a stalled stop confirmation exposes recovery and retains the request', { timeout: 2000 }, async t => {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const { actions, state, fixture, firstObserver, checkingStop } = startDrawing(t)
  await firstObserver.promise
  await actions.cancel()
  await checkingStop.promise
  deadline.abort(new DOMException('expired', 'TimeoutError'))
  await waitForPhase(state, 'failed')
  assert.equal(state.value.backendStatus, 'unknown')
  assert.equal(actions.hasPending.value, true)
  assert.equal(fixture.submit.mock.callCount(), 1)
})

test('a cancellation fence wins against a late submission response', { timeout: 2000 }, async t => {
  const { actions, state, fixture, submitEntered, acceptance, initial, observations } = startDrawing(t, true)
  await submitEntered.promise
  assert.equal(state.value.phase, 'submitting')
  await actions.cancel()
  acceptance.resolve(receipt)
  await initial
  assert.equal(state.value.phase, 'cancelled')
  assert.equal(actions.hasPending.value, false)
  assert.equal(fixture.submit.mock.callCount(), 1)
  assert.equal(observations(), 0)
})

test('a lost stop receipt releases the observer and keeps recovery by original request key', { timeout: 2000 }, async t => {
  const { actions, state, fixture, firstObserver, initial, checkingStop, stopOutcome, oldProgress } = startDrawing(t)
  await firstObserver.promise
  fixture.cancel.mock.mockImplementation(async () => { throw new Error('连接中断') })
  await actions.cancel()
  await initial
  assert.equal(state.value.phase, 'failed')
  assert.equal(state.value.backendStatus, 'unknown')
  assert.equal(actions.hasPending.value, true)
  oldProgress({ ...receipt, status: 'running' })
  assert.equal(state.value.phase, 'failed')
  const recovery = actions.recover()
  await checkingStop.promise
  stopOutcome.reject(new AcceptedTaskTerminalError(receipt.taskId, 'cancelled', '已停止'))
  await recovery
  assert.equal(state.value.phase, 'cancelled')
  assert.equal(fixture.lookup.mock.callCount(), 1)
  assert.equal(fixture.submit.mock.callCount(), 1)
})

test('stopping before admission allows a new draw while the previous preparation unwinds', { timeout: 2000 }, async t => {
  const { actions, state, fixture, initial, firstObserver } = startDrawing(t)
  assert.equal(state.value.phase, 'submitting')
  await actions.cancel()
  assert.equal(state.value.phase, 'cancelled')
  const restarted = actions.generate()
  await firstObserver.promise
  assert.equal(state.value.phase, 'running')
  assert.equal(fixture.submit.mock.callCount(), 1)
  assert.equal(fixture.cancel.mock.callCount(), 0)
  actions.dispose()
  await Promise.all([initial, restarted])
})

test.after(() => hooks.deregister())
