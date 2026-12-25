import { createLocaleBook } from './runtime'

const messages = {
  // commands
  receiptMismatch: '任务记录不匹配，请在任务中心刷新',
  acceptanceUnconfirmed: '提交状态暂未同步，请在任务中心查看。',
  receiptKindMismatch: '任务类型不匹配，请在任务中心查看',
  taskIdMismatch: '任务编号不匹配',
  retryMismatch: '重试记录不匹配，请刷新状态',
  keyReceiptInvalid: '任务状态暂不可读，请稍后刷新',
  requestPendingReconnect: '连接中断，请恢复连接后刷新状态',
  requestCancelledSettled: '已取消，可重新生成或重置。',
  taskStateChanged: '任务状态已变化，请刷新后再操作。',

  // imageTasks
  statusSucceeded: '处理完成',
  statusFailed: '处理失败',
  statusCancelled: '已取消',
  statusQueued: '正在排队',
  statusProcessing: '正在处理…',
  imageOutputMissing: '任务尚无这张图片',
  workspaceNotConnected: '私人工作区尚未连接',
  batchWorkspaceChanged: '批次工作区已变化，请回到原连接',
  batchReceiptInvalid: '批次记录无效，请在任务中心查看',

  // observation
  stopObserving: '停止查看',
  runtimeChanged: '运行时连接已更换',
  observeTimeout: '连接超时，任务仍在任务中心运行，可随时刷新',
  progressUnreachable: '暂时无法读取进度，恢复连接后点击刷新即可。',

  // results
  resultUrlInvalid: '结果地址无效',
  resultSourceMismatch: '任务结果来源与原地址不符',
  resultSourceIncomplete: '任务结果来源信息不完整，请重新读取',
  videoStalled: '视频下载已连续两分钟没有收到数据，请重试。',
  resultUnavailable: '任务结果暂时无法读取',
  resultSourceInconsistent: '任务结果来源信息不一致，请重新读取',
  videoNoBody: '视频结果没有可读取的数据',
  videoSizeMismatch: '视频结果大小不一致',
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
  runtimeDisconnected: '本地运行时已断开，请恢复连接后重试。',
  queueDisconnected: '本机任务队列暂未连接，请重启绘遇后重试。',
} as const

export type ApiTasksMessageKey = keyof typeof messages

export const tApiTasks = createLocaleBook('apiTasks', messages, {
  en: () => import('./en/apiTasks'),
  ja: () => import('./ja/apiTasks'),
})
