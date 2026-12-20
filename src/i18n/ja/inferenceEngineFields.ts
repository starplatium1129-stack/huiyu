import type { InferenceEngineFieldsMessageKey } from '../inferenceEngineFields'

export default {
  title: "エンジンとリモート接続",
  drawingEngine: "イラスト生成エンジン",
  filmEngine: "ショート動画の生成エンジン",
  videoEngine: "動画エンジン",
  remoteAddress: "リモート HUIYU のアドレス",
  acceptRemote: "ほかの HUIYU からこの端末に接続して画像を生成することを許可",
  port: "待ち受けポート",
  key: "接続キー（16 進数 64 桁）",
  hide: "隠す",
  show: "表示",
  generate: "生成",
  modelPaths: "モデルのパスを設定",
  backToVideo: "ショート動画に戻る",
  prepareLocal: "ローカルモデルを準備",
  native: "ローカルネイティブ",
  remote: "リモート HUIYU",
} satisfies Readonly<Record<InferenceEngineFieldsMessageKey, string>>
