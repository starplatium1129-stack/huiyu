import type { SchemaUiMessageKey } from '../schemaUi'

export default {
  stepWaiting: '待機中',
  stepRunning: '実行中',
  stepSucceeded: '完了',
  stepFailed: '失敗',
  stepCancelled: 'キャンセル済み',
  confirmAction: '実行を確認',
  cancel: 'キャンセル',
  progressAria: '実行の進捗',
  running: '実行中…',
  stopAction: '停止',
  retry: '再試行',
  invalidSchema: 'フォーム設定が無効です。現在の設定は変更されていません。',

  errInvalidNumber: '有効な数値を入力してください。',
  errNumberRange: '{min} から {max} までの数値を入力してください。',
  errNumberStep: '{step} 刻みで入力してください。',
  errInvalidBoolean: 'オンまたはオフを選択してください。',
  errInvalidText: '文字を入力してください。',
  errMaxLength: '{maxLength} 文字以内で入力してください。',
  errInvalidOption: '利用可能な項目を選択してください。',
  errInvalidChips: '重複のない利用可能な項目を選択してください。',
  errMaxSelected: '選択できるのは最大 {maxSelected} 項目です。',
} satisfies Readonly<Record<SchemaUiMessageKey, string>>
