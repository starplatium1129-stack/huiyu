import { isRecord as isObject } from '../utils/dataRecords.ts'
import { ApiClientError, apiClient, isApiSuccess, type ApiResponseObject } from './client.ts'
import type {
  MaintenanceBuildWebResult,
  HomeHeroCharacter,
  HomeHeroManifestResult,
  HomeHeroSaveResult,
  MaintenanceFailure,
  ShowcaseSaveResult,
} from '../types/api.ts'

const MAINTENANCE_QUERY_MS = 10_000
const MAINTENANCE_UPLOAD_MS = 120_000

export interface MaintenanceCallOptions {
  signal?: AbortSignal
}

export interface SaveShowcasePayload {
  id: string
  image: string
  thumbnail: string
}

export interface BackupEntry {
  id: string
  label: string
  createdAt: string
  fileCount: number
}

export interface BackupListResult {
  ok: true
  entries: BackupEntry[]
}

export interface MaintenanceApi {
  buildWeb(options?: MaintenanceCallOptions): Promise<MaintenanceBuildWebResult>
  saveShowcase(payload: SaveShowcasePayload, options?: MaintenanceCallOptions): Promise<ShowcaseSaveResult>
  getHomeHero(options?: MaintenanceCallOptions): Promise<HomeHeroManifestResult>
  resetHomeHero(character: HomeHeroCharacter, options?: MaintenanceCallOptions): Promise<HomeHeroSaveResult>
  saveHomeHero(character: HomeHeroCharacter, image: string, options?: MaintenanceCallOptions): Promise<HomeHeroSaveResult>
  listBackups(options?: MaintenanceCallOptions): Promise<BackupListResult>
}

function isHomeHeroManifest(value: ApiResponseObject): boolean {
  return value.ok === true
    && typeof value.version === 'number'
    && isObject(value.entries)
    && Object.entries(value.entries).every(([id, entry]) =>
      (id === 'nene' || id === 'natsume') && isObject(entry)
      && typeof entry.image === 'string'
      && new RegExp(`^/scene-showcase/home/${id}\\.jpg(?:\\?v=[^#]*)?$`).test(entry.image)
      && (entry.updatedAt === null || (typeof entry.updatedAt === 'string' && Number.isFinite(Date.parse(entry.updatedAt))))
      && (entry.source === undefined || entry.source === 'upload'))
}

function isBackupList(value: ApiResponseObject): boolean {
  return value.ok === true && Array.isArray(value.entries)
}

export function maintenanceFailure(error: unknown): MaintenanceFailure | null {
  if (!(error instanceof ApiClientError) || !error.responseBody || error.responseBody.ok !== false) return null
  return error.responseBody as unknown as MaintenanceFailure
}

function maintenanceRead<T extends object>(path: string, options: MaintenanceCallOptions, validate: (value: ApiResponseObject) => boolean): Promise<T> {
  return apiClient.request<T>('/api/maintenance/' + path, { cache: 'no-store', signal: options.signal, timeoutMs: MAINTENANCE_QUERY_MS, validate })
}

function maintenanceWrite<T extends object>(path: string, body: unknown, options: MaintenanceCallOptions): Promise<T> {
  return apiClient.request<T>('/api/maintenance/' + path, {
    method: 'POST', cache: 'no-store', body, signal: options.signal, timeoutMs: MAINTENANCE_UPLOAD_MS, validate: isApiSuccess,
  })
}

export const maintenanceApi: MaintenanceApi = {
  buildWeb: (options = {}) => maintenanceWrite('build-web', undefined, options),
  saveShowcase: (payload, options = {}) => maintenanceWrite('showcase', payload, options),
  getHomeHero: (options = {}) => maintenanceRead('home-hero', options, isHomeHeroManifest),
  resetHomeHero: (character, options = {}) => maintenanceWrite('home-hero', { character, action: 'reset' }, options),
  saveHomeHero: (character, image, options = {}) => maintenanceWrite('home-hero', { character, image }, options),
  listBackups: (options = {}) => maintenanceRead('backups', options, isBackupList),
}
