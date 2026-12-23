import { createLocaleBook } from './runtime'

const messages = {
  // CharacterStageSettings
  stageTitle: '角色取景与外观',
  closeStageSettings: '关闭角色设置',
  stageSummary: '角色设置',

  // Anime25DSettings
  ikiAria: 'Iki 2.5D 立绘',
  ikiIntro: '导入 Iki 编辑器导出的 .iki 模型，或带标准分层命名的 .psd 文件，由本地 WebGL2 引擎实时驱动眨眼、眼神追踪与口型同步。',
  ikiParsing: '正在解析与绑骨…',
  ikiReplace: '更换 .iki / PSD',
  ikiImport: '导入 .iki / 分层 PSD',
  ikiImportBanana: '导入 Banana 3 拆件包',
  ikiRemoving: '正在切回…',
  ikiRemove: '切回原立绘',
  ikiSourceBanana: '拆件包自动绑骨 · ',
  ikiSourcePsd: 'PSD 自动绑骨 · ',
  ikiLayerCount: '{source}{count} 个部件',
  ikiHintBefore: '可在',
  ikiEditorLink: 'Iki 在线编辑器',
  ikiHintAfter: '精调网格与物理参数后导出 .iki 直接导入。',

  // ModelCalibrationFields
  calibrationParamLabel: '{title}参数',
  calibrationRange: '实际范围 {min} ～ {max} · 默认 {default}',
  calibrationClosed: '闭合值',
  calibrationOpen: '张开值',
  calibrationClosedAria: '{title}闭合值',
  calibrationOpenAria: '{title}张开值',
  calibrationKeepAuthor: '不覆写，保留作者动画',

  // Live2DCapabilityReport
  capMouth: '口型',
  capBlink: '眨眼',
  capFocus: '视线',
  capEmotions: '情绪',
  capInteractions: '互动',
  capHitAreas: '点击区',
  capOverlayReset: '叠层复位',
  capDetected: '已发现',
  capNeedsConfirmation: '待实机',
  capVerified: '已验证',
  capUnsupported: '未配置',
  capInvalid: '配置无效',
  capSummaryInvalid: '模型能力配置无效',
  capSummaryUnavailable: '{count} 项未配置',
  capSummaryPending: '{count} 项待实机',
  capSummaryParts: '模型能力 · {parts}',
  capSummaryVerified: '模型能力 · 已验证',

  // Live2DExtensionNotice
  extRestartRequired: '角色包已通过校验。请重启绘遇加载，无需重新下载。',
  extInvalid: '角色文件缺失或校验未通过。请将匹配的角色包放入以下目录，重启后自动修复：',
  extMissing: '下载角色包后重启绘遇即可自动安装。也可将压缩包放入以下目录：',
  extDownload: '下载 Live2D 扩展 {version}',
  extCopyDir: '复制扩展目录',

  // Live2DQualityControl
  qualityTitle: 'Live2D 画质',
  qualityTip: '切换后重新加载模型，原始资源保持不变',
  qualityOriginal: '原始',
  qualityOriginalCaption: '高清',
  qualityStandard: '标准',
  qualityStandardCaption: '省内存',
  qualityCompact: '节能',
  qualityCompactCaption: '小窗',
} as const

export type StageAvatarControlsMessageKey = keyof typeof messages

export const tStageAvatarControls = createLocaleBook('stageAvatarControls', messages, {
  en: () => import('./en/stageAvatarControls'),
  ja: () => import('./ja/stageAvatarControls'),
})
