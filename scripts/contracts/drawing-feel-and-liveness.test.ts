import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import {
  createDrawingPreviewQueue,
  DRAWING_HOVER_GRACE_MS,
  drawingStageLabel,
  isStaleDrawingUpdate,
  nextDrawingStage,
  suppressAccidentalStop,
} from '../../src/utils/drawingFeedback.ts'

test('linearizability & vacuously true: monotonic stage/status guards reject regressions and accept fresh state', () => {
  // Fresh state is vacuously non-stale.
  assert.equal(isStaleDrawingUpdate({}, { status: 'queued', currentNode: 'loading', progress: 0 }), false)
  assert.equal(nextDrawingStage(null, 'sampling'), 'sampling')
  assert.equal(nextDrawingStage('sampling', ''), 'sampling')
  assert.equal(nextDrawingStage('sampling', null), 'sampling')

  // Forward transitions pass; backward status/stage/progress are rejected.
  assert.equal(nextDrawingStage('sampling', 'decoding'), 'decoding')
  assert.equal(nextDrawingStage('decoding', 'sampling'), 'decoding')
  assert.equal(isStaleDrawingUpdate({ status: 'running', currentNode: 'decoding', progress: 0.9 }, { status: 'running', currentNode: 'sampling', progress: 0.95 }), true)
  assert.equal(isStaleDrawingUpdate({ status: 'cancelling', currentNode: 'sampling', progress: 0.5 }, { status: 'running', currentNode: 'sampling', progress: 0.6 }), true)
  assert.equal(isStaleDrawingUpdate({ status: 'running', currentNode: 'sampling', progress: 0.6 }, { status: 'running', currentNode: 'sampling', progress: 0.4 }), true)
  assert.equal(isStaleDrawingUpdate({ status: 'running', currentNode: 'sampling', progress: 0.6 }, { status: 'running', currentNode: 'decoding', progress: 0.1 }), false)
})

test('liveness & vacuously true: preview queue recovers from hung decode and ignores blank URLs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const published: string[] = []
  let calls = 0
  const queue = createDrawingPreviewQueue(async url => {
    calls++
    if (url === 'hung') return new Promise<void>(() => {})
  }, url => published.push(url), { timeoutMs: 50 })

  queue.update('')
  queue.update('   ')
  assert.equal(calls, 0)

  queue.update('hung')
  queue.update('fresh')
  await setImmediate()
  t.mock.timers.tick(50)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(published, ['fresh'])
})

test('coyote time & information scent: accidental stop window and stage labels', () => {
  assert.equal(suppressAccidentalStop(2, DRAWING_HOVER_GRACE_MS - 1), true)
  assert.equal(suppressAccidentalStop(2, DRAWING_HOVER_GRACE_MS), false)
  assert.equal(suppressAccidentalStop(1, 10), false)
  assert.equal(drawingStageLabel('decoding', 'running'), '正在解码高清画面…')
  assert.equal(drawingStageLabel('sampling', 'cancelling'), '取消中…')
})

test('liveness & graceful degradation: silent SSE stall triggers idle watchdog and falls back to polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const base = new URL('../../src/', import.meta.url)
  let pollCalls = 0
  const mocks: Record<string, string> = {
    'api/client.ts': 'export class ApiClientError extends Error {} export const apiClient = { request: async () => globalThis.__sseWatchdogPoll() }',
    'application/artwork/taskResultIdentity.ts': 'export class AcceptedTaskTerminalError extends Error {}',
    'platform/runtimeUrl.ts': 'export const resolveRuntimeUrl = p => p, runtimeResourceIdentity = () => "local", runtimeFetch = async () => new Response()',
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

  let closed = false
  const listeners: { ping: (() => void) | null } = { ping: null }
  class FakeEventSource {
    onmessage: ((event: MessageEvent<string>) => void) | null = null
    onerror: (() => void) | null = null
    addEventListener(type: string, fn: () => void) { if (type === 'ping') listeners.ping = fn }
    removeEventListener(type: string, fn: () => void) { if (type === 'ping' && listeners.ping === fn) listeners.ping = null }
    close() { closed = true }
  }
  Reflect.set(globalThis, 'EventSource', FakeEventSource)
  Reflect.set(globalThis, '__sseWatchdogPoll', () => {
    pollCalls++
    return { ok: true, job: { id: 'job-1', status: 'succeeded', resultAvailable: true, resultUrl: '/api/anima/jobs/job-1/result' } }
  })
  t.after(() => {
    hooks.deregister()
    Reflect.deleteProperty(globalThis, 'EventSource')
    Reflect.deleteProperty(globalThis, '__sseWatchdogPoll')
  })

  const { waitForDirectImageJob } = await import(new URL('api/directImageApi.ts', base).href)
  const controller = new AbortController()
  const promise = waitForDirectImageJob('anima', 'job-1', controller.signal, { timeoutMs: 60_000, sseIdleTimeoutMs: 100 })

  // A server ping resets the watchdog, keeping SSE alive.
  t.mock.timers.tick(60)
  assert.equal(closed, false)
  listeners.ping?.()
  t.mock.timers.tick(60)
  assert.equal(closed, false)

  // Once silent past 100ms, SSE closes and degrades immediately to polling.
  t.mock.timers.tick(45)
  const result = await promise
  assert.equal(closed, true)
  assert.equal(pollCalls, 1)
  assert.equal(result.resultUrl, '/api/anima/jobs/job-1/result')
})
