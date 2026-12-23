import { localSetupApi } from './localSetupApi'
import { tApiRuntime } from '../i18n/apiRuntime'
import { readTaskStatus } from './taskStatusRead'
import type { ControlActionResult } from '../types/api'

export async function waitLocalSetupOperation(result: ControlActionResult, options: {
  signal?: AbortSignal
  timeoutMs?: number
  recoverJournal?: boolean
  runtimeId?: string
  /** Route changes can stop watching an already submitted job without cancelling it. */
  observeOnly?: boolean
  onMessage?: (message: string) => void
  onOperation?: (operation: ControlActionResult['operation']) => void
} = {}) {
  const original=result.operation
  const id=original?.id
  if(!id)throw new Error(tApiRuntime('setupOpCheckControl'))
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 210_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const read = (): ReturnType<typeof localSetupApi.getOperation> => localSetupApi.getOperation(signal, id)
  let runtimeId = options.runtimeId ?? ''
  try {
    for (;;) {
      signal.throwIfAborted()
      // A runtime restart may briefly interrupt the read before publishing the journal receipt.
      const status = await (options.recoverJournal ? readTaskStatus(read, signal) : read())
      signal.throwIfAborted()
      const operation = status.operation
      if (operation?.id !== id) throw new Error(tApiRuntime('opStateChangedControl'))
      if (runtimeId && runtimeId !== status.runtimeId) {
        // The install observer validates workspace ownership before it adopts a journal receipt.
        const terminal = operation.status === 'completed' || operation.status === 'failed'
        if (!options.recoverJournal || !terminal || operation.kind !== original.kind
          || operation.startedAt !== original.startedAt) throw new Error(tApiRuntime('opStateChangedControl'))
      }
      runtimeId = status.runtimeId
      options.onOperation?.(operation)
      options.onMessage?.(operation.message)
      if (operation.status === 'failed') throw new Error(operation.error || operation.message)
      if (operation.status === 'completed') return
      await new Promise<void>(resolve => setTimeout(resolve, 500))
    }
  } catch (error) {
    if (options.signal?.aborted && !options.observeOnly) void localSetupApi.cancelEnvironment(id).catch(() => {})
    if (timeout.aborted && !options.signal?.aborted) throw new Error(tApiRuntime('setupStatePendingControl'))
    throw error
  }
}
