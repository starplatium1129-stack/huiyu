import { createLocaleBook } from './runtime'

const messages = {
  boundVoice: " · 已绑定配音",
  title: "角色画面与配音{value}",
  first: "角色画面 · 首帧",
  choosePortrait: "选择角色立绘或差分版本",
  audio: "镜头配音",
  chooseAudio: "选择 WAV 素材版本",
  constraints: "对白镜头按配音长度出片，每秒 25 帧。请选择 15 秒、20 MiB 以内的单声道或双声道 PCM WAV，采样率为 8 至 192 kHz。",
  importHelp: "先在素材库选择“配音”，导入 WAV 后就可以绑定到这里。",
  namedVoice: "{title}的配音",
  asset: "素材",
  noFrame: "无首帧",
  noVoice: "无绑定配音",
  voice: "配音",
} as const

export type ShotInputsMessageKey = keyof typeof messages
export const shotInputsText = createLocaleBook('shotInputs', messages, {
  en: () => import('./en/shotInputs'),
  ja: () => import('./ja/shotInputs'),
})
