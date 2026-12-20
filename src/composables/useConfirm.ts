import { ref } from 'vue'

/** One confirmation dialog per app shell, shared by all views. */

type ConfirmText = string | (() => string)
interface ConfirmOptions {
  title: ConfirmText
  message?: ConfirmText
  confirmLabel?: ConfirmText
  cancelLabel?: ConfirmText
  /** 破坏性操作红样式；调用点迁移时默认 true，明确无害的恢复/重置类传 false */
  danger?: boolean
  signal?: AbortSignal
  /** 活性兜底超时（毫秒）；超时自动关闭并 resolve(false)，防止等待方永久挂起 */
  timeoutMs?: number
  /** 刚弹出时的防误触宽容窗口（Coyote Time，毫秒，默认 0）；窗口内忽略确认点击 */
  coyoteGraceMs?: number
}

interface ConfirmDialogState {
  requestId: number
  visible: boolean
  title: ConfirmText
  message: ConfirmText
  confirmLabel?: ConfirmText
  cancelLabel?: ConfirmText
  danger: boolean
}

const state = ref<ConfirmDialogState>({
  requestId: 0,
  visible: false,
  title: '',
  message: '',
  danger: true,
})

let resolver: ((ok: boolean) => void) | null = null
let nextRequestId = 0
let confirmReadyAt = 0

export const DEFAULT_DANGER_CONFIRM_GRACE_MS = 180

/** Opening a new confirmation resolves the previous one as false. */
export function confirmAction(options: ConfirmOptions | string): Promise<boolean> {
  // 无 DOM 环境（node 单测）无法渲染弹窗：fail-closed 直接拒绝，
  // 避免宿主 await 一个永远悬置的 Promise。
  if (typeof document === 'undefined') return Promise.resolve(false)
  const opts = typeof options === 'string' ? { title: options } : options
  if (opts.signal?.aborted) return Promise.resolve(false)
  if (resolver) resolver(false)
  const isDanger = opts.danger ?? true
  const rawGraceMs = opts.coyoteGraceMs ?? (isDanger ? DEFAULT_DANGER_CONFIRM_GRACE_MS : 0)
  const graceMs = rawGraceMs > 0 ? rawGraceMs : 0
  confirmReadyAt = graceMs > 0 ? Date.now() + graceMs : 0
  state.value = {
    requestId: ++nextRequestId,
    visible: true,
    title: opts.title,
    message: opts.message ?? '',
    confirmLabel: opts.confirmLabel,
    cancelLabel: opts.cancelLabel,
    danger: isDanger,
  }
  return new Promise<boolean>((resolve) => {
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    const abort = () => finish(false)
    const finish = (ok: boolean) => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
        timeoutHandle = null
      }
      opts.signal?.removeEventListener('abort', abort)
      if (resolver === finish) {
        state.value.visible = false
        resolver = null
        confirmReadyAt = 0
      }
      resolve(ok)
    }
    resolver = finish
    opts.signal?.addEventListener('abort', abort, { once: true })
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => finish(false), opts.timeoutMs)
    }
  })
}

/** 仅供 ConfirmDialog 宿主组件调用 */
export function resolveConfirm(requestId: number, ok: boolean) {
  if (!state.value.visible || state.value.requestId !== requestId) return
  // 刚弹出处于 Coyote 防误触窗口内时，忽略误双击带来的「确认」，但始终允许「取消」。
  if (ok && confirmReadyAt > 0 && Date.now() < confirmReadyAt) return
  resolver?.(ok)
}

/** 仅供 ConfirmDialog 宿主组件读取 */
export function useConfirmState() {
  return state
}
