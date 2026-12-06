import type { Component } from 'vue'
import { loadAsyncPanel, prefetchAsyncPanel } from '@/utils/asyncPanelCache'

let drawingResourcePrefetch: Promise<void> | null = null

const importPromptDrawingWorkspace = () => import('@/components/director/PromptDrawingWorkspace.vue')
const importDirectorStagePanel = () => import('@/components/director/DirectorStagePanel.vue')
const importDirectorCharacterPanel = () => import('@/components/director/DirectorCharacterPanel.vue')
const importInspectorRender = () => import('@/components/director/PromptInspectorRender.vue')
const importInspectorStyle = () => import('@/components/director/PromptInspectorStyle.vue')
const importPromptDraftNotice = () => import('@/components/director/PromptDraftNotice.vue')

/** Share the drawing route's primary import between intent prefetch and the
 * mounted shell. A rejected transfer can be retried by AsyncPanel. */
export function loadPromptDrawingWorkspace(): Promise<{ default: Component }> {
  return loadAsyncPanel(importPromptDrawingWorkspace, 'director:workspace')
}

export function loadDirectorStagePanel() {
  return loadAsyncPanel(importDirectorStagePanel, 'director:stage')
}

export function loadDirectorCharacterPanel(): Promise<{ default: Component }> {
  return loadAsyncPanel(importDirectorCharacterPanel, 'director:character')
}

export function loadDirectorInspectorRender(): Promise<{ default: Component }> {
  return loadAsyncPanel(importInspectorRender, 'director:render')
}

export function loadPromptInspectorStyle() {
  return loadAsyncPanel(importInspectorStyle, 'director:style')
}

export function loadPromptDraftNotice() {
  return loadAsyncPanel(importPromptDraftNotice, 'director:draft-notice')
}

/** Prewarm all primary drawing workspace chunks in one parallel wave (no catalog fetch). */
export function prefetchDrawingChunks(): void {
  prefetchAsyncPanel(importPromptDrawingWorkspace, 'director:workspace')
  prefetchAsyncPanel(importDirectorStagePanel, 'director:stage')
  prefetchAsyncPanel(importDirectorCharacterPanel, 'director:character')
  prefetchAsyncPanel(importInspectorRender, 'director:render')
  prefetchAsyncPanel(importInspectorStyle, 'director:style')
  prefetchAsyncPanel(importPromptDraftNotice, 'director:draft-notice')
}

/** Warm nested primary AsyncPanel chunks associated with a route (pure JS/CSS modules). */
export function prefetchRouteSubchunks(path: string): void {
  const clean = path.split(/[?#]/, 1)[0] || '/'
  if (clean === '/prompt-builder' || clean === '/qwen-studio' || clean === '/moss-studio') {
    prefetchDrawingChunks()
  }
}

/** Share the store-owned catalog reads between navigation intent and route entry. */
export function prefetchDrawingResources(): void {
  if (drawingResourcePrefetch) return
  const current = import('@/stores/sceneStore').then(async ({ useSceneStore }) => {
    const store = useSceneStore()
    await store.loadDrawingCatalog()
  })
  drawingResourcePrefetch = current
  void current.catch(error => {
    console.warn('[route-prefetch] /prompt-builder', error)
  }).finally(() => {
    if (drawingResourcePrefetch === current) drawingResourcePrefetch = null
  })
}
