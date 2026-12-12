import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clampDockWidth, createStudioDockTransfer, dockArtworkIdentity, dockWidthLimits, readStudioDockPreference,
  readStudioDockRecipe, studioDockVisible, writeStudioDockPreference,
} from '../../src/components/workspace/studioDockContract.ts'

test('dock preferences persist the last tab and width, bounded by the current work area', () => {
  const preference = { open: true, width: 409, tab: 'recent' as const }
  assert.deepEqual(readStudioDockPreference(writeStudioDockPreference(preference)), preference)
  assert.deepEqual(readStudioDockPreference('{bad json'), { open: false, width: 328, tab: 'inspiration' })
  assert.deepEqual(readStudioDockPreference('{"open":true,"width":999,"tab":"unknown"}'), {
    open: true, width: 432, tab: 'inspiration',
  })
  assert.deepEqual(dockWidthLimits(1220), { min: 272, max: 300 })
  assert.equal(clampDockWidth(409, 1220), 300)
  assert.equal(preference.width, 409)
  assert.equal(clampDockWidth(1, 1220), 272)
})

test('narrow-screen collapse keeps the open preference and all other routes unchanged', () => {
  const pin = readStudioDockPreference('{"open":true,"width":372,"tab":"companion"}')
  assert.equal(studioDockVisible(1439, '/prompt-builder', pin), false)
  assert.equal(studioDockVisible(1440, '/prompt-builder', pin), true)
  assert.equal(studioDockVisible(1600, '/video-studio', pin), true)
  assert.equal(studioDockVisible(1600, '/chat', pin), false)
  assert.equal(studioDockVisible(1600, '/companion', pin), false)
  assert.equal(pin.open, true)
})

test('recipe transfer preserves character, outfit and scene and accepts only the active drag for the current workbench', () => {
  const selection = { kind: 'blueprint' as const, characterId: 'alice', outfitId: 'uniform', blueprintId: 'rain' }
  assert.deepEqual(readStudioDockRecipe({ ...selection, arbitraryPayload: 'ignored' }), selection)
  assert.equal(readStudioDockRecipe({ ...selection, outfitId: '' }), null)
  assert.equal(readStudioDockRecipe({ kind: 'scene', sceneId: '\n' }), null)
  const transfer = createStudioDockTransfer()
  assert.equal(transfer.begin('linked', '/chat', selection), false)
  assert.equal(transfer.begin('linked', '/video-studio', selection), true)
  assert.equal(transfer.finish('linked', '/prompt-builder'), null)
  assert.equal(transfer.begin('linked', '/video-studio', selection), true)
  assert.deepEqual(transfer.finish('linked', '/video-studio'), selection)
  assert.equal(transfer.finish('linked', '/video-studio'), null)
  assert.equal(transfer.begin('linked', '/prompt-builder', { kind: 'artwork', artworkId: '42' }), true)
  assert.equal(transfer.finish('external', '/prompt-builder'), null)
})

test('existing artworks preserve recognized studio or catalog identities without trusting arbitrary legacy values', () => {
  assert.deepEqual(dockArtworkIdentity({ character: 'nene' }), { kind: 'studio', character: 'nene' })
  assert.deepEqual(dockArtworkIdentity({ subject: 'popular', characterId: 'alice', outfitId: 'uniform', blueprintId: 'rain' }),
    { kind: 'popular', characterId: 'alice', outfitId: 'uniform', blueprintId: 'rain' })
  assert.deepEqual(dockArtworkIdentity({ subject: 'studio', character: 'unknown', characterId: 'alice', outfitId: 'uniform' }),
    { kind: 'studio', character: undefined })
})
