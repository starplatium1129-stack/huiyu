import { createLocaleBook } from './runtime'

const messages = {
  // characterArtApi
  artManifestInvalid: '角色立绘清单格式无效',
  artRecordInvalid: '角色立绘记录格式无效',
  artUrlInvalid: '角色立绘资源地址无效',
  artLocalOnly: '角色立绘维护仅限本机使用',

  // companionDrawingApi
  workspaceNotConnected: '私人工作区尚未连接',
  drawWorkspaceChanged: '对话绘图所属工作区已变化，请回到原连接',
  catalogQueryInvalid: '素材查询参数须为文字或整数',
  drawResultReadFailed: '无法读取绘图结果',
  drawResultNotImage: '绘图结果不是有效图片',

  // desktopScreenApi
  screenListInvalid: '屏幕列表响应格式无效。',
  screenListFailed: '无法读取当前屏幕与窗口列表。',
  screenFrameInvalid: '屏幕画面响应格式无效。',
  screenCaptureFailed: '截取屏幕画面失败。',
  primaryMonitor: '主屏幕',

  // directImageApi
  runtimeChangedCheck: '服务连接已更换，请刷新任务状态',
  imageJobMismatch: '任务响应不匹配，请刷新状态',
  upstreamUnconfirmed: '任务状态暂未同步，请刷新查看。',
  imageGenFailed: '图片生成失败',
  taskCancelled: '任务已取消',
  waitResultTimeout: '等待结果超时，请刷新任务状态。',
  imageReadHttpFailed: '图片读取失败（HTTP {status}）',
  gatewayNotImage: '返回内容不是有效图片',
  resultTokenMismatch: '成片校验不一致，请刷新重试',
  resultEmpty: '生成结果为空',
  imageReadTimeout: '图片读取超时（30 秒）',
  receiptMismatch: '任务记录不匹配，请刷新状态。',
  rejectionInvalid: '任务状态记录无效',
  receiptRecordInvalid: '任务记录无效',
  acceptUnconfirmed: '提交状态暂未同步，请刷新查看。',
  cancelUnconfirmed: '停止请求暂未同步，请刷新状态。',
  imageTaskIdInvalid: '图片接收任务编号无效',

  // directModelApi
  prepareMoss: '请在控制室准备 MOSS 原生模型并重启',
  enableNativeForQwen: '请在控制室启用原生后端并重启，再读取 Qwen 状态',
  qwenInputInvalid: 'Qwen 输入来源无效',
  taskInputUnavailable: '任务输入已不可用，请在任务中心查看',
  taskInputInvalid: '原任务输入信息无效',
  taskInputChanged: '原任务输入来源已变化',
  keyframeStatusUnavailable: '原生关键帧模型状态暂不可用',
  keyframeListInvalid: '关键帧模型清单无效，请检查后端版本',
  workspaceChangedReturn: '工作区连接已更换，请回到原项目继续取图',
  refCountRange: '请选择 1 至 4 张参考图',
  refImageLimit: '参考图支持 16 MiB 以内的 PNG、JPEG 或 WebP',
  preparingRef: '正在准备参考图 {current} / {total}',
  receiptNotFoundYet: '暂未查到任务进度，请稍后刷新',
  keyframeJobMismatch: '任务与候选图的模型或种子不一致',
  generatingKeyframe: '正在生成关键帧',
  keyframeSourceMismatch: '关键帧任务的来源或种子不一致',
  candidateReady: '这张候选图已生成，请直接取回',
  cancelRequestedCheck: '正在停止任务，请稍后刷新状态',

  // firstRunApi & gpuQueue & imageResultBody
  localStudioOnly: '此功能仅限本机画室',
  localResourceUnknown: '无法确认本机资源状态',
  gpuQueueInvalid: '本机 GPU 队列状态无效。',
  resultOver32M: '成片超过 32 MiB，无法用备用方式读取。原成片仍在任务中。',
  resultTempUnreadable: '成片数据暂不可读，请重新读取原任务',
  resultIncomplete: '成片未完整接收，请重新读取原任务',

  // generationApi
  genJobContractInvalid: '服务器返回了无效响应：生成任务字段不符合契约',
  interrogateStatusInvalid: '反推状态返回无效，请更新本地网关后重新检查。',
  interrogateModelFound: '已找到本地模型',
  interrogateModelMissing: '尚未安装反推模型',
  interrogateDepsMissing: '反推组件未准备好',
  interrogateUnavailableRecheck: '反推暂不可用，请重新检查',

  // inferenceSetupApi
  inferenceSettingsLocalOnly: '推理引擎设置仅限本机访问',
  engineSetupLocalOnly: '独立引擎准备仅限本机访问',
  selectAnimaModel: '请选择已登记的 Anima 模型',
  reviewWorkspaceManifest: '请先检查当前工作区、下载清单与使用条件',
  reviewRunnerManifest: '请先检查当前工作区与运行库清单',
  reviewRollbackTarget: '请先检查当前工作区与回滚目标',
  selectVerifiedNativeModel: '请选择已完整校验的原生模型',
  confirmPythonSource: '请先确认可信 Python 与离线依赖来源',
  confirmCopyPlan: '请先检查并确认模型复制计划',
  interrogateSetupLocalOnly: '图片反推准备仅限本机使用',
  readCurrentPlanFirst: '请先读取当前准备计划',
  setupOpUnconfirmed: '准备状态暂未同步，请刷新查看',
  voiceSetupLocalOnly: '原生语音准备仅限本机使用',
  readVoicePlanFirst: '请先读取当前语音准备计划',

  // interrogateImage
  interrogateRetryLater: '反推暂不可用，请稍后重试',
  interrogateBadResult: '反推结果异常，请重试',
  imageTooLarge: '图片过大，请换一张较小的图片',
  rateLimited: '操作太频繁，请稍后再试',
  imageUnreadable: '无法读取这张图片，请换一张重试',
  interrogateLocalOnly: '请在本机使用图片反推',
  interrogateServiceDown: '反推服务暂不可用，请稍后重试',
  interrogateFailed: '反推失败，请重试',
  selectImage: '请选择图片',
  imageOver20Mb: '图片超过 20MB 限制',
  imagesOnly: '仅支持图片文件',
  assistFallbackWarning: '未使用房间 AI 精读，改用本地 PixAI 结果；若运行时版本较旧，请先更新',
  refImageUnreadable: '参考图片无法读取，请重新发送',
  interrogateTimeout: '图片反推等待超时，请检查反推服务后重试',
  fuseFallback: 'API 协调未完成，已使用工作台的构图与动作。',
  fuseTimeout: 'API 协调超时，已使用工作台的构图与动作。',

  // irodoriVoiceApi
  irodoriLocalOnly: 'Irodori 原生语音设置仅限本机使用。',
  irodoriProfileUnverified: '无法读取声线，请刷新后再试。',

  // localSetupApi & localSetupOperation
  modelOpHttpFailed: '模型操作请求失败（{status}）',
  modelOpInvalidResponse: '模型操作返回了无效响应',
  modelOpResponseTooLarge: '模型操作响应过大',
  modelOpInterrupted: '模型操作意外中断，未收到完整结果',
  modelDownloadLocalOnly: '模型下载仅限本机使用',
  modelNotInDownloadList: '模型不在已登记的下载清单中，或清单存在重复',
  modelDownloadMismatch: '模型下载返回了不匹配的数据',
  modelDownloadInvalid: '模型下载返回了无效数据',
  modelBatchIncomplete: '模型下载批次未收到所有文件结果',
  modelVerifyLocalOnly: '模型校验仅限本机使用',
  modelNotInVerifyList: '模型不在已登记的校验清单中',
  modelVerifyMismatch: '模型校验返回了不匹配的数据',
  modelVerifyInvalid: '模型校验返回了无效数据',
  firstSetupLocalOnly: '首次配置检查仅限本机使用',
  setupOpCheckControl: '准备状态暂未同步，请到控制室刷新',
  opStateChangedControl: '状态已更新，请到控制室查看',
  setupStatePendingControl: '准备状态待刷新，请到控制室查看',

  // mangaApi
  mangaVersionMismatch: '漫画处理服务版本不匹配，请更新并重启原生后端',
  mangaTaskInvalid: '漫画任务格式无效，请更新原生后端',
  mangaLineartIncomplete: '任务线稿信息不完整，请在任务中心查看',
  mangaResultInvalid: '漫画结果格式无效',

  // speechInputApi
  asrCancelled: '语音识别已取消',
  asrConnectFailed: '无法连接语音识别服务：{error}',
  asrInvalidPayload: '语音识别服务返回了无法解析的内容',
  asrHttpStatus: '语音识别服务返回 {status}',
  asrNoText: '没有识别到文字，请靠近麦克风说话后重试。',
  asrTimeout: '语音识别超时，请稍后重试',

  // voiceApi
  voiceServiceStopped: '角色语音服务未启动。到控制面板点「启动语音」。',
  voiceGenFailedStatus: '语音生成失败 ({status})',
  voiceEmptyAudio: '语音服务返回了空音频',
  voiceNoAudio: '配音服务没有返回音频，请检查语音配置。',
  voiceGenTimeout: '语音生成超时，请稍后重试',
  voiceConnectFailed: '语音服务连接失败',
  voiceRequestCancelled: '请求已取消',

  // workspace, workspaceJobs & workspacePayload
  workspaceOpUnsupported: '不支持的工作区操作',
  workspaceConnChangedReload: '工作区连接已变化，请重新读取',
  workspaceOpIncomplete: '工作区操作未完成',
  workspaceJobConnChanged: '工作区连接已变化，请回到原工作区续做。',
  workspaceJobReceiptInvalid: '工作区任务标识无效。',
  workspaceJobIncomplete: '工作区任务未完成，可继续原操作。',
  workspaceJobCancelStalled: '停止操作长时间无响应，请重试。',
  workspaceJobStalled: '任务长时间无响应，请重试。',
  uploadChunkInvalid: '图片上传分块无效',
} as const

export type ApiRuntimeMessageKey = keyof typeof messages

export const tApiRuntime = createLocaleBook('apiRuntime', messages, {
  en: () => import('./en/apiRuntime'),
  ja: () => import('./ja/apiRuntime'),
})
