import type { DownloadSourceMessageKey } from '../downloadSource'

export default {
  title: "ダウンロード元の選択",
  hint: "再起動なしで即時反映されます。すべてのモデルとパックは SHA-256 で検証されます。",
  autoLabel: "自動最適（推奨）",
  autoDesc: "開始前に 1–2 秒で並列計測し、環境に合わせて最速のミラーまたは直結を記憶します。",
  chinaLabel: "中国ミラー優先",
  chinaDesc: "ModelScope・HF-Mirror・中国国内 GitHub ミラーを優先して高速に取得します。",
  directLabel: "グローバル直結",
  directDesc: "サードパーティ製ミラーを経由せず、Hugging Face / GitHub 公式元へ直接接続します。",
  saving: "ダウンロード元を切り替え中…",
  savedAuto: "ダウンロード元を「自動最適（推奨）」に切り替えました。",
  savedChina: "ダウンロード元を「中国ミラー優先」に切り替えました。",
  savedDirect: "ダウンロード元を「グローバル直結」に切り替えました。",
  saveFailed: "ダウンロード元の切り替えに失敗しました：{error}",
  systemDriveTitle: "AI ワークスペースをシステムドライブ外へ変更しますか？",
  systemDriveBody: "現在の保存先は C ドライブの既定フォルダーのままです。モデル・素材パック・出力・キャッシュは 15 GB 以上になるため、D ドライブなど空き容量の大きいドライブへの変更をおすすめします。",
  currentPathLabel: "現在の既定フォルダー",
  switchDriveAction: "保存先を変更（推奨）",
  continueOnCDrive: "このままダウンロード",
  cancelAction: "キャンセル",
} satisfies Readonly<Record<DownloadSourceMessageKey, string>>
