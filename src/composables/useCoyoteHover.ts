import { getCurrentScope, onScopeDispose } from 'vue'

export interface CoyoteHoverOptions {
  /** 指针离开后维持活跃态的宽容时间（毫秒，默认 120ms）。 */
  leaveDelayMs?: number
  onEnter?: () => void
  onLeave: () => void
}

export interface CoyoteHoverHandle {
  enter: () => void
  leave: () => void
  /** 立即结算关闭（如点击、Esc 或组件失活时），不等待宽容窗口。 */
  cancel: () => void
  isPendingLeave: () => boolean
}

/**
 * Coyote Time 悬浮宽容窗口：
 * 指针短暂滑出触发区或斜向移往浮层时，在 leaveDelayMs 内允许无闪烁回归；
 * 作用域卸载时自动清理定时器，避免悬空回调。
 */
export function useCoyoteHover(options: CoyoteHoverOptions): CoyoteHoverHandle {
  const delayMs = Math.max(0, options.leaveDelayMs ?? 120)
  let leaveTimer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer)
      leaveTimer = null
    }
  }

  function enter() {
    clearTimer()
    options.onEnter?.()
  }

  function leave() {
    clearTimer()
    if (delayMs === 0) {
      options.onLeave()
      return
    }
    leaveTimer = setTimeout(() => {
      leaveTimer = null
      options.onLeave()
    }, delayMs)
  }

  function cancel() {
    clearTimer()
  }

  if (getCurrentScope()) onScopeDispose(clearTimer)

  return {
    enter,
    leave,
    cancel,
    isPendingLeave: () => leaveTimer !== null,
  }
}
