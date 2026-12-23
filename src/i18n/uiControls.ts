import { createLocaleBook } from './runtime'

const messages = {
  // StudioCopyButton
  copying: '正在复制',
  copied: '已复制',
  retryCopy: '重试复制',
  copyIncomplete: '复制未完成，请重试',
  copyAria: '{feedback}：{label}',

  // StudioDialog
  closeDialog: '关闭对话框',

  // StudioLiquidButton
  saving: '正在保存',
  saved: '已保存',

  // StudioProgressDownload
  dlPhaseDefault: '进行中',
  dlActionDefault: '下载',
  dlRetryDefault: '重试下载',
  dlCancelHintDefault: '点击取消',
  dlCompleteDefault: '已保存并校验',
  dlCompleteActionDefault: '重新下载',
  dlSizeSuffix: '（{size}）',
  dlAriaCancel: '取消 {label}；{phase}，{percent}%',
  dlAriaProgress: '{label}：{phase}',

  // StudioSendButton
  sendMessage: '发送消息',
  stopReplyOrVoice: '停止回复或语音',

  // ImageCompareSlider
  compareBeforeDefault: '原图',
  compareAfterDefault: '高清放大',
  compareGroupAria: '{before}与{after}对比',
  compareValueText: '对比位置 {value}%：{before}与{after}',
  compareSliderAria: '图像对比滑块，方向键调整，Home 和 End 查看单侧',
  compareRetry: '重新读取{label}',
  compareLoadFailed: '{label}暂时无法读取',
  compareLoading: '正在读取{label}…',
  compareNoImage: '{label}暂无可用图片',

  // ShowcasePreviewSource
  previewUnavailable: '样张预览暂不可用',
} as const

export type UiControlsMessageKey = keyof typeof messages

export const tUiControls = createLocaleBook('uiControls', messages, {
  en: () => import('./en/uiControls'),
  ja: () => import('./ja/uiControls'),
})
