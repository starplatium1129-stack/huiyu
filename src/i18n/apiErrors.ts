import { watch } from 'vue'
import { createLocaleBook, preloadLocaleBook, uiLocale } from './runtime.ts'

const messages = {
  requestFailedStatus: "请求返回了失败状态",
  httpStatusFailed: "请求失败（HTTP {status}）",
  withDetail: "{primary}：{detail}",
  unknownEnglishError: "本地服务返回错误：{raw}",
  invalidResponseDetail: "服务器返回了无效响应：{detail}",
  bodyReadFailed: "响应正文未能完整读取",
  bodyEmpty: "响应正文为空",
  bodyInvalidJson: "响应正文不是完整、有效的 JSON",
  bodyTopLevelObject: "JSON 顶层必须是对象",
  bodyContractMismatch: "响应对象不符合预期格式",
  requestAborted: "请求已取消",
  networkFailed: "网络请求失败",
  requestTimeoutSeconds: "请求超时（{seconds} 秒）",
  bodySerializeFailed: "请求数据无法序列化",
  runtimeConnectionUpdated: "运行时连接已更新，请重新读取",
  noCrossWindowSave: "当前环境不支持跨窗口保存，请使用本机地址或 HTTPS，并更新浏览器后重试",
  otherWindowOrganizing: "其他窗口正在整理作品，请稍后重试",
  archiveUnverifiedStopCleanup: "无法读取聊天归档，已暂停清理",
  noCrossWindowCleanup: "当前环境不支持跨窗口清理，请使用本机地址或 HTTPS",
  otherWindowUsingGallery: "其他窗口正在使用图库，请先关闭其他窗口再清理",
  workspaceOpUnsupported: "不支持的工作区操作",
  workspaceNotConnected: "私人工作区尚未连接",
  workspaceConnChangedReload: "工作区连接已变化，请重新读取",
  workspaceOpIncomplete: "工作区操作未完成",
  searchResponseInvalid: "作品搜索响应无效",
  mutationUnconfirmed: "操作未完成，请刷新作品册后重试",
  trashConflict: "作品册与回收站已有同编号作品，请刷新后处理",
  settingsOtherWorkspace: "请切回原工作区后再保存设置。",
  settingsWorkspaceChanged: "工作区已变化，请返回原工作区查看。",
  settingsStorageFull: "存储空间不足，请清理空间后重试。",
  settingsUnsavedRetry: "设置保存失败，请重试。",
  settingsUnsavedDiscardable: "保存失败，可重试或在设置中放弃更改。",
  settingsSaveUnconfirmed: "保存未完成，请重试。",
  settingsSaveFirst: "请先保存当前设置。",
  artManifestInvalid: "角色立绘清单格式无效",
  artRecordInvalid: "角色立绘记录格式无效",
  artUrlInvalid: "角色立绘资源地址无效",
  artLocalOnly: "角色立绘维护仅限本机使用",
  startHome: "绘遇首页",
  startStudio: "绘图工作台",
  startGallery: "我的作品",
  startVideo: "视频工作台",
  runtimeEpochChanged: "运行时已更换，请重新读取任务",
  localStudioOnly: "此功能仅限本机画室",
  localResourceUnknown: "无法确认本机资源状态",
  taskMissingField: "任务缺少必要字段：{key}",
} as const

export type ApiErrorsMessageKey = keyof typeof messages

export const apiErrorsText = createLocaleBook('apiErrors', messages, {
  en: () => import('./en/apiErrors.ts'),
  ja: () => import('./ja/apiErrors.ts'),
})

type ErrorMapModule = typeof import('./apiErrorMap.ts')
let loadedMap: ErrorMapModule | null = null
let mapPromise: Promise<ErrorMapModule> | null = null

function loadErrorMap(): Promise<ErrorMapModule> {
  if (loadedMap) return Promise.resolve(loadedMap)
  return mapPromise ??= import('./apiErrorMap.ts').then(async (mod) => {
    if (uiLocale.value !== 'zh-CN') await mod.preloadBackendErrors(uiLocale.value)
    loadedMap = mod
    return mod
  }).catch((error) => {
    mapPromise = null
    throw error
  })
}

watch(
  uiLocale,
  (locale) => {
    if (locale !== 'zh-CN') {
      void preloadLocaleBook(apiErrorsText, locale)
      if (loadedMap) void loadedMap.preloadBackendErrors(locale)
      else void loadErrorMap()
    }
  },
  { immediate: true },
)

export async function preloadApiErrorsLocale(): Promise<void> {
  const [, mod] = await Promise.all([preloadLocaleBook(apiErrorsText), loadErrorMap()])
  if (uiLocale.value !== 'zh-CN') await mod.preloadBackendErrors(uiLocale.value)
}

const LOCALIZED_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const ASCII_LETTER_RE = /[A-Za-z]/
const MISSING_TASK_FIELD_RE = /^Missing task ([A-Za-z0-9_.-]+)$/

function looksLikeEnglishError(text: string): boolean {
  return !LOCALIZED_SCRIPT_RE.test(text) && ASCII_LETTER_RE.test(text)
}

export function localizeApiErrorMessage(rawMessage: string, code?: string): string {
  if (loadedMap) {
    const mapped = loadedMap.lookupMappedApiError(rawMessage, code, uiLocale.value, looksLikeEnglishError)
    if (mapped !== null) return mapped
  }

  if (!looksLikeEnglishError(rawMessage)) return rawMessage

  const missingTaskField = MISSING_TASK_FIELD_RE.exec(rawMessage)
  if (missingTaskField) {
    return apiErrorsText('taskMissingField', { key: missingTaskField[1]! })
  }

  return apiErrorsText('unknownEnglishError', { raw: rawMessage })
}
