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

test('property: studio queue cancel supersedes submitting/retrying even after arbitrary detaches', () => {
  const commands = ['submitting', 'recovering', 'cancelling', 'retrying', 'exporting', 'clearing'] as const
  const statuses = ['idle', 'queued', 'running', 'paused', 'unverified', 'failed', 'succeeded', 'cancelled'] as const
  let seed = 0x51a7_e001
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }

  // Deterministic regression for the detach -> supersedeForCancel deadlock.
  const submitted = startQueue(initialStudioQueueState, 'submitting')
  const detached = transitionStudioQueue(submitted, { type: 'detach' }).state
  const cancelled = transitionStudioQueue(detached, { type: 'supersedeForCancel', ticket: submitted.ticket })
  assert.equal(cancelled.status, 'applied')
  assert.equal(cancelled.state.type, 'cancelling')
  assert.equal(ownsQueueCommand(cancelled.state, submitted.ticket), false)
  if (!('ticket' in cancelled.state)) throw new Error('expected cancel ticket')
  assert.equal(ownsQueueView(cancelled.state, cancelled.state.ticket), true)

  // Property sweep across 2,000 randomized state-machine steps.
  for (let trial = 0; trial < 20; trial++) {
    let state: StudioQueueState = initialStudioQueueState
    const seenTickets: Array<{ serial: number; view: number }> = []
    for (let step = 0; step < 100; step++) {
      const prevSerial = state.serial
      const prevView = state.view
      const prevType = state.type
      // Invariant: any active submitting/retrying command MUST be cancellable via
      // supersedeForCancel even after arbitrary detach transitions.
      if (state.type === 'submitting' || state.type === 'retrying') {
        const probeDetached = transitionStudioQueue(state, { type: 'detach' }).state
        const probeCancel = transitionStudioQueue(probeDetached, { type: 'supersedeForCancel', ticket: state.ticket })
        assert.equal(probeCancel.status, 'applied')
        assert.equal(probeCancel.state.type, 'cancelling')
      }
      const op = nextInt(7)
      let res
      if (op === 0) {
        res = transitionStudioQueue(state, { type: 'begin', command: commands[nextInt(commands.length)]! })
      } else if (op === 1) {
        const ticket = seenTickets.length && nextInt(2) === 0 ? seenTickets[nextInt(seenTickets.length)] : undefined
        res = transitionStudioQueue(state, { type: 'observe', status: statuses[nextInt(statuses.length)]!, ticket })
      } else if (op === 2 && seenTickets.length) {
        const ticket = seenTickets[nextInt(seenTickets.length)]!
        res = transitionStudioQueue(state, { type: 'settle', ticket, status: statuses[nextInt(statuses.length)]! })
        if ('ticket' in state && ticket !== state.ticket) {
          assert.equal(res.state, state, 'stale ticket must never settle a newer command')
        }
      } else if (op === 3 && 'ticket' in state) {
        res = transitionStudioQueue(state, { type: 'supersedeForCancel', ticket: state.ticket })
      } else if (op === 4 && 'ticket' in state) {
        res = transitionStudioQueue(state, { type: 'requestCancel', ticket: state.ticket })
      } else if (op === 5) {
        res = transitionStudioQueue(state, { type: 'detach' })
      } else {
        res = transitionStudioQueue(state, { type: 'dispose' })
      }
      if (res.status === 'illegal') {
        assert.equal(res.state, state, 'illegal transition must leave state unchanged')
      }
      state = res.state
      assert.ok(state.serial >= prevSerial, 'serial must be monotonic')
      assert.ok(state.view >= prevView, 'view must be monotonic')
      if (prevType === 'disposed') {
        assert.equal(state.type, 'disposed', 'disposed state must be absorbing')
      }
      if ('ticket' in state && !seenTickets.includes(state.ticket)) {
        seenTickets.push(state.ticket)
      }
    }
  }
})

test('property: chat turn owner switch always fences stale streams across rooms and branches', () => {
  const chars = ['nene', 'natsume', 'si'] as const
  const branches = ['main', 'alt-1', 'alt-2'] as const
  let seed = 0xC4A7_0001
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  for (let trial = 0; trial < 20; trial++) {
    let state: ChatTurnState = initialChatTurnState
    const tickets: Array<{ serial: number; owner: ChatTurnOwner }> = []
    for (let step = 0; step < 80; step++) {
      const owner: ChatTurnOwner = {
        character: chars[nextInt(chars.length)]!,
        branch: branches[nextInt(branches.length)]!,
        revision: nextInt(5),
        selection: nextInt(5),
      }
      const op = nextInt(6)
      if (op === 0) {
        state = transitionChatTurn(state, { type: 'begin', owner, writable: nextInt(4) !== 0 }).state
      } else if (op === 1 && tickets.length) {
        const t = tickets[nextInt(tickets.length)]!
        const next = transitionChatTurn(state, { type: 'stream', ticket: t }).state
        if (!canAdvanceChatTurn(state, t)) {
          assert.equal(next, state, 'fenced or stale ticket must never advance stream')
        }
        state = next
      } else if (op === 2 && tickets.length) {
        const t = tickets[nextInt(tickets.length)]!
        state = transitionChatTurn(state, { type: 'tool', ticket: t }).state
      } else if (op === 3) {
        const before = state
        state = transitionChatTurn(state, { type: 'ownerChanged', owner }).state
        if ('ticket' in before && before.type !== 'cancelling') {
          const same = before.ticket.owner.character === owner.character && before.ticket.owner.branch === owner.branch
            && before.ticket.owner.revision === owner.revision && before.ticket.owner.selection === owner.selection
          if (!same) {
            assert.equal(state.type, 'cancelling')
            assert.equal(canAdvanceChatTurn(state, before.ticket), false)
          }
        }
      } else if (op === 4 && tickets.length) {
        state = transitionChatTurn(state, { type: 'finish', ticket: tickets[nextInt(tickets.length)]! }).state
      } else if (tickets.length) {
        state = transitionChatTurn(state, { type: 'cancel', ticket: tickets[nextInt(tickets.length)]! }).state
      }
      if ('ticket' in state && !tickets.includes(state.ticket)) tickets.push(state.ticket)
    }
  }
})
