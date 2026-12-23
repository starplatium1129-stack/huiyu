import { createLocaleBook } from './runtime'

const messages = {
  // commands
  receiptMismatch: '接收记录与原操作编号不符，请到任务中心核对',
  acceptanceUnconfirmed: '接收结果尚未确认。请在任务中心查询，避免重复生成。',
  receiptKindMismatch: '接收记录与任务类型不符，请到任务中心核对',
  taskIdMismatch: '任务编号与原记录不符',
  retryMismatch: '重试记录与原任务不符，请重新核对',
  keyReceiptInvalid: '请求编号回执无效，原请求状态仍待核对',
  requestPendingReconnect: '原请求状态仍待核对，请恢复原连接后重试',
  requestCancelledSettled: '原请求已保存取消意图并安全结算，可重试或重置。',
  taskStateChanged: '任务状态已经变化，请重新核对后再确认解除占用。',

  // imageTasks
  statusSucceeded: '处理完成',
  statusFailed: '处理失败',
  statusCancelled: '已取消',
  statusQueued: '正在排队',
  statusProcessing: '正在处理…',
  imageOutputMissing: '任务尚无这张图片',
  workspaceNotConnected: '私人工作区尚未连接',
  batchWorkspaceChanged: '批次工作区已变化，请回到原连接',
  batchReceiptInvalid: '批次回执无效，请核对原批次',

  // observation
  stopObserving: '停止查看',
  runtimeChanged: '运行时连接已更换',
  observeTimeout: '本次查看已超时，任务仍保留在任务中心，可重新连接',
  progressUnreachable: '暂时无法读取任务进度。原任务已保留，连接恢复后可继续查看，不会重复提交。',

  // results
  resultUrlInvalid: '结果地址无效',
  resultSourceMismatch: '任务结果来源与原地址不符',
  resultSourceIncomplete: '任务结果来源信息不完整，请重新读取',
  videoStalled: '视频下载已连续两分钟没有收到数据，请重试。',
  resultUnavailable: '任务结果暂时无法读取',
  resultSourceInconsistent: '任务结果来源信息不一致，请重新读取',
  videoNoBody: '视频结果没有可读取的数据',
  videoSizeMismatch: '视频结果大小与原记录不一致',
  videoIncomplete: '视频结果未完整收到，请重试下载',
  unsupportedResultFormat: '暂不支持下载此任务结果格式（{mime}）',
  unknownMime: '未知',
  defaultResultFilename: '绘遇结果',

  // taskList & taskListEvents
  listReadFailed: '任务暂时无法读取',
  listWorkspaceChanged: '任务工作区已更换',
  listPageInvalid: '任务分页响应无效',
  listRuntimeChanged: '运行时已更换，请重新读取任务',
  eventStreamDisconnected: '任务事件流未连接',
  eventStreamInvalid: '任务事件与当前工作区不符或数据无效',

  // transport
  runtimeDisconnected: '本地运行时已断开，任务记录已保留，请恢复连接后重试。',
  queueDisconnected: '本机任务队列暂未连接，请重启绘遇后重试。',
} as const

export type ApiTasksMessageKey = keyof typeof messages

export const tApiTasks = createLocaleBook('apiTasks', messages, {
  en: () => import('./en/apiTasks'),
  ja: () => import('./ja/apiTasks'),
})
