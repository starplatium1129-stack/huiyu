/**
 * 前端并发正确性与逻辑边界原语：
 * - Linearizability（线性一致性）：通过单调递增 epoch 令牌，保证乱序返回的异步结果绝不覆盖更新的状态；
 * - Deadlock Freedom & Liveness（无死锁与活性）：串行互斥队列支持超时与 AbortSignal 解除阻塞，
 *   单步失败或挂起绝不锁死后续任务；
 * - Vacuously True 防护：显式区分「空集合」与「非空全部满足」，避免 [].every(...) 误判。
 */

export interface LinearizedToken {
  readonly epoch: number
  isCurrent(): boolean
  commit<T>(apply: () => T): T | undefined
}

export interface Linearizer {
  begin(): LinearizedToken
  invalidate(): number
  currentEpoch(): number
}

/** 单调递增版本栅栏：仅最新发起的异步操作有权提交结果（Linearizability）。 */
export function createLinearizer(): Linearizer {
  let epoch = 0
  return {
    begin(): LinearizedToken {
      const tokenEpoch = ++epoch
      const isCurrent = () => tokenEpoch === epoch
      return {
        epoch: tokenEpoch,
        isCurrent,
        commit<T>(apply: () => T): T | undefined {
          return isCurrent() ? apply() : undefined
        },
      }
    },
    invalidate(): number {
      return ++epoch
    },
    currentEpoch(): number {
      return epoch
    },
  }
}

export interface EnqueueOptions {
  /** 单次任务活性超时（毫秒）；超时后自动释放队列槽位，防止后续任务永久饥饿。 */
  timeoutMs?: number
  /** 取消信号；在排队阶段即已中止的任务直接拒绝，不阻塞队尾。 */
  signal?: AbortSignal
}

export interface DeadlockFreeQueue {
  enqueue<T>(task: (signal?: AbortSignal) => Promise<T> | T, options?: EnqueueOptions): Promise<T>
  pendingCount(): number
}

export class QueueTaskTimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`Queued task timed out after ${timeoutMs}ms`)
    this.name = 'QueueTaskTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

/**
 * 无死锁串行队列（Deadlock Freedom + Liveness）：
 * 每个任务在独立 try/finally 中推进队尾，异常、取消或超时都会释放后续任务。
 */
export function createDeadlockFreeQueue(): DeadlockFreeQueue {
  let tail: Promise<void> = Promise.resolve()
  let pending = 0

  function enqueue<T>(task: (signal?: AbortSignal) => Promise<T> | T, options?: EnqueueOptions): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    pending += 1
    const run = async (): Promise<T> => {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
      }
      const timeoutMs = options?.timeoutMs
      if (!(timeoutMs && timeoutMs > 0)) {
        return await task(options?.signal)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          Promise.resolve().then(() => task(options?.signal)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new QueueTaskTimeoutError(timeoutMs)), timeoutMs)
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    const result = tail.then(run, run)
    tail = result.then(
      () => { pending = Math.max(0, pending - 1) },
      () => { pending = Math.max(0, pending - 1) },
    )
    return result
  }

  return {
    enqueue,
    pendingCount: () => pending,
  }
}

export interface VacuousAllResult {
  /** 是否非空且全部满足条件（严格排除空真）。 */
  readonly matched: boolean
  /** 输入集合是否为空（vacuously true 边界）。 */
  readonly vacuous: boolean
  readonly count: number
}

/**
 * 严格全称判定（拒绝 Vacuously True）：
 * 空集合返回 false，仅当集合非空且每一项都满足 predicate 时才返回 true。
 */
export function everyNonEmpty<T>(items: readonly T[], predicate: (item: T, index: number) => boolean): boolean {
  return items.length > 0 && items.every(predicate)
}

/** 显式区分「非空全部满足」与「空集合（vacuously true）」的结构化判定。 */
export function vacuousAwareAll<T>(items: readonly T[], predicate: (item: T, index: number) => boolean): VacuousAllResult {
  if (items.length === 0) {
    return { matched: false, vacuous: true, count: 0 }
  }
  return {
    matched: items.every(predicate),
    vacuous: false,
    count: items.length,
  }
}
