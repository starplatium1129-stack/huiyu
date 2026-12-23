import { createLocaleBook } from './runtime'

const messages = {
  invalidImageFile: '请选择有效的图片文件 (PNG, JPG, WebP)',

  // Outfit presets
  presetBikiniLabel: '夏日比基尼',
  presetBikiniDesc: '白色荷叶边系带比基尼泳装，清爽夏日风',
  presetNudeLabel: '私密纯粹形态',
  presetNudeDesc: '完全剥离衣物，纯粹原生肌肤形态',
  presetEveningDressLabel: '纯白晚礼服',
  presetEveningDressDesc: '优雅露肩丝绸晚礼服，华丽高贵',
  presetBunnyLabel: '性感兔女郎',
  presetBunnyDesc: '漆皮紧身兔女郎服，兔耳与领结',
  presetMaidLabel: '古典女仆装',
  presetMaidDesc: '黑白荷叶边围裙女仆装与女仆发箍',
  presetTrenchLabel: '秋日风衣私服',
  presetTrenchDesc: '米色休闲风衣与针织打底，温柔日常',
  presetSailorLabel: '清爽水手服',
  presetSailorDesc: '绀色百褶裙日系水手校服',
  presetYukataLabel: '和风碎花浴衣',
  presetYukataDesc: '传统日式花纹浴衣与宽腰带',
  presetNightgownLabel: '丝绸吊带睡衣',
  presetNightgownDesc: '慵懒蕾丝边吊带睡裙',

  // Preparation
  prepConnectionChanged: '图片连接已变化，请重新确认后换装',
  prepNeedImage: '请先上传或选择需要换装的图片',
  prepNeedMask: '请先在图片上涂出需要换装的区域，按住 Shift 或右键可擦除保护区',
  prepFailed: '图片或遮罩准备失败，请重试',

  // Live preview
  liveUploadFailed: '预览图片准备失败',
  liveSketchCanvasError: '无法创建草图画布',
  liveSketchExportError: '导出草图失败',
  liveDrawHint: '画一笔，松开后预览',
  liveUpdatedLora: '已更新 · 8 步试画（含角色 LoRA）',
  liveUpdated: '已更新 · 8 步试画',
  liveNoImage: '没有收到可用的预览图片',
  liveFailedSketch: '试画失败，草图已保留。可继续修改或切回局部重绘。',
  liveFailedInpaint: '试画失败，原图和遮罩已保留，可继续重绘。',
  livePreparingSketch: '正在准备草图…',
  livePreparingMask: '正在准备原图和遮罩…',
  liveReadSketchBaseError: '无法读取草图底图',
  liveReadOriginalError: '无法读取重绘原图',
  liveConnectionReplaced: '图片连接已更换',
  liveSubmitting: '正在提交试画…',
  liveQueued: '试画已提交，等待出图…',
  liveReading: '正在读取试画…',
  liveReleaseToPreview: '松笔后开始试画',
  liveNeedPrompt: '先写下希望看到的内容',
  liveWaiting: '等待试画…',
} as const

export type InpaintRuntimeMessageKey = keyof typeof messages

export const tInpaintRuntime = createLocaleBook('inpaintRuntime', messages, {
  en: () => import('./en/inpaintRuntime'),
  ja: () => import('./ja/inpaintRuntime'),
})
