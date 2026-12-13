import { defineStateMachine } from './stateMachine.ts'

export type QueueStatus = 'idle' | 'queued' | 'running' | 'paused' | 'unverified' | 'failed' | 'succeeded' | 'cancelled'
export type QueueCommand = 'submitting' | 'recovering' | 'cancelling' | 'retrying' | 'exporting' | 'clearing'
export interface QueueTicket { readonly serial: number; readonly view: number }
type Context = { readonly serial: number; readonly view: number; readonly status: QueueStatus }
type CommandState = { [Type in QueueCommand]: Context & { readonly type: Type; readonly ticket: QueueTicket } }[QueueCommand]
export type StudioQueueState = (Context & { readonly type: 'ready' | 'disposed' }) | CommandState
export type StudioQueueEvent =
  | { readonly type: 'begin'; readonly command: QueueCommand }
  | { readonly type: 'observe'; readonly status: QueueStatus; readonly ticket?: QueueTicket }
  | { readonly type: 'settle'; readonly ticket: QueueTicket; readonly status?: QueueStatus }
  | { readonly type: 'requestCancel' | 'supersedeForCancel'; readonly ticket: QueueTicket }
  | { readonly type: 'detach' | 'dispose' }

export const initialStudioQueueState: StudioQueueState = { type: 'ready', serial: 0, view: 0, status: 'idle' }
export const ownsQueueCommand = (state: StudioQueueState, ticket: QueueTicket) => 'ticket' in state && state.ticket === ticket
export const ownsQueueView = (state: StudioQueueState, ticket: QueueTicket) => ownsQueueCommand(state, ticket) && state.view === ticket.view
export const isQueueWrite = (state: StudioQueueState) => 'ticket' in state && state.type !== 'recovering'

const commands = ['submitting', 'recovering', 'cancelling', 'retrying', 'exporting', 'clearing'] as const
const commandRow = <Type extends QueueCommand>(name: Type) => ({
  observe: [name], detach: [name], settle: ['ready'], begin: [], dispose: ['disposed'],
  ...(['submitting', 'retrying', 'recovering'].includes(name) ? { requestCancel: ['cancelling'] as const } : {}),
  ...(['submitting', 'retrying'].includes(name) ? { supersedeForCancel: ['cancelling'] as const } : {}),
} as const)
export const transitionStudioQueue = defineStateMachine<StudioQueueState, StudioQueueEvent>({
  ready: { begin: commands, observe: ['ready'], detach: ['ready'], settle: [], dispose: ['disposed'] },
  submitting: commandRow('submitting'),
  recovering: commandRow('recovering'),
  cancelling: commandRow('cancelling'),
  retrying: commandRow('retrying'),
  exporting: commandRow('exporting'),
  clearing: commandRow('clearing'),
  disposed: { dispose: [], settle: [], observe: [], detach: [], begin: [] },
}, (state, event) => {
  const { serial, view, status } = state
  if (state.type === 'disposed') return
  switch (event.type) {
    case 'begin': {
      if (state.type !== 'ready') return
      const ticket = { serial: serial + 1, view }
      return { type: event.command, serial: ticket.serial, view, status, ticket }
    }
    case 'observe':
      return event.ticket && !ownsQueueView(state, event.ticket) || status === event.status ? undefined : { ...state, status: event.status }
    case 'settle':
      return ownsQueueCommand(state, event.ticket)
        ? { type: 'ready', serial, view, status: view === event.ticket.view ? event.status ?? status : status } : undefined
    case 'supersedeForCancel':
      return (state.type === 'submitting' || state.type === 'retrying') && ownsQueueCommand(state, event.ticket)
        ? { type: 'cancelling', status, view, serial: serial + 1, ticket: { serial: serial + 1, view } } : undefined
    case 'requestCancel':
      return (state.type === 'submitting' || state.type === 'retrying' || state.type === 'recovering') && ownsQueueView(state, event.ticket)
        ? { ...state, type: 'cancelling' } : undefined
    case 'detach': return { ...state, view: view + 1 }
    case 'dispose': return { type: 'disposed', serial, view: view + 1, status }
  }
})
