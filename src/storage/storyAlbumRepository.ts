import { decodeStoryChapter, type StoryChapter } from '@/application/story/storyChapter'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { trackMaintenanceWrite } from '@/platform/maintenanceParticipants'

/** Private, device-local chapter collection. Use HTML export to make a portable copy. */
interface ChapterCard { id: string; title: string; createdAt: number; characterId: string; lines: number; bytes: number }
interface LocalCard extends ChapterCard { k: string; owner: string }
interface LocalChapter { k: string; chapter: StoryChapter }
const MAX_ALBUM_BYTES = 128 * 1024 * 1024
const MAX_ALBUM_CHAPTERS = 100
let opened: Promise<IDBDatabase> | undefined
function db() {
  return opened ??= new Promise<IDBDatabase>((accept, reject) => {
    const req = indexedDB.open('huiyu-story-albums', 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('chapters', { keyPath: 'k' })
      req.result.createObjectStore('cards', { keyPath: 'k' }).createIndex('owner', 'owner')
    }
    req.onerror = () => reject(req.error ?? new Error(tStorageRuntime('storyAlbumOpenFailed')))
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); opened = undefined }
      accept(req.result)
    }
  }).catch(error => { opened = undefined; throw error })
}
function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((accept, reject) => {
    request.onsuccess = () => accept(request.result)
    request.onerror = () => reject(request.error ?? new Error(tStorageRuntime('storyReadFailed')))
  })
}
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((accept, reject) => {
    tx.oncomplete = () => accept()
    tx.onabort = () => reject(tx.error ?? new Error(tStorageRuntime('storySaveIncomplete')))
    tx.onerror = () => reject(tx.error ?? new Error(tStorageRuntime('storySaveFailed')))
  })
}
export function captureStoryAlbum() {
  const access = tempResultOwner()
  const owner = JSON.stringify(access.kind === 'workspace'
    ? ['workspace', access.workspaceId, access.principalId]
    : ['web', access.origin, access.sourceProfileId || ''])
  const key = (id: string) => JSON.stringify([owner, id])
  function assertCurrent() {
    if (!sameTempResultOwner(access)) throw new Error(tStorageRuntime('storySourceSwitched'))
  }
  async function list(): Promise<ChapterCard[]> {
    const database = await db()
    assertCurrent()
    const rows = await read<LocalCard[]>(database.transaction('cards').objectStore('cards').index('owner').getAll(owner))
    assertCurrent()
    return rows.sort((a,b) => b.createdAt - a.createdAt).map(({ id, title, createdAt, characterId, lines, bytes }) =>
      ({ id, title, createdAt, characterId, lines, bytes }),
    )
  }
  async function load(id: string) {
    const database = await db()
    assertCurrent()
    const row = await read<LocalChapter | undefined>(database.transaction('chapters').objectStore('chapters').get(key(id)))
    assertCurrent()
    if (!row) throw new Error(tStorageRuntime('storyNotFound'))
    const chapter = decodeStoryChapter(row.chapter)
    if (chapter.id !== id) throw new Error(tStorageRuntime('storyIdMismatch'))
    return chapter
  }
  async function save(value: StoryChapter) {
    const chapter = decodeStoryChapter(value)
    const database = await db()
    assertCurrent()
    return trackMaintenanceWrite(async () => {
      assertCurrent()
      const tx = database.transaction(['chapters','cards'], 'readwrite')
      const done = committed(tx)
      const cards = tx.objectStore('cards')
      const request = cards.index('owner').getAll(owner)
      let cause: unknown
      request.onsuccess = () => {
        try {
          assertCurrent()
          const old = (request.result as LocalCard[]).filter(row => row.id !== chapter.id)
          const bytes = chapter.media.reduce((n, item) => n + item.blob.size, 0)
            + new TextEncoder().encode(JSON.stringify(chapter.lines)).byteLength
          if (old.length >= MAX_ALBUM_CHAPTERS || bytes + old.reduce((n, card) => n + card.bytes, 0) > MAX_ALBUM_BYTES)
            throw new Error(tStorageRuntime('storyAlbumFull'))
          const k = key(chapter.id)
          const metadata: LocalCard = { owner, k, id: chapter.id, title: chapter.title, createdAt: chapter.createdAt,
            characterId: chapter.characterId, lines: chapter.lines.length, bytes }
          tx.objectStore('chapters').put({ k, chapter } satisfies LocalChapter)
          cards.put(metadata)
        } catch (error) { cause = error; tx.abort() }
      }
      await done.catch(error => { throw cause ?? error })
      assertCurrent()
    })
  }
  async function remove(id: string) {
    const database = await db()
    assertCurrent()
    return trackMaintenanceWrite(async () => {
      assertCurrent()
      const tx = database.transaction(['chapters','cards'], 'readwrite')
      const done = committed(tx)
      tx.objectStore('chapters').delete(key(id)); tx.objectStore('cards').delete(key(id))
      await done
      assertCurrent()
    })
  }
  return { assertCurrent, list, load, save, remove }
}
