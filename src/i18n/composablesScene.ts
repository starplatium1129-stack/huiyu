import { createLocaleBook } from './runtime.ts'

const messages = {
  // catalogFields.ts
  portraitPending: '立绘待补',

  // directorScenes.ts
  origEngineUnavailable: '原引擎当前不可用，请先选择支持的角色与引擎',
  origSizeInvalid: '原画幅记录无效，保留当前画幅',
  origCheckpointUnavailable: '原底模 {modelId} 当前不可用，保留当前底模',
  noCheckpointRecorded: '未记录底模，保留当前底模',
  origCheckpointUnconfirmed: '原底模 {modelId} 尚未确认可用，请核对后生成',
  origSizeUnsupported: '原画幅 {size} 不受当前底模支持，请调整后生成',
  origCharLoraUnconfirmed: '原角色 LoRA 尚未确认可用，请核对后生成',
  origStyleLoraUnconfirmed: '原风格 LoRA {id} 尚未确认可用，请核对后生成',
  promptRecompileNote: '提示词将按当前规则重新编译，画面可能与原图不同',
  vramBase: '最终 {width}×{height} · {mp} MP',
  vramDanger: ' · 16G 显存可能 OOM',
  vramWarn: ' · 接近 16G 上限',
  resBase: '基础 {width}×{height} · {mp} MP',
  resDanger: ' · SDXL 人物结构风险高',
  resWarn: ' · SDXL 人物结构风险偏高',

  // useCharacterBlueprints.ts
  outfitPageInvalid: '服装目录分页无效',

  // useDirectorCatalog.ts
  outfitNeneWitch: '宁宁 · 经典魔女服',
  outfitNeneVirginKiller: '宁宁 · 纯白露背毛衣',
  outfitNeneSheerBunny: '宁宁 · 半透情趣兔女郎',
  outfitNeneFrontTieBikini: '宁宁 · 前系带条纹比基尼',
  outfitNeneSanta: '宁宁 · 露肩雪绒圣诞装',
  outfitNeneSchool: '宁宁 · 学院制服',
  outfitNeneSailor: '宁宁 · 水手制服',
  outfitNeneBluePajamas: '宁宁 · 蓝色睡衣',
  outfitNeneGreenSleepwear: '宁宁 · 绿色睡衣',
  outfitNatsumeQipao: '夏目 · 官方旗袍',
  outfitNatsumeVirginKiller: '夏目 · 黑色修身露背毛衣',
  outfitNatsumeGlossyBunny: '夏目 · 黑色漆皮兔女郎',
  outfitNatsumeCrissCrossBikini: '夏目 · 黑色缠腰绑带水着',
  outfitNatsumeVelvetSanta: '夏目 · 抹胸红丝绒圣诞裙',
  outfitNatsumeCafe: '夏目 · 咖啡店制服',
  outfitNatsumeMaid: '夏目 · 女仆服',
  outfitNatsumeSleepwear: '夏目 · 睡衣',
  r18Nene: '宁宁 R18',
  r18Natsume: '夏目 R18',

  // useDirectorEngine.ts
  sdRetiredNotice: 'SD 新生成已退役，旧作品与配方仍可查看；请选择 Anima 或 Krea 2',
  dualUnsupported: '当前绘图路径暂不支持旧双角色配置，请重新选择单个角色',
  saveEngineFailed: '绘图引擎设置保存失败',
  switchedAnimaNoLora: '已切换到 Anima（无角色 LoRA）',
  switchedAnimaLora: '已切换到 Anima（按角色配置加载 LoRA）',
  switchedKrea2: '已切换到 Krea 2（自然语言、无角色 LoRA，身份不保证）',
  drawingInProgress: '正在绘制…',
  sdStopped: '已停止',
  sdDisconnected: 'SD 未连接',
  engineDisconnected: '{engine} 未连接',
  sdReconnected: 'SD 已重新连接',
  sdStillDisconnected: 'SD 仍未连接，请检查控制面板',
  autoSampler: '自动采样',
  configCannotGenerate: '当前绘图配置无法生成',

  // useDirectorPopular.ts
  restoringStudioModels: '正在恢复工作室模型与 LoRA…',
  switchedStudioNoLora: '已切回工作室角色（无角色 LoRA）',
  switchedStudioLora: '已切回工作室角色（宁宁 / 夏目 LoRA 路径）',
  switchedPopular: '已切换到热门角色，保留当前底模',
  busyWaitSceneLoad: '生成进行中，完成或停止后再载入场景',
  loadedGeneratedScene: '已载入生成场景；{notes}',
  recipeLoadFailed: '生成配方无法载入',
  blueprintSelected: '已选用场景「{title}」，服装/镜头/光照已自动适配',
  preparedModelUnregistered: '准备的底模尚未登记，请回到控制室重新检查',
  modelCheckFailed: '底模可用性检查未完成，当前选择已保留，请回到控制室重新检查',
  preparedModelUnavailable: '准备的底模当前不可用或不适用于当前角色，请回到控制室重新检查',
  preparedModelSelected: '已选用刚确认可用的绘图模型',
  routeAdopted: '已采用{title}',

  // useSceneExplorerFilters.ts
  charNene: '宁宁',
  charNatsume: '夏目',
  railNeneTitle: '宁宁的月光秘密',
  railNeneSubtitle: '图书馆 · 樱色 · 魔女',
  railNeneAlt: '宁宁在月光书房里写手帖，猫咪蜷在桌边',
  railNatsumeTitle: '夏目的夜灯关心',
  railNatsumeSubtitle: '咖啡馆 · 雨夜 · 琥珀',
  railNatsumeAlt: '夏目捧着热饮坐在雨夜咖啡馆里',
  railSummerTitle: '夏日远行',
  railSummerSubtitle: '海风 · 黄昏 · 纪念',
  railSummerAlt: '宁宁与夏目坐在夏日海边，分享手绘风景与饮料',

  // useShowcaseAlbums.ts
  themeSchool: '校园',
  themeDaily: '日常',
  themeRomance: '恋爱',
  themeTravel: '旅行',
  themeFestival: '祭典・节日',
  themeIntimate: '亲密',
  themeOfficialCg: '官方CG灵感',
  themeAction: '战斗',
} as const

export type ComposablesSceneMessageKey = keyof typeof messages

export const tComposablesScene = createLocaleBook('composablesScene', messages, {
  en: () => import('./en/composablesScene.ts'),
  ja: () => import('./ja/composablesScene.ts'),
})
