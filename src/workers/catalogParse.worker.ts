import { applyUiLocale, preloadLocaleBook } from '../i18n/runtime.ts'
import { tShellUtils } from '../i18n/shellUtils.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'
import { requireDataCollection } from '../utils/dataRecords.ts'
import {
  parsePopularCharacters,
  parseSceneBlueprints,
  type PopularCharacter,
  type SceneBlueprint,
} from '../utils/popularContent.ts'

export type CatalogWorkerRequest =
  | { id: number; op: 'abort' }
  | { id: number; op: 'parse-text'; text: string }
  | { id: number; op: 'fetch-json'; url: string; cache?: RequestCache; priority?: 'high' | 'low' | 'auto' }
  | { id: number; op: 'fetch-blueprints-grouped'; url: string; cache?: RequestCache; locale?: string }
  | { id: number; op: 'group-blueprints'; raw?: unknown; text?: string; locale?: string }
  | { id: number; op: 'fetch-popular-characters'; url: string; priority?: 'high' | 'low' | 'auto'; locale?: string }
  | { id: number; op: 'parse-popular-characters'; raw?: unknown; text?: string; locale?: string }

export type CatalogWorkerResponse =
  | { id: number; ok: true; data: unknown }
  | { id: number; ok: false; status?: number; aborted?: boolean; message: string }

const inflight = new Map<number, AbortController>()

let activeLocale = 'zh-CN'

async function syncLocale(locale?: string): Promise<void> {
  const next = locale || 'zh-CN'
  if (next === activeLocale) return
  activeLocale = next
  applyUiLocale(next)
  if (next === 'zh-CN') return
  const target = next as 'en' | 'ja'
  await Promise.all([
    preloadLocaleBook(tShellUtils, target),
    preloadLocaleBook(tUtilsDrawing, target),
  ])
}

function groupBlueprints(raw: unknown): Map<string, SceneBlueprint[]> {
  const groups = new Map<string, SceneBlueprint[]>()
  for (const blueprint of parseSceneBlueprints(requireDataCollection(raw, 'blueprints'))) {
    const id = blueprint.characterId ?? ''
    let list = groups.get(id)
    if (!list) {
      list = []
      groups.set(id, list)
    }
    list.push(blueprint)
  }
  return groups
}

function normalizePopularCharacters(raw: unknown): PopularCharacter[] {
  return parsePopularCharacters(requireDataCollection(raw, 'characters'))
}

async function fetchRawJson(
  id: number,
  url: string,
  options: { cache?: RequestCache; priority?: 'high' | 'low' | 'auto' },
): Promise<{ ok: true; data: unknown } | { ok: false; status: number }> {
  const controller = new AbortController()
  inflight.set(id, controller)
  try {
    const init: RequestInit & { priority?: 'high' | 'low' | 'auto' } = { signal: controller.signal }
    if (options.cache) init.cache = options.cache
    if (options.priority) init.priority = options.priority
    const response = await fetch(url, init)
    if (!response.ok) return { ok: false, status: response.status }
    const data: unknown = await response.json()
    return { ok: true, data }
  } finally {
    if (inflight.get(id) === controller) inflight.delete(id)
  }
}

self.onmessage = async (event: MessageEvent<CatalogWorkerRequest>) => {
  const req = event.data
  if (!req) return
  if (req.op === 'abort') {
    inflight.get(req.id)?.abort()
    inflight.delete(req.id)
    return
  }
  const { id } = req
  try {
    if (req.op === 'parse-text') {
      const data: unknown = JSON.parse(req.text)
      self.postMessage({ id, ok: true, data } satisfies CatalogWorkerResponse)
      return
    }
    if (req.op === 'fetch-json') {
      const res = await fetchRawJson(id, req.url, { cache: req.cache, priority: req.priority })
      if (!res.ok) {
        self.postMessage({ id, ok: false, status: res.status, message: `HTTP ${res.status}` } satisfies CatalogWorkerResponse)
        return
      }
      self.postMessage({ id, ok: true, data: res.data } satisfies CatalogWorkerResponse)
      return
    }
    if (req.op === 'fetch-blueprints-grouped') {
      await syncLocale(req.locale)
      const res = await fetchRawJson(id, req.url, { cache: req.cache })
      if (!res.ok) {
        self.postMessage({ id, ok: false, status: res.status, message: `HTTP ${res.status}` } satisfies CatalogWorkerResponse)
        return
      }
      self.postMessage({ id, ok: true, data: groupBlueprints(res.data) } satisfies CatalogWorkerResponse)
      return
    }
    if (req.op === 'group-blueprints') {
      await syncLocale(req.locale)
      const raw: unknown = req.text !== undefined ? JSON.parse(req.text) : req.raw
      self.postMessage({ id, ok: true, data: groupBlueprints(raw) } satisfies CatalogWorkerResponse)
      return
    }
    if (req.op === 'fetch-popular-characters') {
      await syncLocale(req.locale)
      const res = await fetchRawJson(id, req.url, { priority: req.priority })
      if (!res.ok) {
        self.postMessage({ id, ok: false, status: res.status, message: `HTTP ${res.status}` } satisfies CatalogWorkerResponse)
        return
      }
      self.postMessage({ id, ok: true, data: normalizePopularCharacters(res.data) } satisfies CatalogWorkerResponse)
      return
    }
    if (req.op === 'parse-popular-characters') {
      await syncLocale(req.locale)
      const raw: unknown = req.text !== undefined ? JSON.parse(req.text) : req.raw
      self.postMessage({ id, ok: true, data: normalizePopularCharacters(raw) } satisfies CatalogWorkerResponse)
      return
    }
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === 'AbortError'
    self.postMessage({
      id,
      ok: false,
      aborted,
      message: error instanceof Error ? error.message : String(error),
    } satisfies CatalogWorkerResponse)
  }
}
