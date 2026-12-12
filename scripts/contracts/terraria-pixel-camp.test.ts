import { test } from 'node:test'
import assert from 'node:assert/strict'
import { terrariaDaylightRefreshMs, terrariaDaylightTheme } from '../../src/utils/terrariaDaylight.ts'

const local = (hour: number, minute: number, second = 0) => new Date(2026, 11, 11, hour, minute, second)

test('Terraria daylight includes 06:00 and ends at 18:30 local time', () => {
  assert.equal(terrariaDaylightTheme(local(5, 59, 59)), 'dark')
  assert.equal(terrariaDaylightTheme(local(6, 0)), 'light')
  assert.equal(terrariaDaylightTheme(local(18, 29, 59)), 'light')
  assert.equal(terrariaDaylightTheme(local(18, 30)), 'dark')
  assert.equal(terrariaDaylightTheme(local(0, 0)), 'dark')
  assert.equal(terrariaDaylightRefreshMs(local(5, 59, 59)), 1000)
  assert.equal(terrariaDaylightRefreshMs(local(18, 29, 59)), 1000)
  assert.equal(terrariaDaylightRefreshMs(local(18, 30)), 60_000)
})

import { CAMP_BADGES, campAffectionStats, campBadgeUnlocked, campCompanion } from '../../src/utils/terrariaCamp.ts'

test('camp progress does not count defaults or unknown stats as earned badges', () => {
  const stats = { artworks: 9, characters: 3, affection: 50, clips: null }
  assert.deepEqual(CAMP_BADGES.filter(b => campBadgeUnlocked(stats, b)).map(b => b.id), ['first-art', 'meet-three', 'affection-fifty'])
  assert.equal(campBadgeUnlocked({ ...stats, artworks: 10 }, CAMP_BADGES[1]), true)
  assert.equal(campBadgeUnlocked({ ...stats, clips: 1 }, CAMP_BADGES[4]), true)
  assert.deepEqual(campAffectionStats({
    nene: { score: 100 }, natsume: { score: 55, lastInteractedAt: 200 },
  }), { characters: 1, affection: 55 })
  assert.equal(campCompanion({ nene: { score: 25, lastInteractedAt: 5 } }, { natsume: 99 }), 'nene')
  assert.equal(campCompanion({}, { natsume: 2 }), 'natsume')
  assert.equal(campCompanion({}, {}), null)
})
