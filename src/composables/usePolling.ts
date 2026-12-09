import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'

/**
 * usePolling —— 轮询逻辑的通用底座（2026-08-28 工程审计 P1-9）。
 *
 * 此前轮询在 6 处各自实现（useTrainingPolling/useLegacySdTasks/useAnimaSession/
 * useControlStatus/useShotBatchMachine/useCharacterRoomSession/VideoStudioView），
 * 每套自带 timer/abort/generation 守卫，语义各异。本底座收敛共同语义：
 *   - in-flight 去重：上一次 tick 未完成时不发起下一次；
 *   - generation 守卫：stop() 后仍在飞的 tick 完成回调被丢弃，不会重启计时器；
 *   - 暂停门控：paused 为 true 时暂停计时（页面隐藏），恢复 false 自动续跑；
 *   - scope 自动清理：在组件/作用域内使用时随 dispose 自动 stop。
 *
 * tick 返回 false（或 Promise<false>）表示「轮询应结束」，等效自动 stop。
 * 替换进度：useControlStatus 已接入；useLegacySdTasks（while-await 循环语义
 * 不同，不强行套）；其余生成链路轮询按专项排期逐个迁移。
 */

interface UsePollingOptions {
  intervalMs: number
  /** 每个轮询周期执行的回调；返回 false 表示停止轮询 */
  tick: () => void | false | Promise<void | false>
  /** 暂停门控（页面隐藏、依赖未就绪等）；true 时停表，false 恢复续跑 */
  paused?: () => boolean
  /** start 时是否立即 tick 一次（默认 true） */
  immediate?: boolean
  /** 单次 tick 活性超时（毫秒，默认 0 不启用）；超时后自动释放槽位防止死锁 */
  tickTimeoutMs?: number
  /** tick 异常或超时时的优雅降级回调；不会中止后续轮询周期 */
  onError?: (error: unknown) => void
}

interface UsePollingHandle {
  start: () => void
  stop: () => void
  isActive: () => boolean
  /** 供 paused 门控变化时手动同步（隐藏停表/恢复续跑） */
  sync: () => void
}

export function usePolling(options: UsePollingOptions): UsePollingHandle {
  // 使用当前全局环境的定时器，启动与清理始终配对。
  const g = (typeof window !== 'undefined' ? window : globalThis) as unknown as Pick<typeof window, 'setInterval' | 'clearInterval' | 'setTimeout' | 'clearTimeout'>
  const immediate = options.immediate !== false
  const intervalMs = options.intervalMs
  const tickTimeoutMs = options.tickTimeoutMs && options.tickTimeoutMs > 0 ? options.tickTimeoutMs : 0

  let timer: number | null = null
  let generation = 0
  let inFlightGeneration: number | null = null
  const active: Ref<boolean> = ref(false)

  function isCurrentInFlight(): boolean {
    return inFlightGeneration === generation
  }

  async function runTick(): Promise<void> {
    if (!active.value || isCurrentInFlight() || options.paused?.()) return
    const currentGeneration = generation
    inFlightGeneration = currentGeneration
    let timeoutHandle: number | null = null
    let timedOut = false
    try {
      const work = Promise.resolve().then(() => options.tick())
      const verdict = tickTimeoutMs > 0
        ? await Promise.race([
            work,
            new Promise<void>((_, reject) => {
              timeoutHandle = g.setTimeout(() => {
                timedOut = true
                // 超时后递增代次，确保迟到的旧 tick 无法再写入/中止新周期（Linearizability + Liveness）。
                if (generation === currentGeneration) generation += 1
                if (inFlightGeneration === currentGeneration) inFlightGeneration = null
                reject(new Error(`Polling tick timed out after ${tickTimeoutMs}ms`))
              }, tickTimeoutMs)
            }),
          ])
        : await work
      if (!timedOut && verdict === false && currentGeneration === generation && active.value) {
        stop()
      }
    } catch (error) {
      // 单次 tick 异常或超时优雅降级，不破坏后续轮询活性。
      options.onError?.(error)
    } finally {
      if (timeoutHandle !== null) g.clearTimeout(timeoutHandle)
      if (inFlightGeneration === currentGeneration) inFlightGeneration = null
    }
  }

  function start(): void {
    if (active.value) return
    active.value = true
    generation += 1
    // 暂停门控在 start 前生效时：保持 active 语义（调用方已请求轮询），
    // 但不排程；paused 翻回 false 后由 sync() 续跑。
    if (options.paused && options.paused()) return
    timer = g.setInterval(() => { void runTick() }, intervalMs)
    if (immediate && !isCurrentInFlight()) void runTick()
  }

  function stop(): void {
    generation += 1
    inFlightGeneration = null
    active.value = false
    if (timer !== null) g.clearInterval(timer)
    timer = null
  }

  /** paused 从 true 翻回 false 时恢复计时；反之停表但保持 active 语义 */
  function sync(): void {
    if (!active.value) return
    const shouldPause = Boolean(options.paused && options.paused())
    if (shouldPause && timer !== null) {
      g.clearInterval(timer)
      timer = null
    } else if (!shouldPause && timer === null) {
      timer = g.setInterval(() => { void runTick() }, intervalMs)
      if (!isCurrentInFlight()) void runTick()
    }
  }

  function isActive(): boolean {
    return active.value
  }

  if (getCurrentScope()) onScopeDispose(stop)

  return { start, stop, isActive, sync }
}
