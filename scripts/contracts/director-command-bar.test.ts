import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseDirectorIntent, validateDirectorPlan } from '../../src/application/director/commandPlan.ts'
import { executeDirectorPlan, type DirectorStepUpdate } from '../../src/application/director/commandExecution.ts'

const directory = {
  characters: [{ id: 'nene', label: '绫地宁宁', aliases: ['宁宁'], loraId: 'nene-default' }],
  outfits: [{ id: 'uniform', label: '学院制服', characterId: 'nene' }],
  scenes: [{ id: 'rain', label: '雨夜樱花' }], currentCharacterId: 'nene',
}

test('local director recognizes specific catalog picks and validated speech', () => {
  const plan = parseDirectorIntent('用学院制服的宁宁画一张雨夜樱花 CG，再做三镜头短片，配音：「晚安」', directory)
  assert.deepEqual([plan.characterId, plan.loraId, plan.outfitId, plan.sceneId, plan.shots, plan.speech],
    ['nene', 'nene-default', 'uniform', 'rain', 3, '晚安'])
  assert.deepEqual(plan.actions, ['draw', 'video', 'voice'])
  validateDirectorPlan(plan, directory)
  assert.equal(parseDirectorIntent('把当前角色做成 3 镜头分镜短片', directory).characterId, 'nene')
  assert.throws(() => validateDirectorPlan({ ...plan, speech: '' }, directory), /台词/)
  assert.throws(() => parseDirectorIntent('打个招呼', directory), /动作/)
  assert.equal(parseDirectorIntent('用宁宁画一张 CG', {
    ...directory, characters: [...directory.characters, { id: 'other', label: '宁宁' }],
  }).characterId, null)
})

test('director runs confirmed actions in order and stops before downstream work', async () => {
  const plan = parseDirectorIntent('画一张 CG，再做 3 镜头视频，配音：“晚安”', directory)
  const controller = new AbortController()
  const observed: DirectorStepUpdate[] = []
  let nativeCancellation = 0
  await assert.rejects(executeDirectorPlan(plan, {
    draw: async () => ({ taskId: 'drawing' }),
    video: async (_, ctx) => {
      assert.equal(ctx.prior.draw?.taskId, 'drawing')
      ctx.cancelWith(() => { nativeCancellation++ })
      controller.abort()
      ctx.signal.throwIfAborted()
      return {}
    },
    voice: async () => assert.fail('voice must not run after cancellation'),
  }, controller.signal, item => observed.push(item)), { name: 'AbortError' })
  assert.equal(nativeCancellation, 1)
  assert.deepEqual(observed.map(item => item.status), ['running', 'succeeded', 'running', 'cancelled'])
})

test('director fails closed on a task error and never runs later steps', async () => {
  const plan = parseDirectorIntent('画一张 CG，再做 3 镜头短片', directory)
  const events: DirectorStepUpdate[] = []
  await assert.rejects(executeDirectorPlan(plan, {
    draw: async () => { throw new Error('model unavailable') },
    video: async () => assert.fail('video must not run'),
    voice: async () => assert.fail('voice must not run'),
  }, new AbortController().signal, item => events.push(item)), /model unavailable/)
  assert.deepEqual(events.map(item => item.status), ['running', 'failed'])
})

test('director does not dispatch after approval is interrupted during initial feedback', async () => {
  const plan = parseDirectorIntent('画一张 CG', directory)
  const controller = new AbortController()
  const events: DirectorStepUpdate[] = []
  const shouldNotStart = async () => assert.fail('no executor should start')
  await assert.rejects(executeDirectorPlan(plan, {
    draw: shouldNotStart, video: shouldNotStart, voice: shouldNotStart,
  }, controller.signal, item => {
    events.push(item)
    if (item.status === 'running') controller.abort()
  }), { name: 'AbortError' })
  assert.deepEqual(events.map(item => item.status), ['running', 'cancelled'])
})
