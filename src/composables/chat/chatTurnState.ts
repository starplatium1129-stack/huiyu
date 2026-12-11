import { defineStateMachine } from '../../utils/stateMachine.ts'

export interface ChatTurnOwner { readonly character: string; readonly branch: string; readonly revision: number; readonly selection: number }
export interface ChatTurnTicket { readonly serial: number; readonly owner: ChatTurnOwner }

type ChatPhase = 'preparing' | 'streaming' | 'tool_running' | 'cancelling'
type ActiveChatTurn = { [Phase in ChatPhase]: { readonly type: Phase; readonly ticket: ChatTurnTicket } }[ChatPhase]
export type ChatTurnState =
  | { readonly type: 'idle' | 'error' | 'blocked'; readonly serial: number }
  | { readonly type: 'disposed' }
  | ActiveChatTurn

type Owned = { readonly ticket: ChatTurnTicket }
export type ChatTurnEvent =
  | { readonly type: 'begin'; readonly owner: ChatTurnOwner; readonly writable: boolean }
  | { readonly type: 'ownerChanged'; readonly owner: ChatTurnOwner }
  | (Owned & { readonly type: 'stream' | 'tool' | 'cancel' | 'finish' | 'fail' })
  | { readonly type: 'dispose' }

export const initialChatTurnState: ChatTurnState = { type: 'idle', serial: 0 }
export const sameChatTurnOwner = (a: ChatTurnOwner, b: ChatTurnOwner) => a.character === b.character
  && a.branch === b.branch && a.revision === b.revision && a.selection === b.selection
export const ownsChatTurn = (state: ChatTurnState, ticket: ChatTurnTicket) => 'ticket' in state && state.ticket === ticket
export const canAdvanceChatTurn = (state: ChatTurnState, ticket: ChatTurnTicket) => ownsChatTurn(state, ticket) && state.type !== 'cancelling'

const done = { finish: ['idle'], fail: ['error'] } as const
export const transitionChatTurn = defineStateMachine<ChatTurnState, ChatTurnEvent>({
  idle: { begin: ['preparing', 'blocked'], finish: [], fail: [], ownerChanged: [], dispose: ['disposed'] },
  error: { begin: ['preparing', 'blocked'], finish: [], fail: [], ownerChanged: [], dispose: ['disposed'] },
  blocked: { begin: ['preparing', 'blocked'], finish: [], fail: [], ownerChanged: [], dispose: ['disposed'] },
  preparing: { stream: ['streaming'], tool: ['tool_running'], cancel: ['cancelling'], ownerChanged: ['cancelling'], ...done, dispose: ['disposed'] },
  streaming: { stream: ['streaming'], tool: ['tool_running'], cancel: ['cancelling'], ownerChanged: ['cancelling'], ...done, dispose: ['disposed'] },
  tool_running: { stream: ['streaming'], tool: ['tool_running'], cancel: ['cancelling'], ownerChanged: ['cancelling'], ...done, dispose: ['disposed'] },
  cancelling: { finish: ['idle'], fail: ['idle'], cancel: [], stream: [], tool: [], ownerChanged: [], dispose: ['disposed'] },
  disposed: { finish: [], fail: [], ownerChanged: [], dispose: [] },
}, (state, event) => {
  if (event.type === 'dispose') return state.type === 'disposed' ? undefined : { type: 'disposed' }
  if (event.type === 'begin') {
    if (!('serial' in state)) return
    if (!event.writable) return state.type === 'blocked' ? undefined : { type: 'blocked', serial: state.serial }
    return { type: 'preparing', ticket: { serial: state.serial + 1, owner: { ...event.owner } } }
  }
  if (event.type === 'ownerChanged') {
    if (!('ticket' in state) || state.type === 'cancelling' || sameChatTurnOwner(state.ticket.owner, event.owner)) return
    return { type: 'cancelling', ticket: state.ticket }
  }
  if (!('ticket' in state) || state.ticket !== event.ticket) return
  const { ticket } = state
  if (event.type === 'finish' || event.type === 'fail') {
    return { type: event.type === 'fail' && state.type !== 'cancelling' ? 'error' : 'idle', serial: ticket.serial }
  }
  if (state.type === 'cancelling') return
  const type = event.type === 'stream' ? 'streaming' : event.type === 'tool' ? 'tool_running' : 'cancelling'
  return type === state.type ? undefined : { type, ticket }
})
