import { createLocaleBook } from './runtime'

const messages = {
  // capabilities
  exprSmile: '微笑',
  exprLaugh: '大笑',
  exprSurprised: '惊讶',
  exprRelieved: '安心',
  exprAngry: '生气',
  exprSad: '难过',
  exprNervous: '紧张',
  exprShy: '害羞',
  exprStarry: '星星眼',
  exprPout: '嘟嘴',
  motionNod: '点点头',
  motionShake: '摇摇头',
  motionTilt: '歪歪头',
  motionFlinch: '吓一跳',
  motionBounce: '开心蹦跳',
  motionDroop: '垂头丧气',

  // ikiFile
  unsupportedFileType: '仅支持 .iki 模型文件或分层 .psd 文件。',

  // ikiPlayerRuntime
  loadSuperseded: '模型加载已被新请求中断。',
  atlasLoadFailed: 'Iki 图集未能完整加载，请检查拆件包尺寸或图形环境。',

  // ikiLoader
  psdInvalidSize: 'PSD 画布尺寸无效，无法解析。',
  psdNoVisibleLayers: '这份 PSD 中没有可用的可见像素图层。',
  warnMissingHairFront: '缺少 hair_front 图层，侧发图层已跳过。',
  layerFace: 'face（脸部）',
  layerEyeL: 'eye_L（左眼）',
  layerEyeR: 'eye_R（右眼）',
  layerMouth: 'mouth（嘴巴）',
  sourcePsd: 'PSD',
  sourceRig: '拆件包',
  missingRequiredLayers: '{source}缺少 Iki 必需图层：{layers}。请补齐图层，或直接导入 .iki 模型。',
  emptyRequiredLayer: '必需图层（face / eye_L / eye_R / mouth）存在空白像素，无法自动绑骨。',
  psdAtlasOverflow: '图层纹理图集尺寸超出 {maxSide}px 上限，请先缩小 PSD 分辨率后再导入。',
  psdCanvasFailed: '无法创建 2D 画布以打包纹理图集。',
  warnSkippedLayers: '已忽略 {count} 个未匹配图层（{sample}{more}）。',
  warnSkippedMore: ' 等',

  // bananaRigModel
  bananaAtlasOverflow: '拆件包纹理无法放入 4096px 图集，请缩小部件后再导入。',
  bananaAtlasContextFailed: '无法创建拆件包图集。',
  bananaAtlasEncodeFailed: '拆件包图集编码失败。',
  bananaAtlasReadFailed: '拆件包图集读取失败。',
  bananaRigWarning: '保留独立图层与局部遮罩；发丝、衣饰及手臂使用绘遇的多段摆动与待机弹簧，不是原项目逐帧复刻。',

  // bananaRigImport
  rigPivotInvalid: '拆件包支点必须是画布上的归一化坐标。',
  rigManifestInvalid: '拆件包清单格式无效。',
  rigGeometryInvalid: '拆件包画布尺寸、图层顺序或坐标无效。',
  rigSelectModelDir: '请选择拆件包的 model 文件夹，不要选择项目上层目录。',
  rigInvalidPath: '拆件包包含无效路径，请使用文件夹导入。',
  rigDuplicatePath: '拆件包中有重复的文件路径。',
  rigManifestCount: '拆件包须包含唯一的 rig.json 和同目录下的 parts 文件夹。',
  rigManifestSize: '拆件包清单为空或超出限制。',
  rigCanvasPixels: '拆件包画布超出 150 万像素，请统一缩放母版和部件。',
  rigPartCount: '拆件包须包含 1–{max} 个部件。',
  rigPartIdInvalid: '拆件包包含重复或无效的部件编号。',
  rigPartSrcInvalid: '部件 {id} 必须引用 parts 内的本地 PNG。',
  rigPartFileMissing: '缺少部件图片：{name}。',
  rigPartOpacityInvalid: '部件 {id} 的不透明度无效。',
  rigPartMaskInvalid: '部件 {id} 引用了无效遮罩。',
  rigPackageLimit: '拆件包图片或网格总量超出预览限制。',
  baseFace: '脸部',
  baseEyeL: '左眼',
  baseEyeR: '右眼',
  baseMouth: '闭嘴口型',
  rigMissingBase: '拆件包缺少{label}底层。',
  rigMaskNested: '部件 {id} 的遮罩不存在或不支持嵌套。',
  rigDefaultName: 'Banana 3 立绘',
  rigImageReadFailed: '无法读取拆件包图片。',
  rigPngSizeMismatch: '部件 {id} 的 PNG 尺寸与清单不符。',
  rigDecodeSizeMismatch: '部件 {id} 的解码尺寸与清单不符。',
} as const

export type Anime25dMessageKey = keyof typeof messages

export const tAnime25d = createLocaleBook('anime25d', messages, {
  en: () => import('./en/anime25d'),
  ja: () => import('./ja/anime25d'),
})
