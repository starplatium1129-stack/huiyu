import { createLocaleBook } from './runtime'

const messages = {
  stepWaiting: '待执行',
  stepRunning: '执行中',
  stepSucceeded: '已完成',
  stepFailed: '失败',
  stepCancelled: '已取消',
  confirmAction: '确认执行',
  cancel: '取消',
  progressAria: '执行进度',
  running: '正在执行…',
  stopAction: '停止执行',
  retry: '重试',
  invalidSchema: '表单配置无效，现有设置未更改。',

  errInvalidNumber: '请输入有效的数字。',
  errNumberRange: '请输入 {min} 到 {max} 之间的数字。',
  errNumberStep: '请按 {step} 的步长输入。',
  errInvalidBoolean: '请选择开启或关闭。',
  errInvalidText: '请输入文字。',
  errMaxLength: '最多输入 {maxLength} 个字符。',
  errInvalidOption: '请选择一个可用项。',
  errInvalidChips: '请选择不重复的可用项。',
  errMaxSelected: '最多选择 {maxSelected} 项。',
} as const

export type SchemaUiMessageKey = keyof typeof messages

export const tSchemaUi = createLocaleBook('schemaUi', messages, {
  en: () => import('./en/schemaUi'),
  ja: () => import('./ja/schemaUi'),
})
