export interface ProfileWriteReceipt {
  readonly key: string
  /** Failed means unconfirmed; retry keeps the admitted operation identity. */
  readonly state: 'queued' | 'confirmed' | 'failed'
  readonly error: unknown
  readonly retired: boolean
  /** Observe a later recovery or a definitive rejection without resuming the outbox. */
  onSettled(listener: () => void): () => void
  /** Wait only for this write. A later unrelated failure cannot revoke its acknowledgement. */
  confirm(): Promise<void>
}

export function createProfileWriteReceipt(key: string, resume: () => void) {
  let state: ProfileWriteReceipt['state'] = 'queued', error: unknown = null, retired = false
  let observers: Set<() => void> | undefined
  function notifySettled() {
    const listeners = observers
    observers = undefined
    if (listeners) for (const listener of listeners) {
      queueMicrotask(() => { if (listeners.delete(listener)) listener() })
    }
  }
  const waiters = new Set<{ resolve: () => void; reject: (error: unknown) => void }>()
  function block(cause: unknown) { for (const waiter of waiters) waiter.reject(cause); waiters.clear() }
  const receipt: ProfileWriteReceipt = {
    key, get state() { return state }, get error() { return error },
    get retired() { return retired },
    onSettled(listener) {
      const group = observers ??= new Set()
      group.add(listener)
      if (retired || state === 'confirmed') notifySettled()
      return () => { group.delete(listener) }
    },
    confirm() {
      if (state === 'confirmed') return Promise.resolve()
      if (retired) return Promise.reject(error)
      return new Promise<void>((resolve, reject) => { waiters.add({ resolve, reject }); resume() })
    },
  }
  return {
    receipt, block,
    queued() { state = 'queued'; error = null },
    confirmed() {
      state = 'confirmed'; error = null
      for (const waiter of waiters) waiter.resolve()
      waiters.clear()
      notifySettled()
    },
    failed(cause: unknown, final = false) {
      state = 'failed'; error = cause; retired = final; block(cause)
      if (final) notifySettled()
    },
  }
}
