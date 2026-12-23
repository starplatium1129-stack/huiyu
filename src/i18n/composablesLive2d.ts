import { createLocaleBook } from './runtime.ts'

const messages = {
  // context.ts
  catalogFormatInvalid: 'Live2D 状态响应格式无效',

  // interactions.ts
  playingHint: '正在播放：{text}',
  connected: 'Live2D 已连接',
  motionInProgress: '这个动作正在进行中',
  motionStartFailed: '动作没有启动，请重试',
  motionNotStarted: 'Live2D 动作未启动',
  motionStartFailedDetail: '未能启动 {group}',
  modelLoadingWait: '动态立绘尚未加载完成，请稍后再试',
  loadModelFirst: '先加载动态立绘，再试试互动动作',
  characterHidden: '角色当前已暂停显示，恢复显示后再试',
  reducedMotionBlocked: '已启用减少动态效果；在设置中恢复动态效果后可播放动作',
  characterSpeaking: '角色正在说话，等语音结束后再试',
  motionStartingWait: '动作正在启动，请稍等',
  interactionLocked: '这个互动尚未解锁，先多陪伴她一会儿吧',
  affectionBonus: '“{text}” (好感度+{bonus})',
  quotedLine: '“{text}”',
  startingMotion: '正在启动动作…',
  motionStartTimeout: '动作启动超时',
  motionStartTimeoutHint: '动作启动超时，可在设置中重新加载动态立绘',
  motionUnavailableHint: '动作暂时不可用，请重试',
  motionUnavailable: 'Live2D 动作暂不可用',
  noClickInteraction: '当前模型未配置点击互动',
  motionMissing: '当前角色没有这个动作，请选择菜单中的可用动作',

  // lifecycle.ts
  connectionChanged: '服务连接已变化；连接恢复后可重新检查模型资源。',
  initFailed: 'Live2D 初始化失败',
  adaptFailed: 'Live2D 适配失败',
  profileNoBrowserFallback: '当前 Profile 不支持原生回退后的浏览器后端',
  nativeFallbackReason: '原生 Live2D 初始化失败，已回退到浏览器渲染：{message}',
  contextLost: 'Live2D 图形上下文已暂停',
  notReady: 'Live2D 未就绪',
  useBrowserBackend: '此模型使用浏览器渲染',
  staticPortrait: '静态立绘',
  unregisteredCharacter: '角色或外观未在陪伴注册表登记',
  checking: '检查 Live2D…',
  backendUnsupported: 'Live2D 适配配置不支持 {backend} 后端',
  enable: '启用 Live2D',
  clickToDownload: '点击后才下载并加载动态模型',
  checkingAssets: '检查 Live2D 资源…',
  restartRequired: '重启后可用',
  restartRequiredDetail: 'Live2D 角色包已通过校验，请重启绘遇加载。',
  extNeedsUpdate: 'Live2D 扩展需更新',
  extMissing: 'Live2D 扩展未安装',
  extInstallGuide: '请在角色外观设置中下载并解压内置 Live2D 角色扩展包后重启绘遇。',
  assetsNotReady: 'Live2D 资源未就绪',
  assetsNotReadyDetail: '模型资源缺失或尚未准备好；补齐后可点击重新检查。',
  releasedClickReload: '动态模型已释放；点击可重新加载',
  leaving: '正在道别…',
  leavingDetail: '播放告别动作后释放资源',
  loadTimeout: 'Live2D 加载超时',
  loadTimeoutDetail: '模型在 20 秒内没有完成初始化',
  loading: 'Live2D 加载中…',
  renderStopped: 'Live2D 渲染已停止',
  motionOrOutfitUnavailable: 'Live2D 动作或换装暂不可用',
  modelLoadFailed: 'Live2D 模型加载失败',
  outfitUnavailable: 'Live2D 换装暂不可用',
  noExpressionApi: '当前运行库未提供 Expression 接口',
  outfitIncomplete: 'Live2D 换装未完成',
  expressionRejected: '模型拒绝了 {label} Expression',

  // useLive2D.ts
  layoutFailed: 'Live2D 布局失败',
  modelNotReadyYet: '动态立绘尚未就绪，加载完成后再试',
  reducedMotionExpression: '已启用减少动态效果；在设置中恢复动态效果后可切换表情',
  emotionParamNotReady: '当前角色的情绪参数尚未就绪，请重新加载立绘',
  expressionRejectedHint: '模型没有接受这次表情切换，请重新加载立绘后再试',
  expressionUnavailable: '表情暂时不可用，请重新加载立绘后再试',
} as const

export type ComposablesLive2dMessageKey = keyof typeof messages

export const tComposablesLive2d = createLocaleBook('composablesLive2d', messages, {
  en: () => import('./en/composablesLive2d.ts'),
  ja: () => import('./ja/composablesLive2d.ts'),
})
