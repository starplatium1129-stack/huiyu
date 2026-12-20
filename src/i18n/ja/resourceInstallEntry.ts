import type { ResourceInstallEntryMessageKey } from '../resourceInstallEntry'

export default {
  assets: "オフライン素材",
  import: "オフライン素材をインポート",
  hint: "ZIP ファイルまたは展開済みディレクトリに対応し、素材は必要時に読み込みます。",
  opening: "開いています…",
  assistant: "リソースインストールアシスタント",
  failed: "インストールアシスタントを開けませんでした。HUIYU を再起動して再試行してください。",
} satisfies Readonly<Record<ResourceInstallEntryMessageKey, string>>
