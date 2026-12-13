import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import { ModuleKind, transpileModule } from 'typescript'

const base = new URL('../../src/', import.meta.url)
const terminalUrl = new URL('application/artwork/taskResultIdentity.ts', base).href
const encoder = new TextEncoder()

const mocks: Record<string, string> = {
  'platform/desktop/runtime.ts': `
    export const desktopRuntimeFetch = (...args) => globalThis.__taskSseFixture.fetch(...args)
    export const getDesktopRuntime = () => ({
      connection: 'ready',
      bootstrap: { runtime: { workspace: { runtimeEpoch: 'epoch-1', workspaceId: 'ws-1', principalId: 'user-1', expiresAt: Date.now() + 60_000 } } },
    })
    export const onDesktopRuntime = () => () => {}
    export const hasRuntimeTasks = () => true
    export const hasRuntimeTaskSession = () => true
    export const assertRuntimeTaskSession = () => {}
    export const isRuntimeTaskId = () => true
  `,
  'api/client.ts': `
    export class ApiClientError extends Error {
      constructor(message, options = {}) { super(message); this.kind = options.kind; this.code = options.code; this.status = options.status ?? 0 }
    }
    export const apiClient = { request: (...args) => globalThis.__taskSseFixture.apiRequest(...args) }
  `,
  'stores/runtimeTaskState.ts': `
    export const runtimeTasksEnabled = { value: true }
    export const runtimeTaskError = { value: '' }
    export const runtimeTaskPollingActive = { value: false }
    export const pendingTaskRequests = { value: [] }
    export const runtimeMangaRetryKey = () => 'retry'
    export const markTaskRequestSubmitting = () => {}
    export const releaseUnsubmittedTaskRequest = () => {}
    export const mergeTasks = () => {}
    export const rememberTask = task => task
    export const forgetTaskRequest = () => {}
    export const clearRuntimeTasks = () => {}
    export const resetRuntimeTaskWorkspace = () => {}
    export const summarizeTask = task => task
  `,
  'platform/desktop/workspaceMediaSource.ts': 'export const rememberWorkspaceMedia = () => {}, workspaceMediaAuthority = () => "auth", assertWorkspaceMediaAuthority = () => {}',
  'platform/windowVisibility.ts': 'export const observeWindowVisibility = () => () => {}',
  'utils/artworkDownload.ts': 'export const downloadBlob = () => {}',
  'api/directImageApi.ts': 'export const fetchResultImage = () => {}, jobPath = () => ""',
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) specifier = new URL(`${specifier.slice(2)}.ts`, base).href
    if (context.parentURL?.startsWith(base.href) && specifier.startsWith('.') && !specifier.endsWith('.ts') && !specifier.endsWith('.mts')) {
      specifier += '.ts'
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const rel = url.slice(base.href.length)
    const source = mocks[rel]
    if (url.startsWith(base.href) && source) {
      return { format: 'module', source, shortCircuit: true }
    }
    if (url === terminalUrl) {
      return {
        format: 'module',
        source: transpileModule(readFileSync(new URL(url), 'utf8'), { compilerOptions: { module: ModuleKind.ESNext } }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const { waitForRuntimeTask } = await import(new URL('api/runtimeTasks.ts', base).href)

function makeTask(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1',
    requestKey: 'req-1',
    kind: 'anima',
    status: 'running',
    recoveryState: 'normal',
    upstreamSettled: false,
    resultState: 'pending',
    deliveryState: 'inbox',
    runtimeEpoch: 'epoch-1',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    input: { prompt: 'retained recipe' },
    metadata: {},
    resultRefs: [],
    ...overrides,
  }
}

test('waitForRuntimeTask streams progress and settles immediately via SSE without polling', async (t: TestContext) => {
  let polled = 0
  const seenSteps: number[] = []
  ;(globalThis as Record<string, unknown>).__taskSseFixture = {
    apiRequest: async () => {
      polled += 1
      throw new Error('should not poll when SSE succeeds')
    },
    fetch: async (url: string) => {
      assert.equal(url, '/api/tasks/v1/task-1/events?preview=delta&binary=1')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const frame1 = JSON.stringify({
            ok: true,
            runtimeEpoch: 'epoch-1',
            result: makeTask({ liveProgress: { value: 0.5, message: '4/8', elapsedSeconds: 1, previewDataUrl: 'data:image/jpeg;base64,QQ==' } }),
          })
          const progress = JSON.stringify({
            ok: true, runtimeEpoch: 'epoch-1', reusePreview: true,
            result: makeTask({ liveProgress: { value: 0.625, message: '5/8', elapsedSeconds: 2 } }),
          })
          const frame2 = JSON.stringify({
            ok: true,
            runtimeEpoch: 'epoch-1',
            result: makeTask({
              status: 'succeeded',
              upstreamSettled: true,
              resultState: 'available',
              revision: 2,
              resultRefs: [{ index: 0, alias: 'out', sha256: 'a'.repeat(64), bytes: 128, mime: 'image/png' }],
            }),
          })
          controller.enqueue(encoder.encode(`event: task\ndata: ${frame1}\n\n`))
          controller.enqueue(encoder.encode(`event: task\ndata: ${progress}\n\n`))
          controller.enqueue(encoder.encode(`event: task\ndata: ${frame2}\n\n`))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  }
  t.after(() => { delete (globalThis as Record<string, unknown>).__taskSseFixture })

  const controller = new AbortController()
  const finalTask = await waitForRuntimeTask('task-1', controller.signal, (task: { liveProgress?: { value?: number; previewDataUrl?: string | null } }) => {
    if (task.liveProgress?.value !== undefined) {
      assert.equal(task.liveProgress.previewDataUrl, 'data:image/jpeg;base64,QQ==')
      seenSteps.push(task.liveProgress.value)
    }
  }, { timeoutMs: 5000, onDetail: () => {} })

  assert.equal(polled, 0)
  assert.deepEqual(seenSteps, [0.5, 0.625])
  assert.equal(finalTask.status, 'succeeded')
  assert.equal(finalTask.revision, 2)
  assert.deepEqual(finalTask.input, { prompt: 'retained recipe' })
})

test('waitForRuntimeTask seamlessly falls back to polling if SSE stream drops early', async (t: TestContext) => {
  let polled = 0
  ;(globalThis as Record<string, unknown>).__taskSseFixture = {
    apiRequest: async () => {
      polled += 1
      return {
        runtimeEpoch: 'epoch-1',
        result: makeTask({
          status: 'succeeded',
          upstreamSettled: true,
          resultState: 'available',
          revision: 3,
        }),
      }
    },
    fetch: async () => new Response('not available', { status: 404 }),
  }
  t.after(() => { delete (globalThis as Record<string, unknown>).__taskSseFixture })

  const controller = new AbortController()
  const finalTask = await waitForRuntimeTask('task-1', controller.signal, () => {}, {
    timeoutMs: 5000,
    onDetail: () => {},
  })

  assert.equal(polled, 1)
  assert.equal(finalTask.status, 'succeeded')
  assert.equal(finalTask.revision, 3)
})

test.after(() => hooks.deregister())
