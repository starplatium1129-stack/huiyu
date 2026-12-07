import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiClientError } from '../../src/api/client.ts'
import { readTaskStatus } from '../../src/api/taskStatusRead.ts'

test('an interrupted status read retries the same task', async () => {
  const calls: string[] = []
  const result = await readTaskStatus(async () => {
    calls.push('original-job')
    if (calls.length === 1) throw new ApiClientError('network unavailable', { kind: 'network' })
    return { id: 'original-job', status: 'cancelling' }
  })
  assert.deepEqual(result, { id: 'original-job', status: 'cancelling' })
  assert.deepEqual(calls, ['original-job', 'original-job'])
})

test('a permanent failure is not retried and a repeated network error escapes', async () => {
  let attempts = 0
  const error = new ApiClientError('record does not exist', { kind: 'http', status: 404 })
  await assert.rejects(readTaskStatus(async () => { attempts++; throw error }), error)
  assert.equal(attempts, 1)
  const unavailable = new ApiClientError('unavailable', { kind: 'http', status: 503 })
  await assert.rejects(readTaskStatus(async () => { attempts++; throw unavailable }), unavailable)
  assert.equal(attempts, 3)
})

test('leaving the current view aborts the grace period', async () => {
  const controller = new AbortController()
  let attempts = 0
  const pending = readTaskStatus(async () => {
    attempts++
    throw new ApiClientError('first read failed', { kind: 'network' })
  }, controller.signal)
  await Promise.resolve()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(attempts, 1)
})

test('a retry cannot look up an old task in a different workspace', async () => {
  let attempts = 0, workspace = 'original'
  const pending = readTaskStatus(async () => {
    attempts++
    throw new ApiClientError('first read failed', { kind: 'network' })
  }, undefined, () => {
    if (workspace !== 'original') throw new Error('workspace changed')
  })
  workspace = 'another'
  await assert.rejects(pending, /workspace changed/)
  assert.equal(attempts, 1)
})
