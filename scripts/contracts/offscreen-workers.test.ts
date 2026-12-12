import assert from 'node:assert/strict'
import test from 'node:test'
import { createImageWorkerPool, type ImageWorker } from '../../src/workers/imageWorkerPool.ts'
import type { ImageJob, ImageOperation, ImageReply } from '../../src/workers/imageWorkerProtocol.ts'
import { grayLinePixels } from '../../src/workers/imagePixels.ts'
import { firstScreenDependencyViolations, heavyPackagesInModules } from '../maintenance/first-screen-deps.ts'

const operation: ImageOperation = { kind:'thumbnail', blob:new Blob(['test']), width:256, quality:.82, format:'image/webp' }
function fakeWorker() {
  const jobs: ImageJob[] = []
  let terminated = 0
  const worker: ImageWorker = {
    onmessage:null, onmessageerror:null, onerror:null,
    postMessage(job) { jobs.push(job) },
    terminate() { terminated++ },
  }
  return { worker, jobs, stopped: () => terminated, reply(value: ImageReply) { worker.onmessage?.({ data:value } as MessageEvent<ImageReply>) } }
}

test('offscreen pool falls back when worker cannot start or encoding is unavailable', async () => {
  let starts = 0
  const missing = createImageWorkerPool(() => { starts++; throw new Error('no workers') })
  assert.equal(await missing.run(operation), null)
  assert.equal(await missing.run(operation), null)
  assert.equal(starts, 1)
  const fallback = fakeWorker()
  const pool = createImageWorkerPool(() => fallback.worker)
  try {
    const pending = pool.run(operation)
    fallback.reply({ id:fallback.jobs[0]!.id, result:null })
    assert.equal(await pending, null)
  } finally { pool.stop() }
})

test('abort releases active worker and can never publish its late reply', async () => {
  const first = fakeWorker(), second = fakeWorker(), available = [first, second]
  const pool = createImageWorkerPool(() => available.shift()!.worker, 1)
  try {
    const external = new AbortController()
    const request = pool.run(operation, external.signal)
    const check = assert.rejects(request, /unmounted/)
    const late = first.worker.onmessage!
    const queued = pool.run(operation)
    external.abort(new Error('unmounted'))
    await check
    assert.equal(first.stopped(), 1)
    late({ data:{ id:first.jobs[0]!.id, result:null } } as MessageEvent<ImageReply>)
    assert.equal(first.stopped(), 1)
    assert.equal(second.jobs.length, 1)
    second.reply({ id:second.jobs[0]!.id, result:{ blob:new Blob(['ok']), width:1, height:1 } })
    assert.equal((await queued)?.width, 1)
  } finally { pool.stop() }
  assert.equal(second.stopped(), 1)
})

test('document hidden releases active codecs, and visible restarts only the owned request', async () => {
  const first = fakeWorker(), second = fakeWorker(), available = [first, second]
  const pool = createImageWorkerPool(() => available.shift()!.worker, 1, 0)
  try {
    const request = pool.run(operation)
    pool.setPaused(true)
    assert.equal(first.stopped(), 1)
    assert.equal(second.jobs.length, 0)
    pool.setPaused(false)
    assert.equal(second.jobs.length, 1)
    second.reply({ id:second.jobs[0]!.id, result:null })
    assert.equal(await request, null)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(second.stopped(), 1)
  } finally { pool.stop() }
})

test('worker and main line processing share grayscale and preserve alpha', () => {
  const pixels = new Uint8ClampedArray([2, 32, 56, 120, 50, 100, 150, 255])
  grayLinePixels(pixels, true)
  assert.deepEqual([...pixels], [225, 225, 225, 120, 155, 155, 155, 255])
})

test('homepage guard detects real package provenance behind chunks with generic names', () => {
  const modules = [
    '/app/node_modules/wl-live2d/dist/es/index.js',
    'D:\\app\\node_modules\\@vue-flow\\core\\dist\\index.mjs',
    '/app/node_modules/.pnpm/@ikijs+format@1.1.0/node_modules/@ikijs/format/dist/index.js?commonjs',
    '/app/node_modules/photoswipe-helper/index.js',
  ]
  const packages = heavyPackagesInModules(modules)
  assert.deepEqual(packages, ['@ikijs/format', '@vue-flow/core', 'wl-live2d'])
  const inventory = { 'home.js':[], 'vendor-X.js':packages }
  assert.deepEqual(firstScreenDependencyViolations(['home.js'], inventory), [])
  assert.equal(firstScreenDependencyViolations(['home.js', 'vendor-X.js', 'missing.js'], inventory).length, 4)
})
