import { createLocaleBook } from './runtime'

const messages = {
  // artwork errors
  mutationUnconfirmed: '作品操作结果尚未确认，请恢复连接并重新读取作品册后核对',
  trashConflict: '作品册与回收站已有同编号作品，请先核对；现有作品与回收站快照均保留',
  saveSuperseded: '当前画面已变化，已停止尚未提交的入册',
  condUnrecorded: '未记录',
  condCandidate: '候选',
  condPreferred: '已选定',
  condRejected: '未选中',
  importRecordInvalid: '图片导入恢复记录无效，原记录已保留；请勿重新导入同一批图片。',
  mangaResultIncomplete: '漫画结果尺寸或编号缺失，请在任务中心核对',
  mediaUploadUnconfirmed: '图片上传结果尚未确认，请重试同一张图片（操作 {operationId}）',
  orgBatchInvalid: '作品整理批次须包含 1–200 个有效作品编号',
  albumIdInvalid: '画册编号无效',
  orgTagsInvalid: '整理标签须为 1–64 字的文字，每次最多 64 个',
  orgSelectRequired: '请先选择画册或填写整理标签',
  albumTitleRequired: '请填写画册名称',
  albumTitleTooLong: '画册名称最多 120 个字符',
  qwenResultIncomplete: '图像结果信息不完整，请在任务中心核对',
  qwenParentInvalid: 'Qwen 来源作品身份无效',
  saveIdMismatch: '原作品编号对应另一张图片，已停止入册；请核对作品册',
  saveMangaPending: '漫画结果仍在保存，请稍后入册',
  saveImageRequired: '请选择图片结果入册',
  saveExistingMismatch: '作品编号已对应另一张图片，请核对作品册',
  searchResponseInvalid: '作品搜索响应无效',
  smartRuleInvalid: '智能画册条件无效',
  smartTagEmpty: '智能画册标签不能为空',
  smartBaselineMissing: '智能画册缺少有效的原始内容，请重新打开',
  smartSaveModeInvalid: '智能画册保存方式无效',
  smartCreateHasBaseline: '新建智能画册不能携带编辑基线',
  smartDeleted: '智能画册已被移除，当前输入已保留；请核对后另行新建',
  smartIdUsedByManual: '画册编号已被手动画册使用，当前输入已保留',
  smartIdExistsDifferent: '画册编号已存在且内容不同，当前输入已保留；请核对后重新新建',
  smartModifiedElsewhere: '智能画册已在其他位置修改，当前输入已保留；请核对最新内容后重新打开',
  smartDeleteChanged: '画册内容已变化，请重新核对后移除',

  // stores
  pbSourceUpdated: '创作资料来源已更新，请重新读取。',
  pbLoadFailed: '创作资料暂时无法读取，请检查连接后重试。',
  pbFreeRefWarning: '参考图含原人物外观。可重新反推，仅提取动作、服装和环境。',
  historyLoadFailed: '最近作品暂时无法读取，请重试。',
  historySourceChanged: '作品库连接已变化，请重新读取',
  runtimeEpochChanged: '运行时已更换，请重新读取任务',
  sceneRemoteForbidden: '此内容尚未审核为远程可用，请在本机工作室查看。',
  sceneRequestTimeout: '{file} 请求超时',
  datasetLoras: 'LoRA资料',
  datasetDirectory: '角色目录',
  datasetArchive: '角色档案',
  datasetDrawingChars: '绘制角色',
  datasetScenes: '工作台场景',
  datasetSceneTitles: '场景标题',
  sceneRequiredFailed: '必需数据加载失败：{details}',
  sceneCatalogUpdated: '场景目录已更新，请重新读取。',
} as const

export type AppArtworkMessageKey = keyof typeof messages

export const tAppArtwork = createLocaleBook('appArtwork', messages, {
  en: () => import('./en/appArtwork'),
  ja: () => import('./ja/appArtwork'),
})
