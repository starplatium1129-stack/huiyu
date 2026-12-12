import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import test from 'node:test'
import type { ProfilePort } from '../../types/profile.ts'
import { createProfileInvalidationReceiver, makeProfileInvalidation, type ProfileAuthority } from '../../src/platform/desktop/profileInvalidation.ts'
import { bootstrapLegacyProfile } from '../../src/platform/desktop/profileLegacyBootstrap.ts'
import { createProfileQueryCache, isDefinitiveProfileWriteRejection, sameProfileRevision } from '../../src/platform/desktop/profileQueryCache.ts'

const APPEARANCE = 'atelier-desktop-appearance-v1'
const RP = 'aics_chat_rp_v1'

test('browser bootstrap is missing-only, preserves original bytes and does not copy credentials', async () => {
  const input = new Map([
    [APPEARANCE, '{"theme":"light"}'],
    ['aics_chat_v1', '{"version":4,"settings":{"apiKey":"legacy-secret"},"histories":{"nene":[{"id":"message-1","content":"hello"}]}}'],
    [RP, '{"activePresetId":"legacy"}'],
  ])
  const target = new Map([[RP, '{"activePresetId":"desktop"}']])
  const request = async <T>(command: Record<string, unknown>) => {
    if (command.kind === 'profile.readLegacy') return [...input.keys()].filter(key => !target.has(key)) as T
    const key = String(command.key)
    target.set(key, String(command.value))
    return { imported: true } as T
  }
  const source = { getItem: (key: string) => input.get(key) ?? null }
  assert.deepEqual(await bootstrapLegacyProfile(source, request, () => {}), [])
  assert.deepEqual(await bootstrapLegacyProfile(source, request, () => {}), [])
  assert.equal(target.size, 3)
  assert.equal(target.get(RP), '{"activePresetId":"desktop"}')
  const chat = JSON.parse(target.get('aics_chat_v1')!)
  assert.equal(chat.histories.nene[0].mid, 'message-1')
  assert.equal(chat.settings.apiKey, undefined)
  assert.match(input.get('aics_chat_v1')!, /legacy-secret/)
  target.delete(APPEARANCE)
  const failWrite = async <T>(command: Record<string, unknown>) => {
    if (command.kind === 'profile.readLegacy') return [APPEARANCE] as T
    throw new Error('interrupted')
  }
  assert.deepEqual(await bootstrapLegacyProfile(source, failWrite, () => {}), [APPEARANCE])
  assert.equal(input.get(APPEARANCE), '{"theme":"light"}')
})

test('cache delivers only subscribed keys and rolls back an optimistic record to the confirmed revision', async () => {
  const client = createProfileQueryCache()
  const committed = { key: 'appearance', value: '{"theme":"light"}', revision: 1 }
  client.setConfirmed('appearance', committed)
  const seen: unknown[] = []
  const stop = client.subscribe('appearance', () => seen.push(client.json('appearance')))
  client.records.set('appearance', { ...committed, value: '{"theme":"dark"}' })
  client.notify(['appearance', 'unrelated'])
  await Promise.resolve()
  client.rollback('appearance')
  await Promise.resolve()
  stop()
  assert.deepEqual(seen, [{ theme: 'dark' }, { theme: 'light' }])
  assert.equal(client.records.get('appearance'), committed)
  assert.ok(sameProfileRevision(committed, { ...committed }))
  assert.ok(!sameProfileRevision(committed, { ...committed, revision: 2 }))
  assert.ok(isDefinitiveProfileWriteRejection({ code: 'INVALID_COMMAND', status: 400 }))
  assert.ok(!isDefinitiveProfileWriteRejection({ code: 'COMMIT_UNKNOWN', status: 504 }))
})

test('atelier and both companion windows refresh once, with no cross-workspace or stale epoch broadcast', () => {
  const base = { workspaceId: 'ws', principalId: 'owner', runtimeEpoch: 'runtime1', generation: 2 }
  const changes = new Map<string, unknown[]>()
  const roles = ['atelier', 'companion', 'companion-chat']
  const receivers = roles.map(windowId => {
    const owner = (): ProfileAuthority => ({ ...base, windowId })
    const seen: unknown[] = []; changes.set(windowId, seen)
    return createProfileInvalidationReceiver(owner, domains => seen.push(domains))
  })
  const update = makeProfileInvalidation({ ...base, windowId: 'atelier' }, 'chat')
  for (const receive of receivers) {
    receive(update) // Tauri
    receive(update) // BroadcastChannel
    receive({ ...makeProfileInvalidation({ ...base, windowId: 'atelier' }, 'settings'), runtimeEpoch: 'old' })
    receive(makeProfileInvalidation({ ...base, workspaceId: 'other', windowId: 'atelier' }, 'settings'))
  }
  assert.deepEqual([...changes.values()], [[], [['chat']], [['chat']]])
})

test('rejected desktop update restores its cache key without blocking an unrelated write', async () => {
  const root = new URL('../../src/', import.meta.url)
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (!context.parentURL?.startsWith(root.href)) return next(specifier, context)
      const path = specifier.startsWith('@/') ? new URL(specifier.slice(2), root)
        : specifier.startsWith('.') ? new URL(specifier, context.parentURL) : null
      if (!path) return next(specifier, context)
      if (existsSync(path) && !path.href.endsWith('/')) return next(path.href, context)
      const ts = new URL(path.href + '.ts')
      return existsSync(ts) ? next(ts.href, context) : next(specifier, context)
    },
  })
  const window = new EventTarget()
  Object.defineProperty(globalThis, 'window', { value: window, configurable: true })
  const native = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => native.get(key) ?? null,
    setItem: (key: string, value: string) => { native.set(key, value) },
  } })
  class StorageEventFixture extends Event {
    readonly key: string | null | undefined
    constructor(type: string, input: StorageEventInit) { super(type); this.key = input.key }
  }
  Object.defineProperty(globalThis, 'StorageEvent', { value: StorageEventFixture, configurable: true })
  try {
    const storage = await import(new URL('platform/web/profileStorage.ts', root).href)
    const { mergeProfileSettingConflict } = await import(new URL('platform/web/profileConflict.ts', root).href)
    const old = { byKey: { nene: { text: 'first', autoEnabled: false } } }
    const local = { byKey: { nene: { text: 'edited', autoEnabled: false } } }
    const remote = { byKey: { nene: { text: 'first', autoEnabled: true }, next: { text: 'other branch' } } }
    assert.deepEqual(mergeProfileSettingConflict('aics_chat_story_summary_v1', old, local, remote), {
      byKey: { nene: { text: 'edited', autoEnabled: true }, next: { text: 'other branch' } },
    })
    const before = { books: [{ id: 'book', name: 'initial', entries: [{ id: 'a', content: 'first' }] }] }
    const edited = { books: [{ id: 'book', name: 'edited', entries: [{ id: 'a', content: 'first' }] }] }
    const otherBook = { books: [{ id: 'book', name: 'initial', entries: [{ id: 'a', content: 'updated' }] }] }
    assert.deepEqual(mergeProfileSettingConflict('aics_chat_lorebooks_v1', before, edited, otherBook), {
      books: [{ id: 'book', name: 'edited', entries: [{ id: 'a', content: 'updated' }] }],
    })
    await storage.writeProfileLocal(APPEARANCE, '{"theme":"web"}').confirm()
    assert.equal(storage.profileLocalStorage.getItem(APPEARANCE), '{"theme":"web"}')
    const empty = { records: [], revision: 1, resetRevision: '' }
    let existing = { key: APPEARANCE, value: '{"theme":"light"}', revision: 1 }
    let epoch = 'first-runtime'
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const port: ProfilePort = {
      cacheEpoch: () => epoch,
      readSettings: async () => ({ ...empty, records: [existing] }),
      readChat: async () => empty,
      readChatArchive: async () => empty,
      readDrafts: async () => empty,
      resetChat: async () => empty,
      saveDraft: async () => { throw new Error('unexpected draft') },
      saveChatRecord: async () => { throw new Error('unexpected chat') },
      saveSetting: async input => {
        if (input.key === APPEARANCE) {
          await gate
          throw Object.assign(new Error('invalid'), { status: 400, code: 'INVALID_COMMAND' })
        }
        return { key: input.key, value: input.value, revision: 2 }
      },
    }
    await storage.activateProfileStorage(port, 'atelier')
    const bad = storage.writeProfileLocal(APPEARANCE, '{"theme":"dark"}')
    const receipt = bad.confirm()
    assert.equal(storage.profileLocalStorage.getItem(APPEARANCE), '{"theme":"dark"}')
    const other = storage.writeProfileLocal(RP, '{"activePresetId":"test"}').confirm()
    release()
    await assert.rejects(receipt, /invalid/)
    await other
    assert.equal(storage.profileLocalStorage.getItem(APPEARANCE), '{"theme":"light"}')
    assert.equal(storage.profileLocalStorage.getItem(RP), '{"activePresetId":"test"}')
    assert.match(await storage.exportProfileRecovery().text(), /write-rejected/)
    assert.equal(native.get(APPEARANCE), '{"theme":"web"}')
    assert.equal(native.has(RP), false)
    epoch = 'new-runtime'
    existing = { ...existing, value: '{"theme":"system"}' } // Equal numeric revision, different epoch.
    await storage.refreshProfileStorage(['chat'])
    assert.equal(storage.profileLocalStorage.getItem(APPEARANCE), '{"theme":"system"}')
    assert.equal(storage.profileLocalStorage.getItem(RP), null)
  } finally {
    hooks.deregister()
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'StorageEvent')
    Reflect.deleteProperty(globalThis, 'localStorage')
  }
})
