import { localSetupApi } from './localSetupApi'
import type { ControlActionResult } from '../types/api'

export async function waitLocalSetupOperation(result:ControlActionResult,options:{signal?:AbortSignal;timeoutMs?:number;onMessage?:(message:string)=>void;onOperation?:(operation:ControlActionResult['operation'])=>void}={}) {
  const id=result.operation?.id
  if(!id)throw new Error('准备操作尚未确认，请查看控制室')
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 210_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let runtimeId = ''
  try {
    for (;;) {
      signal.throwIfAborted()
      const status = await localSetupApi.getOperation(signal, id)
      signal.throwIfAborted()
      if (status.operation?.id !== id || runtimeId && runtimeId !== status.runtimeId) throw new Error('操作状态已改变，请查看控制室')
      runtimeId = status.runtimeId
      options.onOperation?.(status.operation)
      options.onMessage?.(status.operation.message)
      if (status.operation.status === 'failed') throw new Error(status.operation.error || status.operation.message)
      if (status.operation.status === 'completed') return
      await new Promise<void>(resolve => setTimeout(resolve, 500))
    }
  } catch (error) {
    if (options.signal?.aborted) void localSetupApi.cancelEnvironment(id).catch(() => {})
    if (timeout.aborted && !options.signal?.aborted) throw new Error('准备状态待确认，请到控制室重新查看')
    throw error
  }
}
