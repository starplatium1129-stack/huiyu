import { computed, onMounted, onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import type { CompanionChatImage } from '@/types/companion'
import { confirmAction } from '@/composables/useConfirm'

export interface CompanionToolPermissions {
  enabled: boolean; readFiles: boolean; writeFiles: boolean; captureScreen: boolean; commands: boolean
}
const closed = (): CompanionToolPermissions => ({ enabled: false, readFiles: false, writeFiles: false, captureScreen: false, commands: false })
const permissions = shallowRef(closed()), error = shallowRef(''), saving = shallowRef(false)
let users = 0, channel: BroadcastChannel | undefined, stopIdentity: (() => void) | undefined
let request = 0, polling = false, reloadQueued = false

async function exchange(patch?: Partial<CompanionToolPermissions>, signal?: AbortSignal) {
  const owner = runtimeResourceIdentity(), sequence = ++request
  if (!isLocalStudioHost()) { permissions.value = closed(); return permissions.value }
  const response = await runtimeFetch('/api/desktop-tools/permissions', {
    method: patch ? 'PATCH' : 'GET', headers: patch ? { 'Content-Type': 'application/json' } : undefined,
    body: patch ? JSON.stringify(patch) : undefined, cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  const value = await response.json() as { ok?: boolean; permissions?: CompanionToolPermissions; output?: string }
  if (!response.ok || !value.ok || !value.permissions || Object.keys(closed()).some(key => typeof value.permissions?.[key as keyof CompanionToolPermissions] !== 'boolean'))
    throw new Error(value.output || '本机工具权限暂时无法读取，工具保持关闭。')
  if (owner !== runtimeResourceIdentity()) throw new Error('本机连接已变化，工具保持关闭。')
  if (sequence === request) { permissions.value = { ...value.permissions }; error.value = '' }
  return sequence === request ? { ...value.permissions } : { ...permissions.value }
}

export async function loadCompanionToolPermissions(signal?: AbortSignal) {
  try { return await exchange(undefined, signal) }
  catch (reason) { permissions.value = closed(); error.value = reason instanceof Error ? reason.message : '工具权限不可用'; throw reason }
}

export function companionToolAllowed(name: string, policy: CompanionToolPermissions) {
  return policy.enabled && (name === 'capture_screen' ? policy.captureScreen : name === 'write_file' ? policy.writeFiles
    : ['read_file', 'read_image', 'list_files'].includes(name) ? policy.readFiles : name === 'run_command' ? policy.commands : true)
}

async function update(key: keyof CompanionToolPermissions, enabled: boolean) {
  if (saving.value) return
  saving.value = true
  if (!enabled) permissions.value = { ...permissions.value, [key]: false }
  try { await exchange({ [key]: enabled }); channel?.postMessage('changed') }
  catch (reason) { permissions.value = closed(); error.value = reason instanceof Error ? reason.message : '工具权限未保存' }
  finally {
    saving.value = false
    if (reloadQueued) { reloadQueued = false; reload() }
  }
}

const reload = () => {
  if (!users) return
  if (saving.value) { reloadQueued = true; return }
  if (polling) { reloadQueued = true; return }
  polling = true
  void loadCompanionToolPermissions().catch(() => {}).finally(() => {
    polling = false
    if (reloadQueued) { reloadQueued = false; reload() }
  })
}

export function useCompanionToolPermissions() {
  let mounted = false
  onMounted(() => {
    mounted = true
    if (users++ === 0) {
      channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('huiyu-local-tool-permissions') : undefined
      if (channel) channel.onmessage = reload
      stopIdentity = watch(runtimeResourceIdentity, () => { permissions.value = closed(); reload() })
      reload()
    }
  })
  onScopeDispose(() => {
    if (mounted && --users === 0) { stopIdentity?.(); stopIdentity = undefined; channel?.close(); channel = undefined; reloadQueued = false }
  })
  return { permissions: readonly(permissions), error: readonly(error), saving: readonly(saving), update,
    companionTools: computed({ get: () => permissions.value.enabled, set: value => { void update('enabled', value) } }) }
}

export interface CompanionToolResult {
  ok: boolean
  output: string
  cancelled?: boolean
  imageDataUrl?: string
  image?: CompanionChatImage
  images?: CompanionChatImage[]
  drawingBatchId?: string
}

export async function executeCompanionTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, screenDestination?: string): Promise<CompanionToolResult> {
  if (name !== 'search_web' && !companionToolAllowed(name, await loadCompanionToolPermissions(signal))) {
    if (name === 'capture_screen') throw new Error('请到角色房间的「聊天设置 → 更多选项」，开启「房间工具」和「屏幕截图」。仍需逐次确认。')
    throw new Error('此项房间工具权限已关闭。')
  }
  let screenAuthorized = false
  if (name === 'capture_screen') {
    if (!screenDestination) throw new Error('无法确认截图将发送到哪个 API，已停止截图。')
    screenAuthorized = await confirmAction({ title: '允许看屏？', message: `发送给 ${screenDestination}\n仅截一次主屏幕，先遮住私人内容。`,
      confirmLabel: '截图并发送', cancelLabel: '拒绝', timeoutMs: 60_000, signal })
    if (!screenAuthorized) return { ok: false, cancelled: true, output: '用户拒绝本次截图与外发；不要重复请求。' }
    if (!companionToolAllowed(name, await loadCompanionToolPermissions(signal))) throw new Error('屏幕截图权限已关闭。')
  }
  signal?.throwIfAborted()
  // Bound the native operation separately from the time spent deciding.
  if (screenAuthorized) signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])])
  const response = await runtimeFetch(name === 'search_web' ? '/api/chat/search' : '/api/desktop-tools', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ name, args, ...(screenAuthorized ? { screenAuthorized: true } : {}) }),
  })
  const raw: unknown = await response.json()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('本机工具返回了无效响应。')
  const value = raw as Record<string, unknown>
  if (typeof value.ok !== 'boolean') throw new Error('本机工具返回了无效响应。')
  if (name !== 'search_web' && !companionToolAllowed(name, await loadCompanionToolPermissions(signal))) throw new Error('工具权限已关闭，返回内容不会继续发送给 API。')
  return {
    ok: response.ok && value.ok,
    output: typeof value.output === 'string' ? value.output : typeof value.error === 'string' ? value.error : '本机工具未返回详情。',
    ...(typeof value.imageDataUrl === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(value.imageDataUrl) ? { imageDataUrl: value.imageDataUrl } : {}),
  }
}
