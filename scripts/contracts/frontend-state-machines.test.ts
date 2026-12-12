import assert from 'node:assert/strict'
import test from 'node:test'
import { defineStateMachine, dispatchTransition } from '../../src/utils/stateMachine.ts'
import {
  canAdvanceChatTurn, initialChatTurnState, ownsChatTurn, transitionChatTurn,
  type ChatTurnOwner, type ChatTurnState,
} from '../../src/composables/chat/chatTurnState.ts'
import {
  initialStudioQueueState, ownsQueueCommand, ownsQueueView, transitionStudioQueue, type StudioQueueState,
} from '../../src/utils/studioQueueState.ts'

const nene: ChatTurnOwner = { character: 'nene', branch: 'main', revision: 4, selection: 7 }
const startChat = (state: ChatTurnState, owner = nene) => {
  const result = transitionChatTurn(state, { type: 'begin', owner, writable: true })
  if (!('ticket' in result.state)) throw new Error('expected a turn ticket')
  return result.state
}
const startQueue = (state: StudioQueueState, command: 'retrying' | 'recovering' | 'submitting') => {
  const result = transitionStudioQueue(state, { type: 'begin', command })
  if (!('ticket' in result.state)) throw new Error('expected a queue ticket')
  return result.state
}

test('illegal targets never commit or dispatch effects', () => {
  type State = { type: 'idle' | 'running' }
  type Event = { type: 'start' }
  const transition = defineStateMachine<State, Event>({ idle: { start: ['running'] }, running: {} }, () => ({ type: 'idle' }))
  const original: State = { type: 'idle' }
  const result = transition(original, { type: 'start' })
  assert.equal(result.status, 'illegal')
  assert.equal(result.state, original)
  assert.equal(dispatchTransition('test', result, () => assert.fail('committed'), { afterCommit: () => assert.fail('ran effects') }), false)
})

test('character or branch changes during streaming retire that turn, even after switching back', () => {
  const pending = startChat(initialChatTurnState)
  const { ticket } = pending
  const stream = transitionChatTurn(pending, { type: 'stream', ticket }).state
  assert.equal(stream.type, 'streaming')
  assert.equal(transitionChatTurn(stream, { type: 'ownerChanged', owner: { ...nene } }).state, stream)
  for (const owner of [{ ...nene, character: 'natsume' }, { ...nene, branch: 'alternate' }, { ...nene, selection: 8 }]) {
    const stopped: ChatTurnState = transitionChatTurn(stream, { type: 'ownerChanged', owner }).state
    assert.equal(stopped.type, 'cancelling')
    assert.equal(ownsChatTurn(stopped, ticket), true) // old partial may settle only in its own history
    assert.equal(canAdvanceChatTurn(stopped, ticket), false)
    assert.equal(transitionChatTurn(stopped, { type: 'ownerChanged', owner: nene }).state, stopped)
    assert.equal(transitionChatTurn(stopped, { type: 'stream', ticket }).state, stopped)
    const fresh = startChat(transitionChatTurn(stopped, { type: 'finish', ticket }).state, owner)
    assert.equal(transitionChatTurn(fresh, { type: 'finish', ticket }).state, fresh)
    assert.equal(canAdvanceChatTurn(fresh, ticket), false)
  }
})

test('cancelling a tool call suppresses its follow-up stream and write-block recovers explicitly', () => {
  const blocked = transitionChatTurn(initialChatTurnState, { type: 'begin', owner: nene, writable: false }).state
  assert.equal(blocked.type, 'blocked')
  const preparation = startChat(blocked)
  const { ticket } = preparation
  const tool = transitionChatTurn(preparation, { type: 'tool', ticket }).state
  assert.equal(tool.type, 'tool_running')
  const stop = transitionChatTurn(tool, { type: 'cancel', ticket }).state
  assert.equal(transitionChatTurn(stop, { type: 'stream', ticket }).state, stop)
  const idle = transitionChatTurn(stop, { type: 'fail', ticket }).state
  assert.equal(idle.type, 'idle')
  const next = startChat(idle)
  const failed = transitionChatTurn(next, { type: 'fail', ticket: next.ticket }).state
  assert.equal(failed.type, 'error')
  assert.equal(startChat(failed).type, 'preparing')
})

test('repeated retry clicks admit only one queue command and stale receipts cannot settle a newer command', () => {
  const first = startQueue(initialStudioQueueState, 'retrying')
  const duplicate = transitionStudioQueue(first, { type: 'begin', command: 'retrying' })
  assert.equal(duplicate.status, 'ignored')
  assert.equal(duplicate.state, first)
  const failed = transitionStudioQueue(first, { type: 'settle', ticket: first.ticket, status: 'failed' }).state
  const second = startQueue(failed, 'retrying')
  assert.equal(transitionStudioQueue(second, { type: 'settle', ticket: first.ticket, status: 'succeeded' }).state, second)
  assert.equal(transitionStudioQueue(second, { type: 'observe', status: 'running', ticket: first.ticket }).state, second)
  assert.equal(transitionStudioQueue(second, { type: 'observe', status: 'running', ticket: second.ticket }).state.status, 'running')
})

test('restore observes a queued draft without submitting; detaching preserves an operation but fences its view', () => {
  const restore = startQueue(initialStudioQueueState, 'recovering')
  const queued = transitionStudioQueue(restore, { type: 'settle', ticket: restore.ticket, status: 'queued' }).state
  assert.equal(queued.type, 'ready')
  assert.equal(queued.status, 'queued')
  const submit = startQueue(queued, 'submitting')
  const detached = transitionStudioQueue(submit, { type: 'detach' }).state
  assert.equal(ownsQueueCommand(detached, submit.ticket), true)
  assert.equal(ownsQueueView(detached, submit.ticket), false)
  assert.equal(transitionStudioQueue(detached, { type: 'observe', ticket: submit.ticket, status: 'running' }).state, detached)
  assert.equal(transitionStudioQueue(detached, { type: 'settle', ticket: submit.ticket, status: 'succeeded' }).state.status, 'queued')
})

test('cancel during submission retains its single original queue ticket', () => {
  const submit = startQueue(initialStudioQueueState, 'submitting')
  const stop = transitionStudioQueue(submit, { type: 'requestCancel', ticket: submit.ticket }).state
  assert.equal(stop.type, 'cancelling')
  assert.equal(ownsQueueCommand(stop, submit.ticket), true)
  assert.equal(transitionStudioQueue(stop, { type: 'requestCancel', ticket: submit.ticket }).state, stop)
  const ready = transitionStudioQueue(stop, { type: 'settle', ticket: submit.ticket, status: 'paused' }).state
  assert.equal(ready.status, 'paused')
  assert.equal(startQueue(ready, 'recovering').type, 'recovering')
})

test('an explicit cancel fence can supersede an in-flight shot admission', () => {
  const submit = startQueue(initialStudioQueueState, 'submitting')
  const stop = transitionStudioQueue(submit, { type: 'supersedeForCancel', ticket: submit.ticket }).state
  assert.equal(stop.type, 'cancelling')
  assert.equal(ownsQueueCommand(stop, submit.ticket), false)
  assert.equal(transitionStudioQueue(stop, { type: 'settle', ticket: submit.ticket, status: 'running' }).state, stop)
})
