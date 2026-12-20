import type { ShotInputsMessageKey } from '../shotInputs'

export default {
  boundVoice: "・音声割り当て済み",
  title: "キャラクター画像と吹き替え音声{value}",
  first: "キャラクター画像・開始フレーム",
  choosePortrait: "立ち絵または差分のバージョンを選択",
  audio: "ショットの吹き替え音声",
  chooseAudio: "WAV素材のバージョンを選択",
  constraints: "会話ショットは音声の長さに合わせて25 fpsで生成します。15秒以内・20 MiB以下、サンプリングレート8〜192 kHzのモノラルまたはステレオPCM WAVを選んでください。",
  importHelp: "素材ライブラリで「吹き替え音声」を選び、WAVを読み込んでからここで割り当てます。",
  namedVoice: "{title}の吹き替え音声",
  asset: "素材",
  noFrame: "開始フレームなし",
  noVoice: "音声未設定",
  voice: "吹き替え音声",
} satisfies Readonly<Record<ShotInputsMessageKey, string>>
