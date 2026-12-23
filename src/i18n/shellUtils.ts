import { createLocaleBook } from './runtime.ts'

const messages = {
  errMustBeArray: "{label} 必须是数组",
  errMissingValidId: "{label} 第 {index} 条缺少有效 id",
  errDuplicateId: "{label} 包含重复 id：{id}",
  taskStageIdle: "待开始",
  taskStageSubmitting: "提交中",
  taskStageQueued: "排队中",
  taskStageLoading: "模型加载中",
  taskStageGenerating: "生成中",
  taskStageCancelling: "正在停止",
  taskStageCompleted: "已完成",
  taskStageFailed: "失败",
  taskStageCancelled: "已停止",
  taskStageUnknown: "待检查",
  sseMissingPreview: "预览帧缺失，请重新读取任务状态。",
  defaultDraftSubject: "草稿",
  storageQuotaFull: "本地空间已满，{subject}没能保存，建议先导出备份再清理旧数据",
  storageSaveFailed: "{subject}保存失败，这次改动刷新后可能不会保留",
  backupSizeLimitMessage: "备份文件超过 512 MB，暂不支持直接恢复；请先分批导出原图",
  chatDataCorruptedSafe: "聊天数据格式损坏，原件已保留，无法安全修改。",
  chatDataVersionInvalid: "聊天数据版本无效，原件已保留，无法安全修改。",
  chatDataFromNewerVersion: "聊天数据来自更新版本，原件已保留，请升级后再发送或修改。",
  chatDataCorruptedKept: "聊天数据格式损坏，原件已保留。",
  companionRetry: "桌宠暂未加载，重试",
  ttpTooLarge: "主题令牌包超过大小限制",
  ttpUnsupportedFormat: "不支持的主题令牌包格式",
  ttpUnsupportedToken: "不支持的主题令牌：{name}",
  ttpInvalidValue: "主题令牌值无效：{name}",
  tcOtherSessionRecord: "这是其他页面会话留下的记录，请回工作台检查进度或已保存结果。",
  tcWorkbenchClosed: "工作台已关闭，请检查已接收任务或返回重试。",
  tcIncompleteStatus: "任务未返回完成状态，请回工作台检查。",
  companionSpriteUnavailable: "桌宠立绘暂不可用",
  companionAlphaUnreadable: "桌宠立绘透明度不可读",
} as const

export type ShellUtilsMessageKey = keyof typeof messages

export const tShellUtils = createLocaleBook('shellUtils', messages, {
  en: () => import('./en/shellUtils.ts'),
  ja: () => import('./ja/shellUtils.ts'),
})
