import { createLocaleBook } from './runtime'

const messages = {
  sourceChanged: "画布来源已切换，请从当前工作区重新选择图片",
  saving: "成片正在保存，请稍后再试",
  notSaved: "当前成片尚未保存成功，请先入册后重试",
  checkRecord: "无法读取当前成片的入册记录，请在作品册中查看",
  backgroundFailed: "房间背景尚未保存成功，请重试",
  backgroundSet: "已设为{value1}的房间背景，打开角色房间即可查看",
  roomFailed: "成片未能带入角色房间，请重试",
  resizeAssets: "调整素材栏宽度",
  resizeInspector: "调整参数栏宽度",
  pixels: "{value1} 像素",
  cancelNamed: "取消{title}",
  cancel: "取消",
  outfit: "已换装为「{outfitOverrideLabel}」",
  restoreOutfit: "恢复原服装",
  studioArtworkName: "{character} · 画室成片",
  neneShort: "宁宁",
  natsumeShort: "夏目",
} as const

export type DrawingCanvasActionsMessageKey = keyof typeof messages
export const drawingCanvasActionsText = createLocaleBook('drawingCanvasActions', messages, {
  en: () => import('./en/drawingCanvasActions'),
  ja: () => import('./ja/drawingCanvasActions'),
})
