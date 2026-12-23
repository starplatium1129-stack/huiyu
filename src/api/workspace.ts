import { desktopRuntimeIdentity, desktopRuntimeFetch, getDesktopRuntime } from '@/platform/desktop/runtime'
import { apiErrorsText } from '@/i18n/apiErrors'
import { publishProfileChange } from '@/platform/desktop/profileChanges'
import { abortableTask } from '@/utils/abortableTask'
import type { WorkspaceJobProgress } from './workspaceJobs'
export type { WorkspaceJobProgress } from './workspaceJobs'

/** A parsed HTTP rejection, distinct from a lost response or invalid envelope. */
export class WorkspaceRequestError extends Error {
  constructor(message: string, readonly code: unknown, readonly operationId: unknown, readonly status: number) {
    super(message)
    this.name = 'WorkspaceRequestError'
  }
}

const encode = (value: unknown) => encodeURIComponent(String(value))
function resource(command: Record<string, unknown>): [string, string] {
  const id = encode(command.id), operation = encode(command.operationId)
  const entity = `/artworks/${id}?idType=${typeof command.id}`
  const migration = `/migrations/${encode(command.migrationId)}`
  switch (command.kind) {
    case 'status': return ['GET', '/status']
    case 'studio.list': return ['GET', '/studio/projects']
    case 'studio.get': return ['GET', '/studio/projects/' + id]
    case 'studio.write': return ['POST', '/studio/changes']
    case 'listArtworks': return ['GET', '/artworks?' + new URLSearchParams(Object.entries(command).filter(([key, value]) => key !== 'kind' && value !== undefined).map(([key, value]) => [key, String(value)]))]
    case 'searchArtworks': return ['GET', '/artwork-search?' + new URLSearchParams({ terms: JSON.stringify(command.terms), ...(command.cursor === undefined ? {} : { cursor: String(command.cursor) }) })]
    case 'readArtworkRecentIndex': {
      const query = new URLSearchParams()
      if (command.candidateLimit !== undefined) query.set('candidateLimit', String(command.candidateLimit))
      if (command.projection !== undefined) query.set('projection', String(command.projection))
      return ['GET', '/artwork-recent-index' + (query.size ? '?' + query : '')]
    }
    case 'readGalleryPage': return ['POST', '/gallery/query']
    case 'readGalleryCatalog': return ['GET', '/gallery/catalog' + (command.projection ? '?projection=' + encode(command.projection) : '')]
    case 'readArtworkExportPage': return ['GET', '/artwork-export?' + new URLSearchParams(Object.entries(command).filter(([key,value]) => key !== 'kind' && value !== undefined).map(([key,value]) => [key,String(value)]))]
    case 'getArtwork': return ['GET', entity]
    case 'getArtworks': return ['POST', '/artworks/lookup']
    case 'listProjects': return ['GET', '/projects']
    case 'getOperation': return ['GET', `/operations/${operation}`]
    case 'jobStatus': return ['GET', `/operations/${operation}/progress`]
    case 'jobCancel': return ['POST', `/operations/${operation}/cancel`]
    case 'prepareSave': return ['POST', `/artwork-saves/${operation}`]
    case 'uploadChunk': return ['PUT', `/artwork-saves/${operation}/chunks`]
    case 'commitSave': return ['POST', `/artwork-saves/${operation}/commit`]
    case 'abortSave': return ['POST', `/artwork-saves/${operation}/abort`]
    case 'appendArtwork': return ['POST', '/artworks']
    case 'organizeArtworks': return ['POST', '/artworks/organize']
    case 'undoArtworkOrganization': return ['POST', '/artworks/organization-undo']
    case 'patchArtwork': return ['PATCH', entity]
    case 'softDeleteArtwork': return ['DELETE', entity]
    case 'softDeleteArtworks': return ['POST', '/artworks/trash-batch']
    case 'restoreArtwork': return ['POST', `/artworks/${id}/restore?idType=${typeof command.id}`]
    case 'restoreArtworks': return ['POST', '/artworks/restore-batch']
    case 'saveProject': return ['POST', '/projects']
    case 'deleteSmartAlbum': return ['DELETE', `/projects/${id}/smart?idType=${typeof command.id}`]
    case 'purgeExpiredTrash': return ['POST', '/trash/purge']
    case 'purgeTrash': return ['POST', '/trash/purge-selected']
    case 'collectGarbage': return ['POST', '/media/collect']
    case 'prepareMedia': return ['POST', `/media-uploads/${operation}`]
    case 'uploadMediaChunk': return ['PUT', `/media-uploads/${operation}/chunks`]
    case 'commitMedia': return ['POST', `/media-uploads/${operation}/commit`]
    case 'releaseMedia': return ['DELETE', `/media/${encode(command.alias)}`]
    case 'countMedia': return ['GET', '/media/count']
    case 'readThumbnail': return ['GET', `/media/${encode(command.alias)}/thumbnail` + (command.width === undefined ? '' : `?width=${encode(command.width)}`)]
    case 'backup': return ['POST', '/backups']
    case 'restoreBackup': return ['POST', `/backups/${encode(command.backupId)}/restore`]
    case 'migration.begin': return ['POST', '/migrations']
    case 'migration.status': return ['GET', migration]
    case 'migration.verify': return ['POST', `${migration}/verify`]
    case 'migration.record': return ['POST', `${migration}/records/${encode(command.itemId)}`]
    case 'migration.recordChunk': return ['PUT', `${migration}/records/${encode(command.itemId)}/chunks`]
    case 'migration.media': return ['PUT', `${migration}/media/${encode(command.alias)}/chunks`]
    case 'profile.readLegacy': return ['GET', command.scope === 'preferences-v1' ? '/profile/legacy?scope=preferences-v1' : '/profile/legacy']
    case 'profile.importLegacy': return ['POST', '/profile/legacy']
    case 'profile.readSettings': return ['GET', '/profile/settings' + (command.ifVersion === undefined ? '' : `?ifVersion=${encode(command.ifVersion)}`)]
    case 'profile.saveSetting': return ['PUT', '/profile/settings']
    case 'profile.readChat': {
      const query = new URLSearchParams()
      if (command.ifVersion !== undefined) query.set('ifVersion', String(command.ifVersion))
      if (command.ifArchiveVersion !== undefined) query.set('ifArchiveVersion', String(command.ifArchiveVersion))
      if (command.projection !== undefined) query.set('projection', String(command.projection))
      return ['GET', '/profile/chat' + (query.size ? `?${query}` : '')]
    }
    case 'profile.readChatArchive': return ['GET', '/profile/chat/archive' + (command.ifVersion === undefined ? '' : `?ifVersion=${encode(command.ifVersion)}`)]
    case 'profile.saveChatRecord': return ['PUT', '/profile/chat']
    case 'profile.archiveMissing': return ['POST', '/profile/chat/archive/chunks']
    case 'profile.archiveChunk': return ['PUT', `/profile/chat/archive/chunks/${encode(command.hash)}`]
    case 'profile.resetChat': return ['POST', '/profile/chat/reset']
    case 'profile.readDrafts': return ['GET', `/profile/drafts?windowId=${encode(command.windowId)}` + (command.ifVersion === undefined ? '' : `&ifVersion=${encode(command.ifVersion)}`)]
    case 'profile.saveDraft': return ['PUT', '/profile/drafts']
    default: throw new Error(apiErrorsText('workspaceOpUnsupported'))
  }
}
async function requestOnce<T>(command: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const runtime = getDesktopRuntime(), session = runtime.bootstrap?.runtime?.workspace
  if (runtime.connection !== 'ready' || !session) throw new Error(apiErrorsText('workspaceNotConnected'))
  const identity = desktopRuntimeIdentity(runtime.bootstrap)
  const [method, path] = resource(command)
  const deadline = AbortSignal.timeout(command.kind === 'restoreArtworks' ? 125_000 : 35_000)
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const checkSession = () => {
    requestSignal.throwIfAborted()
    if (getDesktopRuntime().connection !== 'ready' || desktopRuntimeIdentity() !== identity) throw new Error(apiErrorsText('workspaceConnChangedReload'))
  }
  requestSignal.throwIfAborted()
  if (method !== 'GET') command = structuredClone(command)
  const { path: target, ...payload } = method === 'GET' ? { path }
    : (await abortableTask(() => import('./workspacePayload'), requestSignal)).workspacePayload(command, session.workspaceId, path)
  checkSession()
  const response = await desktopRuntimeFetch('/api/workspace' + target, { method, signal: requestSignal,
    ...payload })
  const result = await response.json()
  checkSession()
  if (!response.ok) throw new WorkspaceRequestError(result.error || result.message || apiErrorsText('workspaceOpIncomplete'), result.code, command.operationId, response.status)
  if (result.workspaceId !== session.workspaceId || result.runtimeEpoch !== session.runtimeEpoch) throw new Error(apiErrorsText('workspaceConnChangedReload'))
  if (command.kind === 'profile.saveSetting') publishProfileChange('settings')
  else if (command.kind === 'profile.saveChatRecord') publishProfileChange('chat')
  else if (command.kind === 'profile.saveDraft') publishProfileChange('draft')
  else if (command.kind === 'profile.resetChat' || command.kind === 'profile.importLegacy' && result.result?.imported === true) publishProfileChange()
  return result.result as T
}

export async function workspaceRequest<T>(command: Record<string, unknown>, signal?: AbortSignal, onProgress?: (value: WorkspaceJobProgress) => void): Promise<T> {
  if (!['backup', 'restoreBackup', 'migration.verify'].includes(String(command.kind))) return requestOnce<T>(command, signal)
  return (await import('./workspaceJobs')).runWorkspaceJob<T>(requestOnce,command,signal,onProgress)
}
