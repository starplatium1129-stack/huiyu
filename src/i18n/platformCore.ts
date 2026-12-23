import { createLocaleBook } from './runtime.ts'

const messages = {
  // desktop/bootstrap
  bootRespInvalid: '桌面启动响应无效',
  bootProtoIncompatible: '桌面启动协议不兼容',
  bootWindowUnauth: '桌面窗口未获授权',
  bootOriginInvalid: '桌面来源身份无效',
  bootPublishInvalid: '桌面发布状态无效',
  bootConnInvalid: '桌面连接状态无效',
  bootRuntimeProto: '桌面运行时协议不兼容',
  bootRuntimeOriginMismatch: '桌面运行时来源不匹配',
  bootRuntimeOriginInvalid: '桌面运行时来源无效',
  bootRuntimeEpochInvalid: '桌面运行时代际无效',
  bootSessionInvalid: '工作区会话无效',
  bootActivationInvalid: '工作区激活身份无效',
  bootCandidateFailed: '本机候选准备失败，请保留备份后重试。',
  bootZoomInvalid: '桌面缩放响应无效',

  // desktop/capabilities & hostApi
  desktopUnavailable: '桌面能力不可用',
  desktopEventUnavailable: '桌面通知通道不可用',

  // desktop/profilePort
  profileSaveReceiptInvalid: '资料保存回执无效，请重新连接。',
  profileSnapshotInvalid: '资料快照版本无效，请重新读取。',
  profileArchiveVerInvalid: '归档版本无效，请重新读取。',
  profileChatArchiveVerInvalid: '聊天归档快照版本无效，请重新读取。',

  // desktop/runtime & runtimeUrl & workspaceMediaSource
  runtimeNotConnected: '本地运行时尚未连接',
  runtimeUrlUnverified: '资源地址不属于已验证的运行时',
  workspaceSessionExpired: '工作区会话已过期，请重新读取',
  desktopHandshakeTimeout: '桌面握手超时',
  queueNotConnected: '本机任务队列暂未连接，请重启绘遇后重试。',
  taskWorkspaceChanged: '任务工作区或运行时已更换，请重新读取原任务',
  mediaWorkspaceDisconnected: '本机工作区尚未连接，请重新读取原图',
  mediaWorkspaceChanged: '原图的工作区连接已变化，请重新读取原图',
  mediaSourceIncomplete: '原图来源信息不完整，请重新读取原图',
  localServiceNotConnected: '本地服务尚未连接',

  // initializePlatform
  initSourceChanged: '本机资料来源已变化，请重新连接。',
  initPendingWrites: '原工作区仍有未确认修改，请先保存。',
  initNotConnected: '本机资料尚未连接，请重试连接并保持窗口打开。',
  initMaintenanceWindow: '资料窗口正在维护或已关闭，请在活动窗口重新核对。',
  initAdapterNotSynced: '资料适配器尚未完成激活同步，请稍后重新核对。',

  // web/artworkRepository & artworkStorage
  artworkDeleteBatchInvalid: '作品删除批次大小无效',
  artworkIdInvalid: '作品 ID 无效',
  artworkNumInvalid: '作品编号无效',
  artworkRestoreBatchInvalid: '作品恢复批次无效',
  recentArtworkCountInvalid: '最近作品数量无效',
  trashIdMissing: '回收站快照缺少有效作品编号，无法恢复',
  artworkNotInLibrary: '部分作品已不在作品册',
  artworkIdExists: '作品编号已存在',
  opArtworkDelete: '作品删除',
  opRollbackAlsoFailed: '{op}失败，补偿回滚也失败：{detail}',
  opRollbackDone: '{op}失败，已补偿回滚：{detail}',

  // web/imageStore & kvStore
  noIndexedDb: '当前浏览器不支持 IndexedDB',
  imageDbOpenFailed: '图片数据库打开失败',
  imageTxFailed: '图片数据库事务失败',
  imageTxAborted: '图片数据库事务已取消',
  imageFileEmpty: '图片文件为空',
  imageMissingId: '图片记录缺少 ID',
  studioAssetManaged: '创作资产原件由版本库保存',
  imageRecordEmpty: '图片记录为空',
  imageReadFailed: '图片读取失败',
  imageListFailed: '图片列表读取失败',
  invalidImagePageSize: '无效的图片迁移分页大小',
  imageCountFailed: '图片计数失败',
  kvDbOpenFailed: 'KV 数据库打开失败',
  kvTxAborted: 'KV 事务已取消',
  invalidKvPageSize: '无效的迁移分页大小',

  // web/migrationBarrier
  migAuthorityUnconfirmed: '尚未确认迁移激活身份；请保持资料只读，连接支持激活核对的桌面版本后重试确认。',
  migTargetDisconnected: '迁移目标尚未连接。',
  migTargetChanged: '迁移目标已变化，已停止写入；请重新核对候选工作区。',
  migRefVideoPending: '请回到视频工作台的「参考图生视频」核对或取消原参考图任务，再迁移资料。',
  migTasksPending: '仍有生成任务或未落稳的成片。请等待生成结束并入册，或下载原图后明确清除，再迁移。',
  migArtworkReadOnly: '作品资料已由本机工作区管理，旧浏览器资料只读保留。',
  migInProgress: '数据迁移维护中，请等待完成后再保存。',
  migPrevPrepPending: '上次资料准备尚未结束，请稍后再迁移。',
  migIdentityChanged: '资料维护身份已变化，请重新开始迁移。',
  migImeComposing: '输入法仍在编辑，请完成输入后再迁移。',
  migOpsPending: '仍有进行中的操作或未保存资料，请先完成保存再迁移。',
  migUnsavedEdits: '仍有未保存编辑，迁移未开始。',
  migUnsupported: '当前环境不支持安全的跨窗口迁移。',
  migMarkerChanged: '迁移维护身份已变化。',
  migReconcileUnavailable: '激活核对尚不可用，请保持当前资料只读并联系维护人员；不要重新提交迁移。',
  migRecordUnverifiable: '激活记录无法核对，请保留备份并联系维护人员。',
  migWindowTimeout: '仍有窗口未完成激活核对。资料保持只读；关闭失联窗口后可再次只读核对。',
  migWindowUnconfirmed: '有窗口尚未确认激活身份或资料连接。原资料保持只读；请检查桌面连接与备份，再重试核对。',
  migReconcileFailed: '激活核对失败。',
  migReconcileChanged: '核对期间窗口或维护身份发生变化，请再次执行只读核对。',
  migStillRunning: '迁移操作仍在完成中，请稍后再核对。',

  // web/profileStorage
  psQueueConflict: '待处理队列已被其他窗口更新。请先导出未保存的内容，再刷新页面读取最新队列。',
  psUnconfirmedWrites: '仍有未确认的资料保存，请先完成保存。',
  psProfileChanged: '本机资料已更换，请重新连接。',
  psChatClearedDuringSync: '聊天资料在同步期间被清空，请重新读取。',
  psChatNotLoaded: '聊天记录尚未加载，请稍后重试。',
  psLegacyIncomplete: '部分旧资料暂未迁入本机工作区，原件已保留。可重启后重试，或使用原有备份迁移。',
  psNotSaved: '本机资料尚未保存。',
  psWriteRejected: '本机拒绝了一项资料保存，已恢复上次确认的版本。未保存内容可以导出，其他资料仍可保存。',
  psQueueConflictPartial: '待处理队列已被其他窗口更新，其他资料仍可保存。请先导出未保存的内容，再刷新页面读取最新队列。',
  psChatClearedOther: '另一窗口已清空聊天，旧内容未重新写入。本页未保存的草稿可以单独导出。',
  psConnBlockedPause: '本机资料连接尚未确认，已暂停保存；请保持窗口打开并等待重连。',
  psConnBlockedKeep: '本机资料连接尚未确认，待保存资料已保留。',
  psNotSavedReconnect: '本机资料尚未保存，请保持窗口打开并重新连接。',
  psChatUnloadedKeep: '聊天资料尚未加载，原记录已保留。',
  psChatClearedRecover: '另一窗口已清空聊天；本次内容保留在恢复草稿中，未重新写入。',
  psSourceChangedRead: '资料来源在读取期间变化，请重新连接。',
  psChatChangedLoad: '聊天资料在加载期间发生变化，请重新读取。',
  psUseDomainClear: '请使用对应资料领域的清除功能。',
} as const

export type PlatformCoreMessageKey = keyof typeof messages

export const tPlatformCore = createLocaleBook('platformCore', messages, {
  en: () => import('./en/platformCore.ts'),
  ja: () => import('./ja/platformCore.ts'),
})
