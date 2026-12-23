import type { UiControlsMessageKey } from '../uiControls'

export default {
  copying: 'コピー中',
  copied: 'コピー済み',
  retryCopy: '再コピー',
  copyIncomplete: 'コピーできませんでした。再試行してください',
  copyAria: '{feedback}：{label}',

  closeDialog: 'ダイアログを閉じる',

  saving: '保存中',
  saved: '保存済み',

  dlPhaseDefault: '処理中',
  dlActionDefault: 'ダウンロード',
  dlRetryDefault: '再試行',
  dlCancelHintDefault: 'クリックで取消',
  dlCompleteDefault: '保存・検証済み',
  dlCompleteActionDefault: '再ダウンロード',
  dlSizeSuffix: '（{size}）',
  dlAriaCancel: '{label}をキャンセル；{phase}、{percent}%',
  dlAriaProgress: '{label}：{phase}',

  sendMessage: 'メッセージを送信',
  stopReplyOrVoice: '応答または音声を停止',

  compareBeforeDefault: '元画像',
  compareAfterDefault: '高解像度化',
  compareGroupAria: '{before}と{after}の比較',
  compareValueText: '比較位置 {value}%：{before}と{after}',
  compareSliderAria: '画像比較スライダー。矢印キーで調整、Home と End で片側表示',
  compareRetry: '{label}を再読み込み',
  compareLoadFailed: '{label}を読み込めませんでした',
  compareLoading: '{label}を読み込み中…',
  compareNoImage: '{label}の画像がありません',

  previewUnavailable: 'プレビューは利用できません',
} satisfies Readonly<Record<UiControlsMessageKey, string>>
