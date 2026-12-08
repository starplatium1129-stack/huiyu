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

const VALID_PHASES = new Set([
  'idle',
  'submitting',
  'running',
  'cancelling',
  'cancelled',
  'succeeded',
  'failed',
])

const base = new URL('../../src/', import.meta.url)
const baseOfDrawing = new URL('composables/generation/', base)
const terminalUrl = new URL('application/artwork/taskResultIdentity.ts', base).href
const mocks: Record<string, string> = {
  'storage/requestDraft.ts':
    'export const assertRequestOwner = () => {}, writeRequestDraft = (_, value) => deps().write(value), clearRequestDraft = () => deps().write(null)',
  'platform/web/profileStorage.ts': 'export const confirmProfileKeys = async () => {}',
  'platform/desktop/runtime.ts': 'export const hasRuntimeTasks = () => true',
  'platform/desktop/hostApi.ts': 'export const isLocalStudioHost = () => false',
  'platform/runtimeUrl.ts': 'export const runtimeResourceIdentity = () => "local"',
  'utils/tempResult.ts':
    'export const readTempResult = () => null, resolveTempResultOwner = () => {}, sameTempResultOwner = () => true',
  'utils/storageKeys.ts': 'export const IMAGE_REQUEST_DRAFT_KEY = "drawing"',
  'storage/imageRequestDraft.ts':
    'export const readImageRequestDraft = () => deps().read(), newImageRequestDraft = submission => ({ key: deps().nextKey(), transport: "runtime", submitted: false, submission })',
  'api/directImageApi.ts':
    'export class DirectRequestRejected extends Error {} export const assertDirectImageRuntime = () => {}, cancelDirectImageRequest = () => {}, waitForDirectImageJob = () => {}, fetchResultImage = () => {}, acceptDirectImageRequest = () => {}',
  'api/runtimeTasks.ts':
    'export const cancelRuntimeTaskKey = (key, signal) => deps().cancel(key, signal), submitRuntimeTask = (_, input, key) => deps().submit(key, input), getRuntimeTaskByKey = key => deps().lookup(key), waitForRuntimeTask = (...args) => deps().observe(...args), fetchRuntimeResult = () => new Blob(["png"]), runtimeResultPath = () => "output", taskMessage = task => task.status',
  'utils/runtimeTaskResult.ts':
    'export const runtimeImageMetadata = task => ({ id: task.taskId, seed: 1 }), runtimeTaskResultContext = () => null',
  'utils/sdError.ts':
    'export const classifySDError = error => ({ kind: "error", title: "Error", message: error.message })',
  'composables/generation/animaSessionContract.ts':
    'export const animaRequestPayload = request => request, metadataFromJob = () => {}',
  'composables/generation/animaRequest.ts':
    'export const nativeAnimaRequestBlocker = () => "", automaticMaskBlocker = () => ""',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, base).href
    if (
      context.parentURL?.startsWith(baseOfDrawing.href) &&
      specifier.startsWith('./') &&
      !specifier.endsWith('.ts')
    ) {
      specifier += '.ts'
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const source = mocks[url.slice(base.href.length)]
    if (url.startsWith(base.href) && source) {
      return {
        format: 'module',
        source: `const deps = () => globalThis.drawingFuzzFixture; ${source}`,
        shortCircuit: true,
      }
    }
    if (url === terminalUrl) {
      return {
        format: 'module',
        source: transpileModule(readFileSync(new URL(url), 'utf8'), {
          compilerOptions: { module: ModuleKind.ESNext },
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { useAnimaTask } = await import(new URL('useAnimaTask.ts', baseOfDrawing).href)
const { AcceptedTaskTerminalError } = await import(terminalUrl)

type Receipt = {
  taskId: string
  status: 'queued' | 'running' | 'cancelling' | 'succeeded'
  recoveryState: 'normal'
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
  settled: boolean
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const box: Deferred<T> = {
    promise: undefined as unknown as Promise<T>,
    resolve: () => {},
    reject: () => {},
    settled: false,
  }
  box.promise = new Promise<T>((ok, fail) => {
    resolve = (v: T) => {
      if (!box.settled) {
        box.settled = true
        ok(v)
      }
    }
    reject = (e: unknown) => {
      if (!box.settled) {
        box.settled = true
        fail(e)
      }
    }
  })
  box.resolve = resolve
  box.reject = reject
  return box
}

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

async function runSequence(t: TestContext, seed: number, steps: number) {
  const rng = mulberry32(seed)
  let stored: object | null = null
  let keySeq = 0
  let taskSeq = 0
  const deliveredIds = new Map<string, number>()
  const pendingSubmits: Array<{ key: string; taskId: string; d: Deferred<Receipt> }> = []
  const pendingCancels: Array<{ key: string; d: Deferred<Receipt | null> }> = []
  const pendingObservers: Array<{
    id: string
    signal: AbortSignal
    update: (r: Receipt) => void
    d: Deferred<Receipt>
  }> = []
  const keyToTask = new Map<string, string>()

  const state = ref<DrawingState>({ phase: 'idle', online: true })
  const inflightCalls: Promise<unknown>[] = []

  const fixture = {
    nextKey: () => `key-${++keySeq}`,
    read: () => stored,
    write: async (draft: object | null) => {
      stored = draft ? (JSON.parse(JSON.stringify(draft)) as object) : null
    },
    submit: (key: string) => {
      const taskId = keyToTask.get(key) ?? `task-${++taskSeq}`
      keyToTask.set(key, taskId)
      const d = deferred<Receipt>()
      pendingSubmits.push({ key, taskId, d })
      return d.promise
    },
    cancel: (key: string) => {
      const d = deferred<Receipt | null>()
      pendingCancels.push({ key, d })
      return d.promise
    },
    lookup: async (key: string) => {
      const taskId = keyToTask.get(key)
      return taskId ? ({ taskId, status: 'running', recoveryState: 'normal' } as Receipt) : null
    },
    observe: (id: string, signal: AbortSignal, update: (r: Receipt) => void) => {
      const d = deferred<Receipt>()
      signal.addEventListener('abort', () => d.reject(signal.reason), { once: true })
      pendingObservers.push({ id, signal, update, d })
      return d.promise
    },
  }

  Object.defineProperty(globalThis, 'drawingFuzzFixture', {
    value: fixture,
    configurable: true,
  })
  const actions = useAnimaTask(
    {
      getFamily: () => 'anima',
      activateResult: () => {},
      onResult: async (payload: { metadata?: { id?: string } }) => {
        const id = payload?.metadata?.id ?? 'unknown'
        deliveredIds.set(id, (deliveredIds.get(id) ?? 0) + 1)
      },
      flash: () => {},
    },
    {},
    state,
    {
      capture: () => ({ family: 'anima', request: { prompt: `p-${seed}` }, context: null }),
      patch: (patch: Partial<DrawingState>) => {
        state.value = { ...state.value, ...patch }
      },
      stash() {},
      discardStashed() {},
    },
  )

  const checkInvariants = (stepLabel: string) => {
    assert.ok(
      VALID_PHASES.has(state.value.phase),
      `seed=${seed} ${stepLabel}: invalid phase ${String(state.value.phase)}`,
    )
    for (const [id, count] of deliveredIds) {
      assert.ok(
        count <= 1,
        `seed=${seed} ${stepLabel}: duplicate result delivery for ${id} (${count}x)`,
      )
    }
  }

  try {
    for (let s = 0; s < steps; s++) {
      const r = rng()
      if (r < 0.25) {
        inflightCalls.push(Promise.resolve(actions.generate()).catch(() => {}))
      } else if (r < 0.45) {
        inflightCalls.push(Promise.resolve(actions.cancel()).catch(() => {}))
      } else if (r < 0.65 && pendingSubmits.length > 0) {
        const idx = Math.floor(rng() * pendingSubmits.length)
        const item = pendingSubmits.splice(idx, 1)[0]
        if (rng() < 0.8) {
          item.d.resolve({ taskId: item.taskId, status: 'running', recoveryState: 'normal' })
        } else {
          item.d.reject(new Error('transient submit error'))
        }
      } else if (r < 0.8 && pendingCancels.length > 0) {
        const idx = Math.floor(rng() * pendingCancels.length)
        const item = pendingCancels.splice(idx, 1)[0]
        const taskId = keyToTask.get(item.key)
        if (taskId && rng() < 0.8) {
          item.d.resolve({ taskId, status: 'cancelling', recoveryState: 'normal' })
        } else {
          item.d.resolve(null)
        }
      } else if (pendingObservers.length > 0) {
        const idx = Math.floor(rng() * pendingObservers.length)
        const obs = pendingObservers[idx]
        const mode = rng()
        if (mode < 0.35) {
          // Out-of-order progress event must never knock 'cancelling' back to 'running'.
          const before = state.value.phase
          obs.update({ taskId: obs.id, status: 'running', recoveryState: 'normal' })
          if (before === 'cancelling') {
            assert.equal(
              state.value.phase,
              'cancelling',
              `seed=${seed} step=${s}: stale running progress overwrote cancelling`,
            )
          }
        } else {
          pendingObservers.splice(idx, 1)
          if (mode < 0.65) {
            obs.d.resolve({ taskId: obs.id, status: 'succeeded', recoveryState: 'normal' })
          } else if (mode < 0.9) {
            obs.d.reject(new AcceptedTaskTerminalError(obs.id, 'cancelled', '已停止'))
          } else {
            obs.d.reject(new Error('stream dropped'))
          }
        }
      }
      await flush()
      checkInvariants(`step=${s}`)
    }

    // Drain any remaining deferred promises so the state machine settles cleanly.
    for (let round = 0; round < 10; round++) {
      while (pendingSubmits.length > 0) {
        const item = pendingSubmits.shift()!
        item.d.resolve({ taskId: item.taskId, status: 'running', recoveryState: 'normal' })
      }
      while (pendingCancels.length > 0) {
        const item = pendingCancels.shift()!
        const taskId = keyToTask.get(item.key)
        item.d.resolve(
          taskId ? { taskId, status: 'cancelling', recoveryState: 'normal' } : null,
        )
      }
      while (pendingObservers.length > 0) {
        const obs = pendingObservers.shift()!
        obs.d.reject(new AcceptedTaskTerminalError(obs.id, 'cancelled', '已停止'))
      }
      await flush()
    }
    await Promise.allSettled(inflightCalls)
    checkInvariants('settled')
    assert.ok(
      ['idle', 'succeeded', 'cancelled', 'failed'].includes(state.value.phase),
      `seed=${seed}: failed to settle cleanly, stuck in phase=${state.value.phase}`,
    )
  } finally {
    actions.dispose()
    Reflect.deleteProperty(globalThis, 'drawingFuzzFixture')
  }
}

test('randomized drawing action sequences preserve state-machine invariants across 150 seeds', { timeout: 10000 }, async t => {
  const SEEDS = 150
  const started = performance.now()
  for (let i = 0; i < SEEDS; i++) {
    await runSequence(t, 0x5eed2026 + i * 7919, 10)
  }
  const elapsedMs = (performance.now() - started).toFixed(1)
  console.error(`[EMPIRICAL] drawing-fuzz: ${SEEDS} randomized sequences x 10 ops passed in ${elapsedMs}ms`)
})
