import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createDeadlockFreeQueue,
  createLinearizer,
  everyNonEmpty,
  QueueTaskTimeoutError,
  vacuousAwareAll,
} from '../../src/utils/concurrencyContract.ts'
import { usePolling } from '../../src/composables/usePolling.ts'
import { useCoyoteHover } from '../../src/composables/useCoyoteHover.ts'

test('createLinearizer enforces linearizability against out-of-order commits', () => {
  const linearizer = createLinearizer()
  let state = 'initial'
  const t1 = linearizer.begin()
  const t2 = linearizer.begin()

  assert.equal(t1.isCurrent(), false)
  assert.equal(t2.isCurrent(), true)

  t2.commit(() => { state = 'newer' })
  // 迟到的旧请求绝不能覆盖更新状态
  t1.commit(() => { state = 'stale' })
  assert.equal(state, 'newer')

  linearizer.invalidate()
  assert.equal(t2.isCurrent(), false)
})

test('createDeadlockFreeQueue guarantees deadlock freedom and liveness across errors and timeouts', async () => {
  const queue = createDeadlockFreeQueue()
  const order: string[] = []

  // 任务 1 永久挂起，由 timeoutMs 强制释放
  const p1 = queue.enqueue(() => new Promise<string>(() => {}), { timeoutMs: 25 })
  // 任务 2 抛异常，不应阻塞任务 3
  const p2 = queue.enqueue(() => {
    order.push('t2')
    throw new Error('boom')
  })
  // 任务 3 必须顺利推进完成
  const p3 = queue.enqueue(() => {
    order.push('t3')
    return 'ok'
  })

  await assert.rejects(p1, QueueTaskTimeoutError)
  await assert.rejects(p2, /boom/)
  assert.equal(await p3, 'ok')
  assert.deepEqual(order, ['t2', 't3'])
  assert.equal(queue.pendingCount(), 0)
})

test('everyNonEmpty and vacuousAwareAll reject vacuously true empty collections', () => {
  assert.equal(everyNonEmpty([], () => true), false)
  assert.equal(everyNonEmpty([2, 4, 6], n => n % 2 === 0), true)
  assert.equal(everyNonEmpty([2, 3, 6], n => n % 2 === 0), false)

  assert.deepEqual(vacuousAwareAll([], () => true), { matched: false, vacuous: true, count: 0 })
  assert.deepEqual(vacuousAwareAll([1, 2], n => n > 0), { matched: true, vacuous: false, count: 2 })
})

test('usePolling recovers liveness after hung tick timeout and generation restart', async () => {
  let calls = 0
  let errors = 0
  const poll = usePolling({
    intervalMs: 20,
    tickTimeoutMs: 30,
    onError: () => { errors += 1 },
    tick: () => {
      calls += 1
      if (calls === 1) return new Promise<void>(() => {})
      if (calls >= 3) return false
    },
  })

  poll.start()
  await new Promise(resolve => setTimeout(resolve, 140))
  poll.stop()

  assert.ok(errors >= 1, 'timed-out tick should route to onError')
  assert.ok(calls >= 2, 'subsequent ticks must still run after a hung tick times out')
})

test('useCoyoteHover cancels leave within grace window and fires after window expires', async () => {
  let leftCount = 0
  const hover = useCoyoteHover({
    leaveDelayMs: 40,
    onLeave: () => { leftCount += 1 },
  })

  hover.leave()
  assert.equal(hover.isPendingLeave(), true)
  await new Promise(resolve => setTimeout(resolve, 15))
  // 宽容期内回归，取消关闭
  hover.enter()
  assert.equal(hover.isPendingLeave(), false)
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(leftCount, 0)

  // 再次离开并等待超过宽容期
  hover.leave()
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(leftCount, 1)
})
