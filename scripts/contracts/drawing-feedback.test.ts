import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createDrawingPreviewQueue, drawingPreviewUrl, nextDrawingProgress, suppressAccidentalStop } from '../../src/utils/drawingFeedback.ts'
import { drawingSetupReadiness } from '../../src/utils/localSetupPreparation.ts'
import type { LocalSetupResponse } from '../../types/local-setup.ts'

test('keep confirmed progress across unknown reports and sampling restarts', () => {
  let progress: number | null = null
  const values = [null, 0, 0.24, 0.1, null, Infinity, 0.75, 1, 0.1]
  assert.deepEqual(values.map(value => progress = nextDrawingProgress(progress, value)), [null, null, .24, .24, .24, .24, .75, .99, .99])
  assert.equal(nextDrawingProgress(null, 0.1), .1)
})

test('a repeat click cannot stop a newly started job during the 200 ms grace period', () => {
  assert.equal(suppressAccidentalStop(2, 199), true)
  assert.equal(suppressAccidentalStop(2, 200), false)
  assert.equal(suppressAccidentalStop(1, 10), false)
  assert.equal(suppressAccidentalStop(0, 10), false)
})

test('sampling preview accepts only bounded JPEG data and drops obsolete decodes', async () => {
  assert.equal(drawingPreviewUrl('data:image/jpeg;base64,AAAA'), 'data:image/jpeg;base64,AAAA')
  for (const malformed of ['https://example.test/preview.jpg', 'data:image/svg+xml;base64,AAAA', 'data:image/jpeg;base64,!', 'data:image/jpeg;base64,' + 'A'.repeat(128 * 1024 + 1)]) {
    assert.equal(drawingPreviewUrl(malformed), null)
  }
  let resolveDecode!: () => void
  const blocked = new Promise<void>(resolve => { resolveDecode = resolve })
  const decoded: string[] = [], painted: string[] = []
  const queue = createDrawingPreviewQueue(async url => {
    decoded.push(url)
    if (url === 'old') await blocked
    if (url === 'broken') throw new Error('bad JPEG')
  }, url => painted.push(url))
  queue.update('old')
  queue.update('drop before cancel')
  queue.reset()
  queue.update('drop while decoding')
  queue.update('new')
  resolveDecode()
  await setImmediate()
  assert.deepEqual(decoded, ['old', 'new'])
  assert.deepEqual(painted, ['new'])
  queue.update('broken')
  await setImmediate()
  queue.update('replacement')
  await setImmediate()
  assert.deepEqual(painted, ['new', 'replacement'])
})

test('empty inventories cannot mark a connected drawing setup as ready', () => {
  const snapshot = { workspace: { state: 'present' }, comfy: { installation: 'present', connection: 'online' },
    nodes: { state: 'checked', missing: [], required: [] }, models: [] } as unknown as LocalSetupResponse
  assert.equal(drawingSetupReadiness(snapshot).complete, false)
  assert.equal(drawingSetupReadiness(snapshot).steps.find(step => step.id === 'nodes')?.ready, false)
})

test('setup polling drops a response from another operation before publishing it', async t => {
  const setup = new URL('../../src/api/localSetupOperation.ts', import.meta.url).href
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === setup && name === './localSetupApi') return { url: 'data:text/javascript,export const localSetupApi = { getOperation: async () => ({ runtimeId: "runtime", operation: { id: "other", status: "completed" } }) }', shortCircuit: true }
      return next(name, context)
    },
  })
  t.after(() => hooks.deregister())
  const { waitLocalSetupOperation } = await import(setup)
  const onOperation = t.mock.fn(), onMessage = t.mock.fn()
  await assert.rejects(waitLocalSetupOperation({ ok: true, operation: { id: 'original' } }, { onOperation, onMessage }), /操作状态已改变/)
  assert.equal(onOperation.mock.callCount(), 0)
  assert.equal(onMessage.mock.callCount(), 0)
})
