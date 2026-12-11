import type { CompanionDetectedEvent } from '@/utils/companionBehavior'
import { CHAT_HISTORY_STORAGE_VERSION } from '@/utils/storageKeys'
import neneCard from '../../runtime-rs/src/chat/cards/nene.json?chat-presentation' with { type: 'json' }
import natsumeCard from '../../runtime-rs/src/chat/cards/natsume.json?chat-presentation' with { type: 'json' }

export interface CharacterConfig {
  id: string
  name: string
  caption: string
  description: string
  image: string
  icon: string
  greeting: string
  greetings?: string[]
  roomCode: string
  roomMood: string
  starters: string[]
  voice: string
  accent: string
  live2dLayout: {
    scale: number
    anchorX: number
    anchorY?: number
    bottomOffset: number
  }
  officialQuote?: string
  officialQuoteCn?: string
  birthday?: string
  bloodType?: string
  height?: string
  threeSizes?: string
}

export const CHARACTERS: Record<string, CharacterConfig> = {
  nene: {
    id: 'nene',
    name: neneCard.data.name,
    caption: '《魔女的夜宴》姬松学园完美女神，暗藏心之碎片契约；极易因羞耻或直球告白陷入慌乱发赤。',
    description: '无论是心之碎片的秘密、工坊绘制还是日常琐事，我都愿意听你说……不过，要是不小心触发了魔女副作用，请、请千万不要一直盯着看！',
    image: '/assets/characters/nene-portrait.webp',
    icon: 'nene',
    greeting: neneCard.data.first_mes,
    roomCode: 'ROOM 01 · MOONLIT LIBRARY',
    roomMood: '姬松学园研究室的夜晚，月光洒在魔导书上，藏着只属于两人的魔法秘密。',
    starters: [
      '今天有点累，想和你安静待一会儿',
      '聊聊收集心之碎片的秘密吧',
      '今晚要不要尝试画一张魔女服的 CG？',
    ],
    voice: 'nene',
    accent: '#b784f6',
    live2dLayout: { scale: 1.1, anchorX: 0.5, bottomOffset: 34 },
    officialQuote: '「……あの、さっきのコト……忘れちゃってくださいね？」',
    officialQuoteCn: '“……那个，刚才发生的事情……请您彻底忘掉好吗？”',
    birthday: '7月21日（巨蟹座）',
    bloodType: 'A型',
    height: '154 cm',
    threeSizes: 'B88 (F-Cup) / W58 / H85',
  },
  natsume: {
    id: 'natsume',
    name: natsumeCard.data.name,
    caption: '《CAFÉ STELLA 与死神之蝶》干练咖啡师，泪痣与酷娇酷妹；毒舌冷幽默下纯情度 100%。',
    description: '坐吧，浓缩黑咖啡和热可可都备好了。今晚是聊咖啡特调还是工坊 CG？……别用那种眼神看我，我又没说不陪你。',
    image: '/assets/characters/natsume-portrait.webp',
    icon: 'natsume',
    greeting: natsumeCard.data.first_mes,
    roomCode: 'ROOM 02 · AFTER HOURS',
    roomMood: '闭店后 Café Stella 的琥珀暖灯，浓郁黑咖啡香与独属于两人的安静时光。',
    starters: [
      '今天不想赶时间，就在这里坐一会儿',
      '昨晚你是不是又通宵打游戏了？',
      '下一张 CG 画雨夜还是黄昏？',
    ],
    voice: 'natsume',
    accent: '#fbb040',
    live2dLayout: { scale: 1, anchorX: 0.5, bottomOffset: 0 },
    officialQuote: '「私を雇えば、もれなく優秀なアルバイトがついてきますよ」',
    officialQuoteCn: '“如果雇佣我的话，就会无条件附赠一名极其优秀的兼职员工哦。”',
    birthday: '8月12日（狮子座）',
    bloodType: 'AB型',
    height: '158 cm',
    threeSizes: 'B82 (C-Cup) / W57 / H82',
  },
}

export const LIVE2D_OUTFITS = [
  { id: 'school', label: '校服', expression: 'expression1' },
  { id: 'casual', label: '常服', expression: 'expression2' },
  { id: 'sleepwear', label: '睡衣', expression: 'expression3' },
  { id: 'cosplay', label: 'COS 服', expression: 'expression4' },
  { id: 'witch', label: '魔女服', expression: 'expression5' },
] as const

type Live2DOutfitId = typeof LIVE2D_OUTFITS[number]['id']
export const DEFAULT_LIVE2D_OUTFIT: Live2DOutfitId = 'school'

/** 夏目只有源模型自带的咖啡店制服；互动 motion 的临时叠层不属于可选换装。 */
export const NATSUME_OUTFITS = [
  {
    id: 'natsume-cafe', label: '咖啡店制服',
  },
] as const

type NatsumeOutfitId = typeof NATSUME_OUTFITS[number]['id']
export const DEFAULT_NATSUME_OUTFIT: NatsumeOutfitId = 'natsume-cafe'

export const STORAGE_KEY = 'aics_chat_v1'
export const STORAGE_VERSION = CHAT_HISTORY_STORAGE_VERSION
export const MAX_LOCAL_MESSAGES = 120

export function createMessageId(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return 'm-' + globalThis.crypto.randomUUID()
  }
  return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/** 陪伴模式确定性台词：无操作提醒、归来欢迎与事件播报（不调用 LLM，离线可用）。 */
type CompanionEventLines = Record<CompanionDetectedEvent, string[]>

const COMPANION_LINES: Record<string, { idle: string[]; return: string[]; events: CompanionEventLines }> = {
  nene: {
    idle: [
      '……那个，你还在忙吗？如果累了的话，休息一下也没关系的哦。',
      '都过去这么久了……要不要稍微说说话？当然，静静待着也很好。',
      '我一直在旁边陪着你……不过，偶尔也看看我，好吗？',
    ],
    return: [
      '欢迎回来。……我一直都在这里哦。',
      '你回来啦。刚才，有好好休息吗？',
    ],
    events: {
      'image-ready': ['新图做好啦！要去任务中心看看吗？', '出图完成了哦，任务中心里可以查看成片。'],
      'studio-inspiration': ['灵感笔记翻到新点子啦？快画出来给我看看！', '这个组合听起来很有意思呢，我在这边等你出图哦。'],
      'service-back': ['服务恢复啦，一切又回到正轨了。', '刚才是有点手忙脚乱……现在没事了哦。'],
      'service-down': ['呜……有服务好像掉线了，要不要去控制面板看看？', '好像有哪里断开了……我来提醒你一下。'],
      'image-files-ready': ['原生绘图的入口文件准备好了，模型会在生成时继续检查。'],
      'image-files-missing': ['原生绘图的入口文件需要检查，要去控制面板看看吗？'],
    },
  },
  natsume: {
    idle: [
      '……忙得都忘了这边还有个人？咖啡我帮你续好了。',
      '这么安静，还以为你睡着了。没事，我守着店呢。',
      '喂，我可不会一直干等下去。……开玩笑的，慢慢忙。',
    ],
    return: [
      '回来了？正好，热饮还温着。',
      '哦，回来了。……也不是特别在等你。',
    ],
    events: {
      'image-ready': ['图出好了。去任务中心看看？', '新图做好了。任务中心里验收一下？'],
      'studio-inspiration': ['我的灵感笔记派上用场了？选好就动笔吧。', '唔，这次抽到的氛围不错，很期待成片。'],
      'service-back': ['服务回来了。刚才是虚惊一场？', '后端恢复了。早该如此。'],
      'service-down': ['有服务掉线了。控制面板去看看？', '连接断了。……要我盯着恢复吗？'],
      'image-files-ready': ['原生绘图入口文件齐了。模型等生成时再检查。'],
      'image-files-missing': ['原生绘图入口文件有缺失。控制面板去检查一下。'],
    },
  },
}

export function pickCompanionLine(
  characterId: string,
  kind: 'idle' | 'return' | 'event',
  offset = 0,
  eventKind?: CompanionDetectedEvent,
): string {
  const character = COMPANION_LINES[characterId]
  let lines: string[] | undefined
  if (kind === 'event' && eventKind) {
    lines = character?.events?.[eventKind]
  } else if (kind === 'idle' || kind === 'return') {
    lines = character?.[kind]
  }
  if (!lines || !lines.length) {
    if (kind === 'idle') return '……我在这里哦。'
    if (kind === 'return') return '欢迎回来。'
    return '有件事想告诉你……'
  }
  return lines[((Math.abs(offset) % lines.length) + lines.length) % lines.length]
}
