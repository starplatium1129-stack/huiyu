import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectPromptHistory, type PromptHistoryMessage } from '../../src/utils/chatPromptHistory.ts'
import { storySummaryBatch } from '../../src/utils/chatStorySummaryBatch.ts'
import { normalizeChatRpState, resolveEffectiveSampling } from '../../src/utils/chatRpSettingsDomain.ts'

const history = (count: number): PromptHistoryMessage[] => Array.from({ length: count }, (_, i) => ({
  mid: 'm-' + i, content: 'text-' + i, role: i % 2 ? 'assistant' : 'user',
}))
const budget = { maxMessages: 48, maxChars: 32_000 }

test('summary skips covered old turns except for the sixteen-line bridge', () => {
  const turns = history(32)
  const texts = (mid: string, text = 'summary') => selectPromptHistory(turns, budget, { text, summarizedThroughMid: mid }).map(m => m.content)
  assert.deepEqual(texts('m-12'), turns.slice(13).map(m => m.content))
  assert.deepEqual(texts('m-29'), turns.slice(-16).map(m => m.content))
  assert.equal(texts('missing').length, 32)
  assert.equal(texts('m-29', '').length, 32)
})

test('the bridge survives long recent replies without exceeding the character budget', () => {
  const turns = history(20).map(m => ({ ...m, content: '🦋'.repeat(9_000) + m.mid }))
  const sent = selectPromptHistory(turns, { maxMessages: 48, maxChars: 4800 }, { text: 'summary', summarizedThroughMid: 'm-19' })
  assert.equal(sent.length, 16)
  assert.ok(sent.reduce((n, m) => n + m.content.length, 0) <= 4800)
  assert.ok(sent.every((m, i) => m.content.endsWith(turns[i + 4]!.mid) && !/^[\uDC00-\uDFFF]/u.test(m.content)))
})

test('strip status and mood control by default and retain at most one recent example when status bar is enabled', () => {
  const turns = history(10)
  turns[0]!.content += ' <status>user quote</status>'
  for (const turn of turns.filter(m => m.role === 'assistant')) {
    turn.content += ' [mood:happy]<status>routine</status><think>hidden</think>'
  }
  const sentDefault = selectPromptHistory(turns, budget, {})
  assert.match(sentDefault[0]!.content, /user quote/)
  for (const index of [1, 3, 5, 7, 9]) assert.doesNotMatch(sentDefault[index]!.content, /status|mood|hidden/)

  const sentWithStatus = selectPromptHistory(turns, budget, {}, { statusBarEnabled: true })
  for (const index of [1, 3, 5, 7]) assert.doesNotMatch(sentWithStatus[index]!.content, /status|mood|hidden/)
  assert.match(sentWithStatus[9]!.content, /<status>routine<\/status>/)
  assert.doesNotMatch(sentWithStatus[9]!.content, /hidden/)
  assert.match(turns[1]!.content, /<status>/)
})

test('presets have restrained penalties, and manual zero/negative settings win', () => {
  for (const activePresetId of ['novel-rp', 'casual-chat', 'creative-free']) {
    const sampling = resolveEffectiveSampling(normalizeChatRpState({ activePresetId }))
    assert.equal(sampling.presencePenalty, 0.35)
    assert.equal(sampling.frequencyPenalty, 0.25)
  }
  const override = resolveEffectiveSampling(normalizeChatRpState({
    activePresetId: 'novel-rp', sampling: { presencePenalty: 0, frequencyPenalty: -0.15, dryMultiplier: 9 },
  }))
  assert.equal(override.presencePenalty, 0)
  assert.equal(override.frequencyPenalty, -0.15)
  assert.equal(override.dryMultiplier, 4)
})

test('capped summaries advance only to the last sent message and resume contiguously', () => {
  const turns = history(100)
  const first = storySummaryBatch(turns, '', 92)
  assert.equal(first.throughMid, 'm-59')
  assert.equal(first.messages[0]!.content, 'text-0')
  const second = storySummaryBatch(turns, first.throughMid, 92)
  assert.equal(second.messages[0]!.content, 'text-60')
  assert.equal(second.throughMid, 'm-91')
})
