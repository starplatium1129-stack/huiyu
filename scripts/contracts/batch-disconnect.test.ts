import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'

const base = new URL('../../src/', import.meta.url)
const batchUrl = new URL('composables/generation/useBatchDraw.ts', base)

const mocks: Record<string, string> = {
  'utils/storageKeys.ts': 'export const BATCH_DRAW_PLAN_KEY = "batch-plan"',
  'platform/web/profileStorage.ts': 'export const profileDraftStorage = { getItem: () => null }, writeProfileDraft = () => ({ confirm: async () => {} })',
  'application/artwork/taskResultIdentity.ts': 'export class TaskSubmissionRejected extends Error { requestKey = ""; code = "" }',
  'application/artwork/artworkSaveInput.ts': 'export class ArtworkSaveSupersededError extends Error {} export const isArtworkCommitIdentity = () => true',
  'utils/tempResult.ts': 'export const sameTempResultOwner = () => true, tempResultOwner = () => ({ kind: "workspace", workspaceId: "ws-1", principalId: "p-1" })',
  'api/runtimeTasks.ts': 'export const imageBatchRequest = (...args) => globalThis.batchDisconnectFixture.request(...args)',
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, base).href
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const source = mocks[url.slice(base.href.length)]
    if (url.startsWith(base.href) && source) return { format: 'module', source, shortCircuit: true }
    return nextLoad(url, context)
  },
})

const { useBatchDraw } = await import(batchUrl.href)

function setupBatch(t: TestContext, request: (...args: unknown[]) => Promise<unknown>) {
  const scheduled: Array<() => void> = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  let nextId = 1
  const pendingTimers = new Map<number, () => void>()
  ;(globalThis as Record<string, unknown>).setTimeout = ((fn: () => void) => {
    const id = nextId++
    pendingTimers.set(id, fn)
    scheduled.push(() => {
      if (pendingTimers.delete(id)) fn()
    })
    return id
  }) as unknown as typeof setTimeout
  ;(globalThis as Record<string, unknown>).clearTimeout = ((id: number) => {
    pendingTimers.delete(id)
  }) as unknown as typeof clearTimeout

  Object.defineProperty(globalThis, 'batchDisconnectFixture', { value: { request }, configurable: true })
  const batch = useBatchDraw({
    run: async () => ({ ok: true }),
    runtimePlan: (plan: unknown) => ({ plan }),
    storage: { read: () => null, write: async () => {}, clear: async () => {} },
  })
  t.after(() => {
    batch.dispose()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Reflect.deleteProperty(globalThis, 'batchDisconnectFixture')
  })
  return {
    batch,
    async flushNextTimer() {
      const fn = scheduled.shift()
      assert.ok(fn, 'expected a scheduled poll timer')
      fn()
      await new Promise(resolve => setImmediate(resolve))
    },
  }
}

test('sustained disconnect enters unverified state, retains batch identity, and reconciles on reconnect', { timeout: 2000 }, async t => {
  const seenIds: string[] = []
  const actions: Array<string | undefined> = []
  let online = true
  let planRevision = 1
  let backendState: 'running' | 'completed' = 'running'

  const { batch, flushNextTimer } = setupBatch(t, async (id: unknown, action: unknown) => {
    seenIds.push(String(id))
    actions.push(action as string | undefined)
    if (!online) throw new Error('网络连接已断开')
    return {
      id: String(id),
      revision: planRevision,
      state: backendState,
      jobs: [
        {
          id: 'job-1',
          requestKey: 'req-1',
          sceneId: 'scene-1',
          sceneTitle: '雨夜车站',
          seed: 42,
          variant: 0,
          status: backendState === 'completed' ? 'succeeded' : 'running',
        },
      ],
    }
  })

  await batch.start([{ id: 'scene-1', title: '雨夜车站', kind: 'scene' }], 1, 42, '个场景', {
    engine: 'anima',
    runtimeOwned: true,
  })
  await new Promise(resolve => setImmediate(resolve))
  const originalId = seenIds[0]
  assert.ok(originalId)
  assert.equal(batch.running.value, true)
  assert.equal(batch.remoteUnverified.value, false)

  // Drop connectivity: 3 consecutive poll failures transition batch to 待核对
  online = false
  await flushNextTimer()
  assert.equal(batch.remoteUnverified.value, false)
  await flushNextTimer()
  assert.equal(batch.remoteUnverified.value, false)
  await flushNextTimer()
  assert.equal(batch.remoteUnverified.value, true)
  assert.equal(batch.running.value, false)
  assert.equal(batch.progress.value.unresolved, 1)
  assert.equal(batch.jobs.value[0]?.status, 'unknown')

  // Reset must be blocked while unverified so original batch identity is never discarded
  await batch.reset()
  assert.equal(batch.background(), true)
  assert.equal(batch.remoteUnverified.value, true)

  // Reconnect while backend is still running: clicking resume re-verifies original ID without issuing duplicate create/resume
  online = true
  const beforeCount = actions.length
  await batch.resume()
  assert.equal(seenIds.at(-1), originalId)
  assert.equal(actions.slice(beforeCount).includes('create'), false)
  assert.equal(actions.slice(beforeCount).includes('resume'), false)
  assert.equal(batch.remoteUnverified.value, false)
  assert.equal(batch.running.value, true)
  assert.equal(batch.jobs.value[0]?.status, 'running')

  // Complete on backend and verify final state
  backendState = 'completed'
  planRevision = 2
  await flushNextTimer()
  assert.equal(batch.running.value, false)
  assert.equal(batch.progress.value.succeeded, 1)
  assert.equal(batch.progress.value.unresolved, 0)
})

test.after(() => hooks.deregister())
