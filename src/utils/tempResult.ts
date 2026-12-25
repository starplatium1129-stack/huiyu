import { profileDraftStorage as sessionStorage, profileRuntimeActive, writeProfileDraft } from '../platform/web/profileStorage.ts'
import { TEMP_RESULT_KEY } from '@/utils/storageKeys'
import type { AnimaJobMetadata, AnimaResultContext } from '@/types/anima'
import type { DrawEngine } from '@/storage/settingsRepository'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

/**
 * 未入册临时成片记录（2026-09-06 体验报告 F2）。
 *
 * 每次直出成功将 blob 写入本地图片存储，sessionStorage 只存指针与参数快照；
 * 入册成功或用户显式丢弃时清除；新成片替换旧记录并回收旧 blob。
 */

type TempResultContext = AnimaResultContext
export type TempResultOwner = { kind: 'web'; origin: string; sourceProfileId?: string } | { kind: 'workspace'; workspaceId: string; principalId: string }

export interface TempResultRecord {
  /** 本地图片 id（blob 本体所在）。 */
  imageId: string
  engine: DrawEngine
  prompt: string
  negative: string
  seed: number | null
  size: string
  /** Anima/Krea 完整任务元数据（恢复时重建会话结果用）。 */
  animaMetadata?: AnimaJobMetadata | null
  /** F3 冻结上下文：出图时的角色/服装/蓝图/场景/故事。 */
  context?: TempResultContext | null
  savedAt: number
  owner?: TempResultOwner
}

function isRecord(value: unknown): value is TempResultRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<TempResultRecord>
  return typeof record.imageId === 'string' && record.imageId.length > 0
    && ['sd', 'anima', 'krea2'].includes(String(record.engine))
}

export function tempResultOwner(): TempResultOwner {
  const state = getDesktopRuntime(), workspace = state.bootstrap?.runtime?.workspace
  if (profileRuntimeActive() || workspace?.domains.includes('artwork')) {
    if (state.connection !== 'ready' || !profileRuntimeActive() || !workspace?.workspaceId || !workspace.principalId
      || !['artwork', 'draft'].every(domain => workspace.domains.includes(domain as 'artwork' | 'draft'))) throw new Error(tUtilsDrawing('tempIdentityUnconfirmed'))
    return { kind: 'workspace', workspaceId: workspace.workspaceId, principalId: workspace.principalId }
  }
  return { kind: 'web', origin: location.origin, sourceProfileId: state.bootstrap?.sourceProfileId }
}

const ownerKey = (owner: TempResultOwner) => JSON.stringify(owner.kind === 'workspace'
  ? [owner.kind, owner.workspaceId, owner.principalId] : [owner.kind, owner.origin, owner.sourceProfileId ?? ''])

export function sameTempResultOwner(owner: TempResultOwner): boolean {
  try { return ownerKey(owner) === ownerKey(tempResultOwner()) } catch { return false }
}

/** 读取未入册临时记录，保留无法识别的旧字段。 */
export function readTempResult(): TempResultRecord | null {
  try {
    const raw = sessionStorage.getItem(TEMP_RESULT_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) throw new Error(tUtilsDrawing('tempFormatInvalid'))
    return parsed
  } catch (error) {
    throw error instanceof Error ? error : new Error(tUtilsDrawing('tempReadFailed'))
  }
}

export async function writeTempResultDurable(record: TempResultRecord): Promise<void> {
  const value = JSON.stringify(record)
  if (profileRuntimeActive() && new TextEncoder().encode(value).byteLength > 2 * 1024 * 1024 - 8192) {
    throw new Error(tUtilsDrawing('tempWriteFailed'))
  }
  await writeProfileDraft(TEMP_RESULT_KEY, value)
}

export async function clearTempResult(): Promise<void> {
  await writeProfileDraft(TEMP_RESULT_KEY, null)
}
