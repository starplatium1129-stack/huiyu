import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createDeadlockFreeQueue,
  createLinearizer,
  everyNonEmpty,
  QueueTaskTimeoutError,
  vacuousAwareAll,
} from '../../src/utils/concurrencyContract.ts'
import { usePolling } from '../../src/composables/usePolling.ts'
import { useCoyoteHover } from '../../src/composables/useCoyoteHover.ts'
import { confirmAction, DEFAULT_DANGER_CONFIRM_GRACE_MS, resolveConfirm, useConfirmState } from '../../src/composables/useConfirm.ts'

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

test('empirical liveness: all async usePolling call sites in src/ specify tickTimeoutMs', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, out)
      else if (/\.(vue|ts)$/.test(entry.name)) out.push(full)
    }
    return out
  }
  const srcRoot = join(process.cwd(), 'src')
  const violations: string[] = []
  for (const file of walk(srcRoot)) {
    if (file.endsWith('usePolling.ts')) continue
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/usePolling\(\s*\{([\s\S]{0,420}?)\}\s*\)/g)) {
      const body = match[1]
      const isAsync = /\btick\s*:\s*(?:async\b|[a-zA-Z_$][\w$]*)/.test(body)
      if (isAsync && !/\btickTimeoutMs\s*:/.test(body)) {
        violations.push(file)
      }
    }
  }
  assert.deepEqual(violations, [], `async usePolling calls missing tickTimeoutMs: ${violations.join(', ')}`)
})

test('empirical coyote time: danger confirmAction ignores immediate double-click confirm but allows instant cancel', async () => {
  const prevDoc = Reflect.get(globalThis, 'document')
  Reflect.set(globalThis, 'document', {})
  try {
    assert.ok(DEFAULT_DANGER_CONFIRM_GRACE_MS >= 100)
    const state = useConfirmState()

    // Dangerous confirm applies default coyote grace window; immediate ok is ignored, cancel works immediately.
    const p1 = confirmAction({ title: '确认删除' })
    const id1 = state.value.requestId
    resolveConfirm(id1, true)
    assert.equal(state.value.visible, true, 'immediate confirm within coyote grace window must be ignored')
    resolveConfirm(id1, false)
    assert.equal(await p1, false)

    // Non-danger confirm defaults to 0ms grace and confirms immediately.
    const p2 = confirmAction({ title: '恢复默认', danger: false })
    resolveConfirm(state.value.requestId, true)
    assert.equal(await p2, true)
  } finally {
    if (prevDoc === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Reflect.set(globalThis, 'document', prevDoc)
  }
})

test('empirical Round 2 contracts: catalog maintenance, chat send/stop coyote time, and video stop guard', () => {
  const catalogMaint = readFileSync(join(process.cwd(), 'src/composables/scene/useCatalogMaintenance.ts'), 'utf8')
  assert.match(catalogMaint, /everyNonEmpty\(snapshot\.records,\s*isCatalogRecord\)/, 'catalog snapshot must reject vacuously-empty records')
  assert.match(catalogMaint, /seq\s*!==\s*detailSeq/, 'compareCurrent/restore must guard against stale detailSeq writes')

  const sceneManager = readFileSync(join(process.cwd(), 'src/views/SceneManagerView.vue'), 'utf8')
  assert.match(sceneManager, /createLinearizer\(\)/, 'SceneManagerView tools must linearize async check/backup actions')
  assert.match(sceneManager, /createDeadlockFreeQueue\(\)/, 'SceneManagerView tools must bound check/backup liveness with a timeout queue')

  const sendButton = readFileSync(join(process.cwd(), 'src/components/ui/StudioSendButton.vue'), 'utf8')
  assert.match(sendButton, /suppressAccidentalStop\(/, 'StudioSendButton must apply coyote time before emitting stop on shared send/stop button')

  const videoView = readFileSync(join(process.cwd(), 'src/views/VideoStudioView.vue'), 'utf8')
  assert.match(videoView, /suppressAccidentalStop\(/, 'VideoStudioView must apply coyote time to accidental double-click stop')
})

test('empirical Round 3 high-ROI contracts: task center liveness/degradation and batch/companion coyote time', () => {
  const runtimeTaskList = readFileSync(join(process.cwd(), 'src/components/tasks/RuntimeTaskList.vue'), 'utf8')
  assert.match(runtimeTaskList, /Promise\.allSettled\(/, 'RuntimeTaskList.refresh must degrade gracefully on partial key-lookup failures')
  assert.match(runtimeTaskList, /createLinearizer\(\)/, 'RuntimeTaskList.refresh must linearize against workspace switches')
  assert.match(runtimeTaskList, /createDeadlockFreeQueue\(\)/, 'RuntimeTaskList refresh/act must bound liveness with timeout queues')

  const shotListEditor = readFileSync(join(process.cwd(), 'src/components/video/ShotListEditor.vue'), 'utf8')
  assert.match(shotListEditor, /suppressAccidentalStop\(/, 'ShotListEditor must guard shared submit/cancel batch slot with coyote time')

  const companionView = readFileSync(join(process.cwd(), 'src/views/CompanionView.vue'), 'utf8')
  assert.match(companionView, /suppressAccidentalStop\(/, 'CompanionView must guard shared send/stop button with coyote time')

  const companionChatView = readFileSync(join(process.cwd(), 'src/views/CompanionChatView.vue'), 'utf8')
  assert.match(companionChatView, /suppressAccidentalStop\(/, 'CompanionChatView must guard shared send/stop button with coyote time')
})


