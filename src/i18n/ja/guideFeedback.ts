import type { GuideFeedbackMessageKey } from '../guideFeedback'

export default {
  wardrobeFailed: "キャラクターの衣装を読み込めませんでした。",
  originalLook: "キャラクター本来の姿",
  background: "プロジェクトの背景ショット",
  scenePresets: "シーンプリセット",
  autoFace: "同じキャラクターの顔のアップを自動検索",
  noFace: "アップを使用しない",
  tagsOnly: "選択したタグだけを使う",
  needPortrait: "先にキャラクターの立ち絵を選択してください。",
  needOutfit: "衣装を1〜4着選ぶか、衣装パーツを組み合わせてください。",
  needVariation: "変更点を1〜4件選んでください。",
  needScene: "シーンを選択してください。",
  needComposition: "構図を1つ以上選択してください。",
  alreadyClean: "この立ち絵はすでに調整済みです。",
  unsupported: "ローカルモデルはこの参照画像の組み合わせまたは画像サイズに対応していません。",
  defaultCharacterName: "キャラクター",
  cleanPortraitTitle: "{name} · クリーン立ち絵",
  customPartsLabel: "カスタムパーツ",
} satisfies Readonly<Record<GuideFeedbackMessageKey, string>>
