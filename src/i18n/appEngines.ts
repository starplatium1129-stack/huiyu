import { createLocaleBook } from './runtime'

const messages = {
  // control/localSetupPlan
  recIgpuLabel: '核显轻量 · Qwen3.5 4B',
  recIgpuNote: 'Vulkan 候选；核显共享系统内存，先使用较短上下文，绘图时释放聊天模型。',
  recApiLabel: '优先使用 API',
  recApiNote: '显存较少或暂未检测到显卡，填写服务商密钥即可聊天。',
  rec4bLabel: '轻量 · Qwen3.5 4B',
  rec4bNote: '6–8 GB 档候选，优先保留运行余量。',
  rec9bLabel: '平衡 · Qwen3.5 9B',
  rec9bNote: '10–12 GB 档候选；绘图时释放聊天模型。',
  rec27bIq3Label: '性能 · Qwen3.8 27B IQ3',
  rec27bIq3Note: '16 GB 档候选；较紧张时可改选 9B。',
  rec27bQ4Label: '高精度 · Qwen3.8 27B Q4',
  rec27bQ4Note: '24 GB 及以上候选；实际余量、上下文和速度仍以本机为准。',

  // engines/directImageRequest
  cfgRange: 'CFG 需为 0—20 内的数值',
  mossErSdeUnavailable: '当前后端尚未提供 ER-SDE 预览，请选择 Euler 或更新后端',
  mossAccelUnsupported: '当前后端不支持所选预测模式，请更换缓存加速模式',
  mossFlexWindowInvalid: '请选择 0–2 之间的 Spectrum 加速强度，并确认后端支持窗口调节',
  mossTextPrecisionUnavailable: '请选择已准备好的 MOSS 文本编码器',
  mossCompileUnavailable: '当前后端尚未提供 MOSS 编译，请更新并重启或关闭内核编译',
  mossWeightUnavailable: '所选主模型权重未准备，请选择自动或已导入的精度',
  modelOrPromptInvalid: '模型或提示词参数无效',
  sizeInvalid: '宽高需为 512—{maxSize} 内的 {alignment} 倍数',
  seedInvalid: '种子需为 0—2147483647 的整数',
  stepsOrCfgInvalid: '步数需为 1—100；有负向描述时 CFG 需大于 1 且不超过 20',
  compiledPromptTooLong: '编译后的提示词超过 12000 字符，请精简描述',
  mossTextOnly: 'MOSS 当前仅支持文生图，请移除编辑输入',

  // engines/imageModelStatus, mossStatus, qwenStatus
  modelUnregistered: '后端未登记此版本，请更新并重启绘遇',
  modelIdDuplicate: '模型标识重复，请检查后端版本',
  modelInfoInvalid: '模型信息无效，请更新并重启后端',
  mossInfoInvalid: 'MOSS 模型信息无效，请更新并重启后端',
  mossRuntimeInvalid: 'MOSS 原生运行库状态无效，请更新并重启后端',
  mossAccelInvalid: 'MOSS 加速选项无效，请更新并重启后端',
  mossAdaptiveInvalid: 'MOSS 自适应预测能力无效，请更新并重启后端',
  mossErSdeInvalid: 'MOSS 预览采样能力无效，请更新并重启后端',
  mossRemacriInvalid: 'MOSS 超分能力无效，请更新并重启后端',
  mossFlexInvalid: 'MOSS Spectrum 参数能力无效，请更新并重启后端',
  mossPrecisionInvalid: 'MOSS 精度选项无效，请更新并重启后端',
  mossCompileInvalid: 'MOSS 编译选项无效，请更新并重启后端',
  mossFp16Invalid: 'MOSS FP16 权重状态无效，请更新并重启后端',
  mossWeightInvalid: 'MOSS 权重状态无效，请更新并重启后端',
  mossTextWeightInvalid: 'MOSS 文本权重状态无效，请更新并重启后端',
  qwenInfoInvalid: 'Qwen 模型信息无效，请更新并重启后端',

  // engines/localModelIssue
  issueRepairFile: '文件需修复',
  issueVersionMismatch: '版本不匹配',
  issueRepairExt: '扩展待修复',
  issueCheckEnv: '环境待检查',
  issueMissingFile: '缺少文件',
  issuePendingCheck: '待检查',

  // voice/enginePolicy
  irodoriLocalOnly: 'Irodori-TTS 日语发声仅限本机连接。',
  irodoriJapaneseOnly: 'Irodori-TTS 只支持日文发声。中文原文保留，不会自动翻译或换用其他声线。',
  voiceOff: '已关闭',
  voiceSystem: '系统朗读',
  voiceOpenAi: '云端语音接口',
  voiceGptSovitsNative: 'GPT-SoVITS 本机',
  voiceIrodoriNative: 'Irodori-TTS 本机',
  irodoriUnverified: 'Irodori-TTS 尚未通过本机运行检查，请到「语音配置」查看。',
  irodoriUnconfigured: '这个角色尚未启用 Irodori 声线。可前往「语音配置」选择它的日语参考音频。',
} as const

export type AppEnginesMessageKey = keyof typeof messages

export const tAppEngines = createLocaleBook('appEngines', messages, {
  en: () => import('./en/appEngines'),
  ja: () => import('./ja/appEngines'),
})
