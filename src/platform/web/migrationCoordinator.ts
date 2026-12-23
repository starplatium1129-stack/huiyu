import type { MigrationCandidateSelection, MigrationEnvelope, MigrationIdentity, MigrationRecord, MigrationRecordManifest, MigrationStatus } from '../../../types/migration'
import { imgPage } from './imageStore'
import { kvPage } from './kvStore'
import { assertMigrationArtworkSourcesReady, freezeMigrationSource, migrationRecoveryPending, WRITE_LOCK, WINDOW_LOCK,
  type MigrationCandidatePort, type MigrationSourceSnapshot, type MigrationSourceAck, type MigrationSourcePreparedAck } from './migrationBarrier'
import { classifyMigrationKey, credentialFields, parseMigrationValue } from './migrationClassification'
import { tPlatformRuntime } from '../../i18n/platformRuntime'

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]))
  return value
}

async function migrationSha(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))).map(byte => byte.toString(16).padStart(2, '0')).join('')
}

const migrationFingerprint = (value: unknown): Promise<string> => migrationSha(new TextEncoder().encode(JSON.stringify(canonical(value))))

interface MigrationSink {
  record(id: string, value: MigrationRecord): Promise<void>
  media(alias: string, offset: number, bytes: Uint8Array): Promise<void>
  manifest(envelope: MigrationEnvelope): Promise<void>
  verify(envelope: MigrationEnvelope): Promise<void>
}

interface MigrationBackupReader {
  readRecord(id: string): Promise<MigrationRecord>
  readMedia(alias: string, offset: number): Promise<Uint8Array>
}

interface MigrationDirectoryBackup extends MigrationSink, MigrationBackupReader {
  backupName: string
}

async function createMigrationDirectoryBackup(directory: FileSystemDirectoryHandle): Promise<MigrationDirectoryBackup> {
  const backup = await directory.getDirectoryHandle(`huiyu-migration-${crypto.randomUUID()}`, { create: true })
  const records = await backup.getDirectoryHandle('records', { create: true })
  const media = await backup.getDirectoryHandle('media', { create: true })
  const write = async (target: FileSystemDirectoryHandle, name: string, data: string | Uint8Array, offset?: number) => {
    const file = await target.getFileHandle(name, { create: true })
    const stream = await file.createWritable({ keepExistingData: offset !== undefined })
    try {
      if (offset !== undefined) await stream.seek(offset)
      await stream.write(typeof data === 'string' ? data : new Uint8Array(data))
      await stream.close()
    } catch (error) { await stream.abort().catch(() => {}); throw error }
  }
  async function verify(envelope: MigrationEnvelope) {
    const saved = JSON.parse(await (await (await backup.getFileHandle('manifest.json')).getFile()).text()) as MigrationEnvelope
    if (JSON.stringify(saved) !== JSON.stringify(envelope)) throw new Error(tPlatformRuntime('mcManifestMismatch'))
    for (const record of envelope.records) {
      const value: unknown = JSON.parse(await (await (await records.getFileHandle(`${record.id}.json`)).getFile()).text())
      if (await migrationFingerprint(value) !== record.sha256) throw new Error(tPlatformRuntime('mcRecordMismatch'))
    }
    for (const entry of envelope.media) {
      const file = await (await media.getFileHandle(await migrationFingerprint(entry.alias))).getFile()
      const hash = await migrationSha(new Uint8Array(await file.arrayBuffer()))
      if (file.size !== entry.bytes || hash !== entry.sha256) throw new Error(tPlatformRuntime('mcMediaMismatch'))
    }
  }
  return {
    backupName: backup.name,
    readRecord: async id => JSON.parse(await (await (await records.getFileHandle(`${id}.json`)).getFile()).text()) as MigrationRecord,
    readMedia: async (alias, offset) => new Uint8Array(await (await (await media.getFileHandle(await migrationFingerprint(alias))).getFile()).slice(offset, offset + 1024 * 1024).arrayBuffer()),
    record: (id, record) => write(records, `${id}.json`, JSON.stringify(record)),
    media: async (alias, offset, bytes) => write(media, await migrationFingerprint(alias), bytes, offset),
    manifest: envelope => write(backup, 'manifest.json', JSON.stringify(envelope)),
    verify,
  }
}

async function readMigrationDirectoryBackup(directory: FileSystemDirectoryHandle) {
  const envelope = JSON.parse(await (await (await directory.getFileHandle('manifest.json')).getFile()).text()) as MigrationEnvelope
  const records = await directory.getDirectoryHandle('records'), media = await directory.getDirectoryHandle('media')
  return {
    envelope,
    async readRecord(id: string) {
      if (!envelope.records.some(record => record.id === id)) throw new Error(tPlatformRuntime('mcRecordMissing'))
      return JSON.parse(await (await (await records.getFileHandle(`${id}.json`)).getFile()).text()) as MigrationRecord
    },
    async readMedia(alias: string, offset: number) {
      if (!envelope.media.some(entry => entry.alias === alias)) throw new Error(tPlatformRuntime('mcMediaMissing'))
      const file = await (await media.getFileHandle(await migrationFingerprint(alias))).getFile()
      return new Uint8Array(await file.slice(offset, offset + 1024 * 1024).arrayBuffer())
    },
  }
}

async function exportMigrationSource(options: {
  sourceProfileId: string; expectedOrigin: string; sink: MigrationSink; signal?: AbortSignal
  target?: MigrationEnvelope['target']
  migrateCredential?: (reference: string, secret: string) => Promise<boolean>
  consume: (envelope: MigrationEnvelope) => Promise<void>
}): Promise<void> {
  if (!options.sourceProfileId || location.origin !== options.expectedOrigin) throw new Error(tPlatformRuntime('mcSourceMismatch'))
  return freezeMigrationSource(async snapshot => {
    const source: MigrationIdentity = { sourceProfileId: options.sourceProfileId, origin: location.origin, windowIds: snapshot.windowIds }
    const records: MigrationRecordManifest[] = [], media: MigrationEnvelope['media'] = [], blockers: string[] = []
    const references: string[] = []
    async function append(record: MigrationRecord) {
      options.signal?.throwIfAborted()
      const id = await migrationFingerprint([record.source, record.windowId || '', record.key, record.index ?? null])
      const secretPaths = credentialFields(record.value)
      if (record.domain === 'credential' || secretPaths.length) {
        blockers.push(`credential:${id}`)
        return
      }
      if (record.domain === 'unknown') blockers.push(`unknown:${id}`)
      if (record.domain === 'transient') return
      const { value: _value, ...fields } = record
      records.push({ ...fields, id, sha256: await migrationFingerprint(record), bytes: new TextEncoder().encode(JSON.stringify(record)).length })
      await options.sink.record(id, record)
    }
    let cursor: string | undefined
    do {
      const page = await kvPage(cursor)
      for (const entry of page.entries) {
        const domain = classifyMigrationKey('kv', entry.key)
        if (Array.isArray(entry.value) && entry.value.length) {
          for (let index = 0; index < entry.value.length; index++) await append({ source: 'kv', key: entry.key, index, domain, value: entry.value[index] })
        } else await append({ source: 'kv', key: entry.key, domain, value: entry.value })
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    const { visitStudioMigrationRows } = await import('./studioProjectRepository')
    const studioKeys = { studioProjects: 'huiyu:studio:projects', studioAssets: 'huiyu:studio:assets',
      studioVersions: 'huiyu:studio:versions', studioShots: 'huiyu:studio:shots' } as const
    await visitStudioMigrationRows((store, value, index) => append({ source: 'kv', key: studioKeys[store], index, domain: 'studio', value }))
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)!
      const raw = localStorage.getItem(key)!
      const parsed = parseMigrationValue(raw)
      const fields = credentialFields(parsed)
      if (fields.length) {
        const body = parsed as Record<string, unknown>
        const known = key === 'aics_chat_v1' ? ['settings.apiKey', 'apiKey', 'api.apiKey'] : []
        const draft = key === 'aics_chat_api_drafts'
        let valid = Boolean(options.migrateCredential)
        for (const field of fields) {
          const parts = field.split('.')
          const owner = parts.slice(0, -1).reduce<unknown>((current, part) => current && typeof current === 'object' ? (current as Record<string, unknown>)[part] : null, body) as Record<string, unknown>
          if (!known.includes(field) && !(draft && parts.length === 2 && parts[1] === 'apiKey')) { valid = false; break }
          const settings = body.settings as Record<string, unknown> | undefined
          const endpoint = String(owner.apiBaseUrl || owner.baseUrl || settings?.apiBaseUrl || '')
          let reference = endpoint
          try { const url = new URL(endpoint); if (draft) { url.hash = `huiyu-api-draft-${parts[0]}`; reference = url.href } } catch { valid = false; break }
          if (!await options.migrateCredential?.(reference, String(owner[parts.at(-1)!]))) { valid = false; break }
          references.push(reference)
          owner[parts.at(-1)!] = ''
        }
        if (!valid) { blockers.push(`credential:${await migrationFingerprint(['local', key])}`); continue }
        await append({ source: 'local', key, domain: classifyMigrationKey('local', key), value: JSON.stringify(parsed) })
      } else await append({ source: 'local', key, domain: classifyMigrationKey('local', key), value: raw })
    }
    for (const [windowId, values] of Object.entries(snapshot.sessions)) {
      for (const [key, value] of Object.entries(values)) {
        if (credentialFields(parseMigrationValue(value)).length) { blockers.push(`credential:${await migrationFingerprint(['session', key])}`); continue }
        await append({ source: 'session', key, windowId, domain: classifyMigrationKey('session', key), value })
      }
    }
    cursor = undefined
    do {
      const page = await imgPage(cursor, 20, true)
      for (const entry of page.entries) {
        options.signal?.throwIfAborted()
        if (!(entry.blob instanceof Blob) || entry.blob.size <= 0) { blockers.push(`media:${entry.id}`); continue }
        const bytes = new Uint8Array(await entry.blob.arrayBuffer())
        const { blob: _blob, ...metadata } = entry
        if (credentialFields(metadata).length) { blockers.push(`credential:${await migrationFingerprint(['media', entry.id])}`); continue }
        media.push({ alias: entry.id, sha256: await migrationSha(bytes), bytes: bytes.length, mime: entry.type || entry.blob.type,
          metadata, derived: entry.id.startsWith('thumb:') })
        for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
          options.signal?.throwIfAborted()
          await options.sink.media(entry.id, offset, bytes.subarray(offset, offset + 1024 * 1024))
        }
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    const credentials = { references, verified: !blockers.some(item => item.startsWith('credential:')) }
    const unsigned = { format: 'huiyu-migration' as const, version: 1 as const, migrationId: crypto.randomUUID(), source,
      ...(options.target ? { target: options.target } : {}), createdAt: Date.now(), records, media, blockers, credentials }
    const envelope: MigrationEnvelope = { ...unsigned, fingerprint: await migrationFingerprint(unsigned) }
    await options.sink.manifest(envelope)
    await options.sink.verify(envelope)
    await options.consume(envelope)
  }, options.signal)
}

async function importMigrationBackup(envelope: MigrationEnvelope, reader: MigrationBackupReader, candidate: MigrationCandidatePort,
  options: { signal?: AbortSignal; onProgress?: (phase: 'import' | 'verify', completed: number, total: number) => void } = {}): Promise<MigrationStatus> {
  const { fingerprint, ...unsigned } = envelope
  if (await migrationFingerprint(unsigned) !== fingerprint || envelope.blockers.length) throw new Error(tPlatformRuntime('mcFingerprintMismatch'))
  const migrationId = envelope.migrationId
  const request = <T>(command: Record<string, unknown>) => candidate.request<T>(command, options.signal)
  const started = await request<MigrationStatus>({ kind: 'migration.begin', operationId: `${migrationId}:begin`, envelope })
  if (started.state === 'verified' || started.state === 'activated') return started
  const total = envelope.records.length + envelope.media.length
  let completed = 0
  for (const record of envelope.records) {
    const value = await reader.readRecord(record.id)
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    if (bytes.length > 512 * 1024) {
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        await request({ kind: 'migration.recordChunk', operationId: `${migrationId}:record:${record.id}:${offset}`, migrationId,
          itemId: record.id, offset, data: bytes.subarray(offset, offset + 1024 * 1024) })
      }
    } else await request({ kind: 'migration.record', operationId: `${migrationId}:record:${record.id}`, migrationId, itemId: record.id, record: value })
    options.onProgress?.('import', ++completed, total)
  }
  for (const media of envelope.media) {
    for (let offset = 0; offset < media.bytes; offset += 1024 * 1024) {
      const data = await reader.readMedia(media.alias, offset)
      await request({ kind: 'migration.media', operationId: `${migrationId}:media:${media.sha256}:${offset}`, migrationId, alias: media.alias, offset, data })
    }
    options.onProgress?.('import', ++completed, total)
  }
  options.onProgress?.('verify', completed, total)
  return request<MigrationStatus>({ kind: 'migration.verify', operationId: `${migrationId}:verify`, migrationId })
}

/** Loaded only for an explicit migration/export. All browser identity and native
 * marker operations belong to the source captured before this module loaded. */
export async function freezeMigrationWindows<T>(work: (snapshot: MigrationSourceSnapshot) => Promise<T>, source: Readonly<{
  windowId: string; channel: BroadcastChannel
  prepare(requestId: string): Promise<void>; seal(requestId: string): boolean; release(requestId: string): void
  isBusy(): boolean; sessionSnapshot(): Record<string, string>
  mark(requestId: string): void; clear(requestId: string): void
}>, signal?: AbortSignal): Promise<T> {
  return navigator.locks.request('huiyu:migration:coordinator', { ifAvailable: true }, async lock => {
    if (!lock) throw new Error(tPlatformRuntime('mcOtherWindowMigrating'))
    if (migrationRecoveryPending()) throw new Error(tPlatformRuntime('mcPrevActivationPending'))
    return freeze()
  })
  async function freeze(): Promise<T> {
    const requestId = crypto.randomUUID()
    const held = await navigator.locks.query()
    const expected = new Set([...(held.held || []), ...(held.pending || [])].map(item => item.name || '').filter(name => name.startsWith(WINDOW_LOCK)).map(name => name.slice(WINDOW_LOCK.length)))
    expected.add(source.windowId)
    source.mark(requestId)
    try {
      await new Promise<void>((resolve, reject) => {
        const prepared = new Set<string>()
        let settled = false
        const timeout = setTimeout(() => finish(new Error(tPlatformRuntime('mcWindowUnsavedDraft'))), 6000)
        const abort = () => finish(signal?.reason || new Error(tPlatformRuntime('mcCancelled')))
        const onMessage = (event: MessageEvent<MigrationSourcePreparedAck>) => {
          const ack = event.data
          if (ack.type !== 'prepared' || ack.requestId !== requestId || !expected.has(ack.windowId)) return
          if (ack.ok !== true) { finish(new Error(tPlatformRuntime('mcWindowBusyOrUnsaved'))); return }
          prepared.add(ack.windowId)
          if (prepared.size === expected.size) finish()
        }
        function finish(error?: unknown) {
          if (settled) return
          settled = true; clearTimeout(timeout); source.channel.removeEventListener('message', onMessage); signal?.removeEventListener('abort', abort)
          if (error) reject(error); else resolve()
        }
        source.channel.addEventListener('message', onMessage); signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) { abort(); return }
        source.channel.postMessage({ type: 'prepare', requestId })
        void source.prepare(requestId).then(() => {
          prepared.add(source.windowId)
          if (prepared.size === expected.size) finish()
        }, finish)
      })
      return await navigator.locks.request('huiyu-artwork-library', { signal }, () =>
        navigator.locks.request('aics_chat_archive_v1', { signal }, () =>
          navigator.locks.request(WRITE_LOCK, { mode: 'exclusive', signal }, snapshot)))
    } finally {
      source.clear(requestId)
      source.release(requestId)
      source.channel.postMessage({ type: 'release', requestId })
    }
    async function snapshot(): Promise<T> {
      if (!source.seal(requestId)) throw new Error(tPlatformRuntime('mcCurrentUnsaved'))
      assertMigrationArtworkSourcesReady()
      if (source.isBusy()) throw new Error(tPlatformRuntime('mcPendingTasks'))
      const sessions: MigrationSourceSnapshot['sessions'] = { [source.windowId]: source.sessionSnapshot() }
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => finish(new Error(tPlatformRuntime('mcWindowUnack'))), 5000)
        const abort = () => finish(signal?.reason || new Error(tPlatformRuntime('mcCancelled')))
        const onMessage = (event: MessageEvent<MigrationSourceAck>) => {
          const ack = event.data
          if (ack.type !== 'ack' || ack.requestId !== requestId || !expected.has(ack.windowId)) return
          if (ack.prepared !== true) { finish(new Error(tPlatformRuntime('mcOtherUnsavedDraft'))); return }
          if (typeof ack.pendingArtwork !== 'boolean') { finish(new Error(tPlatformRuntime('mcOtherUnsettledResult'))); return }
          if (ack.pendingArtwork) { finish(new Error(tPlatformRuntime('mcOtherPendingTasks'))); return }
          if (ack.busy) { finish(new Error(tPlatformRuntime('mcOtherRunningTasks'))); return }
          sessions[ack.windowId] = ack.session
          if (Object.keys(sessions).length === expected.size) finish()
        }
        function finish(error?: unknown) {
          clearTimeout(timeout); source.channel.removeEventListener('message', onMessage); signal?.removeEventListener('abort', abort)
          if (error) reject(error); else resolve()
        }
        source.channel.addEventListener('message', onMessage)
        signal?.addEventListener('abort', abort, { once: true })
        source.channel.postMessage({ type: 'freeze', requestId })
        if (expected.size === 1) finish()
      })
      const now = await navigator.locks.query()
      const live = [...(now.held || []), ...(now.pending || [])].map(item => item.name || '').filter(name => name.startsWith(WINDOW_LOCK)).map(name => name.slice(WINDOW_LOCK.length))
      if (live.some(id => !expected.has(id))) throw new Error(tPlatformRuntime('mcNewWindowOpened'))
      signal?.throwIfAborted()
      return work({ windowIds: [...expected].sort(), sessions })
    }
  }
}

export async function migrateProfileToCandidate(options: {
  sourceProfileId: string
  expectedOrigin: string
  backupDirectory: FileSystemDirectoryHandle
  prepareCandidate: (selection: MigrationCandidateSelection) => Promise<MigrationCandidatePort & { workspaceId: string }>
  signal?: AbortSignal
  migrateCredential?: (reference: string, secret: string) => Promise<boolean>
  activate?: (verified: MigrationStatus) => Promise<void>
  onProgress?: (phase: 'export' | 'import' | 'verify', completed: number, total: number) => void
  resume?: boolean
}): Promise<{ backupName: string }> {
  if (options.resume) return resumeProfileMigration(options)
  options.signal?.throwIfAborted()
  assertMigrationArtworkSourcesReady()
  const { prepareLegacyStudioMigration } = await import('./legacyStudioClips')
  await prepareLegacyStudioMigration(options.sourceProfileId, options.expectedOrigin, options.signal)
  const candidate = await freezeMigrationSource(async () => {
    assertMigrationArtworkSourcesReady()
    return options.prepareCandidate({ mode: 'new' })
  }, options.signal)
  options.signal?.throwIfAborted()
  const sink = await createMigrationDirectoryBackup(options.backupDirectory)
  await exportMigrationSource({ sourceProfileId: options.sourceProfileId, expectedOrigin: options.expectedOrigin,
    signal: options.signal, sink, target: { workspaceId: candidate.workspaceId }, migrateCredential: options.migrateCredential,
    consume: async envelope => {
      if (envelope.blockers.length) throw new Error(tPlatformRuntime('mcUnclassifiedSource'))
      const status = await importMigrationBackup(envelope, sink, candidate, options)
      if (status.state !== 'verified' || status.blockers.length) throw new Error(tPlatformRuntime('mcVerifyFailed'))
      options.signal?.throwIfAborted()
      await options.activate?.(status)
    },
  })
  return { backupName: sink.backupName }
}

async function resumeProfileMigration(options: Parameters<typeof migrateProfileToCandidate>[0]) {
  const reader = await readMigrationDirectoryBackup(options.backupDirectory)
  const { fingerprint, ...unsigned } = reader.envelope
  if (await migrationFingerprint(unsigned) !== fingerprint || reader.envelope.blockers.length) throw new Error(tPlatformRuntime('mcFingerprintMismatch'))
  const sourceSnapshot = ({ source, records, media, credentials }: MigrationEnvelope) => ({ source, records, media, credentials })
  await exportMigrationSource({ sourceProfileId: options.sourceProfileId, expectedOrigin: options.expectedOrigin,
    signal: options.signal, migrateCredential: options.migrateCredential,
    sink: { record: async () => {}, media: async () => {}, manifest: async () => {}, verify: async () => {} },
    consume: async current => {
      if (current.blockers.length || await migrationFingerprint(sourceSnapshot(current)) !== await migrationFingerprint(sourceSnapshot(reader.envelope))) {
        throw new Error(tPlatformRuntime('mcSourceChangedNewCandidate'))
      }
      options.signal?.throwIfAborted()
      assertMigrationArtworkSourcesReady()
      const candidate = await options.prepareCandidate({ mode: 'resume', workspaceId: reader.envelope.target?.workspaceId,
        migrationId: reader.envelope.migrationId, expectedFingerprint: reader.envelope.fingerprint })
      const status = await importMigrationBackup(reader.envelope, reader, candidate, options)
      if (status.state !== 'verified' || status.blockers.length) throw new Error(tPlatformRuntime('mcCopyIntegrityFailed'))
      options.signal?.throwIfAborted()
      await options.activate?.(status)
    },
  })
  return { backupName: options.backupDirectory.name }
}
