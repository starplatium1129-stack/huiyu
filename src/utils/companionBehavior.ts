/**
 * 陪伴事件检测器（纯 TS，无 DOM）。
 *
 * 职责：把已确认任务结果与服务状态快照的差异
 * 翻译成 Companion 可播报的事件。只做确定性对比，不发起任何请求、
 * 不调用 LLM；轮询与入队由调用方负责。
 */

export interface CompanionTaskSnapshot {
  id: string
  createdAt: number
  ready: boolean
}
type CompanionServicesSnapshot = Partial<Record<'comfy' | 'tts' | 'ollama' | 'llama', boolean>>

interface CompanionEventSnapshot {
  observedAt: number
  /** null means the read failed, so retain the previous successful baseline. */
  tasks: readonly CompanionTaskSnapshot[] | null
  services: CompanionServicesSnapshot | null
  /** Native status checks entry files only, never a successful model load. */
  nativeFiles?: boolean | null
}

export type CompanionDetectedEvent = 'image-ready' | 'studio-inspiration' | 'service-back' | 'service-down' | 'image-files-ready' | 'image-files-missing'

interface CompanionEventDetector {
  /**
   * 喂入最新快照，返回与上一份快照相比新检测到的事件。
   * 首次调用只建立基线，不产生事件。
   */
  ingest(snapshot: CompanionEventSnapshot): CompanionDetectedEvent[]
  /** 重置基线（窗口重载后避免重复播报） */
  reset(): void
}

export function createCompanionEventDetector(): CompanionEventDetector {
  let tasks: Map<string, CompanionTaskSnapshot> | null = null
  let services: CompanionServicesSnapshot = {}
  let since = 0, nativeFiles: boolean | null = null
  const notified = new Set<string>()

  function ingest(snapshot: CompanionEventSnapshot): CompanionDetectedEvent[] {
    const events: CompanionDetectedEvent[] = []
    if (snapshot.tasks !== null) {
      if (tasks === null) since = snapshot.observedAt
      for (const task of snapshot.tasks) {
        const prior = tasks?.get(task.id)
        if (task.ready && !notified.has(task.id)) {
          // Historical reads can reintroduce old IDs; only transitions or tasks
          // created after the first snapshot can announce a new result.
          if (tasks !== null && (prior ? !prior.ready : task.createdAt > since)) events.push('image-ready')
          notified.add(task.id)
        }
      }
      tasks = new Map(snapshot.tasks.map(task => [task.id, { ...task }]))
      while (notified.size > 256) notified.delete(notified.values().next().value!)
    }
    if (snapshot.services !== null) {
      for (const key of Object.keys(snapshot.services) as Array<keyof CompanionServicesSnapshot>) {
        const was = services[key], now = snapshot.services[key]
        if (was === false && now === true) events.push('service-back')
        else if (was === true && now === false) events.push('service-down')
      }
      services = { ...snapshot.services }
    }
    if (snapshot.nativeFiles !== undefined) {
      if (nativeFiles !== null && snapshot.nativeFiles !== null && nativeFiles !== snapshot.nativeFiles)
        events.push(snapshot.nativeFiles ? 'image-files-ready' : 'image-files-missing')
      nativeFiles = snapshot.nativeFiles
    }
    return [...new Set(events)]
  }

  function reset(): void {
    tasks = null; services = {}; since = 0; nativeFiles = null; notified.clear()
  }

  return { ingest, reset }
}

/** 事件 → 跳转的 Atelier 路由（供 UI 点击气泡时使用）。 */
export const EVENT_ROUTE: Record<CompanionDetectedEvent, string> = {
  'image-ready': '/gallery?tasks=inbox',
  'studio-inspiration': '/prompt-builder',
  'service-back': '/control',
  'service-down': '/control',
  'image-files-ready': '/control',
  'image-files-missing': '/control',
}

/** 事件 → 系统通知标题（供 desktopBridge.notify 使用）。 */
export const EVENT_NOTIFY_TITLE: Record<CompanionDetectedEvent, string> = {
  'image-ready': '图片生成完成',
  'studio-inspiration': '画室灵感更新',
  'service-back': '服务恢复',
  'service-down': '服务掉线',
  'image-files-ready': '原生绘图入口文件已准备',
  'image-files-missing': '原生绘图入口文件待检查',
}

/**
 * 陪伴行为状态机（纯 TS，无 DOM）。
 *
 * 职责：用户无操作提醒、安静时段、提醒冷却与常驻气泡队列（勿扰优先级）。
 * 只负责确定性策略：不产生不可预测的情绪累积，不调用 LLM，不触达 TTS。
 * 台词与 UI 展示由调用方（CompanionView）负责。
 */

interface CompanionBehaviorConfig {
  /** 主动行为总开关（无操作提醒、常驻气泡、事件播报） */
  enabled: boolean
  /** 勿扰：暂停一切主动气泡出队；队列保留，关闭勿扰后继续 */
  dnd: boolean
  /** 无操作多少分钟后触发提醒；0 表示关闭提醒 */
  idleMinutes: number
  /** 一次提醒后多久内不再提醒 */
  cooldownMinutes: number
  /** 安静时段开始（0-23 小时，本地时间）；quietEnd 之前都安静 */
  quietStartHour: number
  /** 安静时段结束（0-23 小时，本地时间） */
  quietEndHour: number
  /** 气泡队列容量 */
  queueLimit: number
  /** 同类事件（出图/训练/服务）最短播报间隔 */
  eventCooldownMinutes: number
}

type CompanionEventKind = CompanionDetectedEvent

export interface CompanionReminder {
  /** 提醒标识（入队时分配） */
  id: string
  /** 入队时间（epoch ms） */
  at: number
  /** 提醒种类，UI 可据此选择样式 */
  kind: 'idle' | 'return' | 'event'
  /** 事件提醒的具体事件（kind === 'event' 时有效），UI 可据此跳转 */
  eventKind?: CompanionEventKind
  /** 台词内容（由调用方提供，按当前角色选择） */
  line: string
}

interface CompanionBehaviorHandle {
  /** 记录一次用户活动（输入、点击、交互等），重置 idle 计时 */
  noteActivity(now?: number): void
  /**
   * 推进状态机。返回本次 tick 新入队的提醒（无则 null）。
   * 只有 enabled 且不在安静时段、冷却已过、idle 超时才产出 idle 提醒；
   * return 提醒由调用方显式 noteReturn() 触发，不受 idle/冷却约束，
   * 但受安静时段与 dnd 约束。
   */
  tick(now?: number): CompanionReminder | null
  /** 角色回到前台/窗口重新可见时入队一条"回来"气泡（受安静时段与 dnd 约束） */
  noteReturn(line: string, now?: number): CompanionReminder | null
  /**
   * 入队一条事件播报（出图/训练/服务事件，受安静时段与 dnd 约束）。
   * 同类事件按 eventCooldownMinutes 节流，避免轮询重复触发；
   * 事件不消耗 idle 提醒冷却。
   */
  noteEvent(eventKind: CompanionEventKind, line: string, now?: number): CompanionReminder | null
  /** 当前是否处于安静时段 */
  inQuietHours(now?: number): boolean
  /** 待展示队列（FIFO） */
  pending(): readonly CompanionReminder[]
  /** 移除指定提醒（用户手动关闭） */
  dismiss(id: string): void
  /** 清空队列 */
  clear(): void
  /** 替换配置（保留队列与 lastActivity） */
  setConfig(patch: Partial<CompanionBehaviorConfig>): void
  config(): Readonly<CompanionBehaviorConfig>
}

const DEFAULT_COMPANION_CONFIG: CompanionBehaviorConfig = {
  enabled: true,
  dnd: false,
  idleMinutes: 30,
  cooldownMinutes: 20,
  quietStartHour: 23,
  quietEndHour: 8,
  queueLimit: 3,
  eventCooldownMinutes: 10,
}

export function normalizeCompanionConfig(raw: unknown): CompanionBehaviorConfig {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    enabled: value.enabled !== false,
    dnd: value.dnd === true,
    idleMinutes: clampInt(value.idleMinutes, 0, 24 * 60, DEFAULT_COMPANION_CONFIG.idleMinutes),
    cooldownMinutes: clampInt(value.cooldownMinutes, 0, 24 * 60, DEFAULT_COMPANION_CONFIG.cooldownMinutes),
    quietStartHour: clampInt(value.quietStartHour, 0, 23, DEFAULT_COMPANION_CONFIG.quietStartHour),
    quietEndHour: clampInt(value.quietEndHour, 0, 23, DEFAULT_COMPANION_CONFIG.quietEndHour),
    queueLimit: clampInt(value.queueLimit, 1, 20, DEFAULT_COMPANION_CONFIG.queueLimit),
    eventCooldownMinutes: clampInt(value.eventCooldownMinutes, 0, 24 * 60, DEFAULT_COMPANION_CONFIG.eventCooldownMinutes),
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value == null || value === '' || typeof value === 'boolean') return fallback
  const number = Number(value)
  if (!Number.isInteger(number)) return fallback
  return Math.max(min, Math.min(max, number))
}

function hourOf(date: Date): number {
  return date.getHours()
}

/** 安静时段可能跨天（23:00-08:00），也可能在同一天内（08:00-23:00）。 */
function isInQuietHours(
  now: number,
  quietStartHour: number,
  quietEndHour: number,
): boolean {
  const hour = hourOf(new Date(now))
  if (quietStartHour === quietEndHour) return false
  if (quietStartHour < quietEndHour) {
    return hour >= quietStartHour && hour < quietEndHour
  }
  return hour >= quietStartHour || hour < quietEndHour
}

let nextReminderId = 0

function createReminderId(): string {
  nextReminderId += 1
  return `r-${Date.now().toString(36)}-${nextReminderId}`
}

export function createCompanionBehavior(
  rawConfig: unknown = DEFAULT_COMPANION_CONFIG,
): CompanionBehaviorHandle {
  const config = normalizeCompanionConfig(rawConfig)
  const queue: CompanionReminder[] = []
  const lastEventAt = new Map<CompanionEventKind, number>()
  let lastActivity = Date.now()
  let lastReminderAt = Number.NEGATIVE_INFINITY

  function noteActivity(now = Date.now()): void {
    lastActivity = now
  }

  function canProduce(now: number): boolean {
    return config.enabled && !config.dnd && !isInQuietHours(now, config.quietStartHour, config.quietEndHour)
  }

  function enqueue(kind: 'idle' | 'return' | 'event', line: string, now: number, eventKind?: CompanionEventKind): CompanionReminder {
    const reminder: CompanionReminder = { id: createReminderId(), at: now, kind, line, ...(eventKind ? { eventKind } : {}) }
    queue.push(reminder)
    if (queue.length > config.queueLimit) queue.splice(0, queue.length - config.queueLimit)
    return reminder
  }

  function tick(now = Date.now()): CompanionReminder | null {
    if (!canProduce(now)) return null
    if (config.idleMinutes <= 0) return null
    const idleMs = (now - lastActivity) / 60000
    if (idleMs < config.idleMinutes) return null
    if (now - lastReminderAt < config.cooldownMinutes * 60000) return null
    lastReminderAt = now
    return enqueue('idle', '', now)
  }

  function noteReturn(line: string, now = Date.now()): CompanionReminder | null {
    if (!canProduce(now)) return null
    lastReminderAt = now
    return enqueue('return', line, now)
  }

  function noteEvent(eventKind: CompanionEventKind, line: string, now = Date.now()): CompanionReminder | null {
    if (!canProduce(now)) return null
    const lastAt = lastEventAt.get(eventKind) ?? Number.NEGATIVE_INFINITY
    if (now - lastAt < config.eventCooldownMinutes * 60000) return null
    lastEventAt.set(eventKind, now)
    return enqueue('event', line, now, eventKind)
  }

  function dismiss(id: string): void {
    const index = queue.findIndex(reminder => reminder.id === id)
    if (index >= 0) queue.splice(index, 1)
  }

  return {
    noteActivity,
    tick,
    noteReturn,
    noteEvent,
    inQuietHours: (now = Date.now()) => isInQuietHours(now, config.quietStartHour, config.quietEndHour),
    pending: () => queue.slice(),
    dismiss,
    clear: () => { queue.length = 0 },
    setConfig: patch => {
      Object.assign(config, normalizeCompanionConfig({ ...config, ...patch }))
      if (queue.length > config.queueLimit) queue.splice(0, queue.length - config.queueLimit)
    },
    config: () => ({ ...config }),
  }
}

/**
 * 环境感知问候（纯 TS，无 DOM）。
 *
 * 让角色感知"现在是几点、今天星期几"，在窗口重新可见或时间片切换时
 * 给出确定性台词。不调用 LLM、不联网；时间片与台词表在下方定义。
 */

type EnvironmentTimeSlot =
  | 'late-night'   // 0:00 - 5:00  深夜
  | 'early-morning' // 5:00 - 9:00  清晨
  | 'morning'      // 9:00 - 12:00 上午
  | 'noon'         // 12:00 - 14:00 正午
  | 'afternoon'    // 14:00 - 18:00 下午
  | 'evening'      // 18:00 - 21:00 傍晚
  | 'night'        // 21:00 - 24:00 夜晚

function timeSlotOf(date: Date): EnvironmentTimeSlot {
  const hour = date.getHours()
  if (hour < 5) return 'late-night'
  if (hour < 9) return 'early-morning'
  if (hour < 12) return 'morning'
  if (hour < 14) return 'noon'
  if (hour < 18) return 'afternoon'
  if (hour < 21) return 'evening'
  return 'night'
}

function isWeekend(date: Date): boolean {
  const day = date.getDay()
  return day === 0 || day === 6
}

interface EnvironmentGreeting {
  slot: EnvironmentTimeSlot
  weekend: boolean
  line: string
}

const SLOT_LABEL: Record<EnvironmentTimeSlot, string> = {
  'late-night': '深夜',
  'early-morning': '清晨',
  morning: '上午',
  noon: '正午',
  afternoon: '下午',
  evening: '傍晚',
  night: '夜晚',
}

function slotLabel(slot: EnvironmentTimeSlot): string {
  return SLOT_LABEL[slot]
}

/** 角色环境台词表：每时间片若干句，周末优先取 weekend 条目。 */
const ENVIRONMENT_LINES: Record<string, {
  weekday: Record<EnvironmentTimeSlot, string[]>
  weekend: Record<EnvironmentTimeSlot, string[]>
}> = {
  nene: {
    weekday: {
      'late-night': ['都这么晚啦……还不休息的话，我会担心的。', '夜深了。要是睡不着，我陪你聊聊天吧。'],
      'early-morning': ['早上好。……昨晚睡得好吗？', '清晨的阳光很不错呢。今天也一起加油吧。'],
      morning: ['上午好。有什么想做的事，都可以告诉我。', '今天上午的计划是什么？我帮你记着。'],
      noon: ['中午啦。记得好好吃饭，别又凑合。', '午休时间……要一起休息一会儿吗？'],
      afternoon: ['下午好。要不要喝点什么，歇一歇？', '下午的阳光有点懒洋洋的……你想做什么？'],
      evening: ['傍晚了呢。今天辛苦了，剩下的时间放松一下吧。', '夕阳很好看……要一起看看吗？'],
      night: ['晚上好。今天过得怎么样？', '夜晚最适合说悄悄话了。'],
    },
    weekend: {
      'late-night': ['周末的深夜……反而更睡不着了呢。', '明天不用早起，可以多聊一会儿。'],
      'early-morning': ['周末的早上，想睡懒觉也完全可以哦。', '今天不用赶时间……慢慢来。'],
      morning: ['周末上午好。今天有什么安排吗？', '难得的休息日，想怎么过呢？'],
      noon: ['周末的正午……要不要一起做点什么？', '难得休息，午饭想吃什么？'],
      afternoon: ['周末下午。想去哪里走走吗？', '休息日的午后最舒服了。'],
      evening: ['周末的傍晚，感觉时间都变慢了。', '周末晚上，做点喜欢的事吧。'],
      night: ['周末的夜晚，可以聊得晚一点。', '明天还有一天休息……今晚慢慢过。'],
    },
  },
  natsume: {
    weekday: {
      'late-night': ['这么晚还不睡？……咖啡我可不会给你续了。', '深夜了。工作是做不完的，去睡吧。'],
      'early-morning': ['早。今天也照常营业。', '早班时间……你先坐，咖啡马上好。'],
      morning: ['上午好。今天想喝什么？', '上午的店里很安静。'],
      noon: ['中午了。要吃饭还是继续干活？……别饿着。', '午间休息，店里就我们俩。'],
      afternoon: ['下午好。困的话，黑咖啡提神。', '下午的客人少了，正好清静。'],
      evening: ['傍晚了。今天辛苦，收工吧。', '这个点最适合放空。'],
      night: ['晚上好。打烊后的店，只为你开。', '夜里想聊什么？我听着。'],
    },
    weekend: {
      'late-night': ['周末深夜……难得清闲。', '明天休息，今晚可以晚点。'],
      'early-morning': ['周末早上好啊。睡到自然醒了？', '难得的休息日，别急着起。'],
      morning: ['周末上午。今天要出门吗？', '休息日想怎么安排？'],
      noon: ['周末中午，想吃点什么？', '难得的假日，别又对着屏幕。'],
      afternoon: ['周末下午。去晒晒太阳如何？', '下午茶时间到了。'],
      evening: ['周末傍晚，风挺舒服的。', '难得的休息日，做点喜欢的事吧。'],
      night: ['周末夜晚，可以放松了。', '明天还有一天，今晚慢慢来。'],
    },
  },
}

export function pickEnvironmentGreeting(
  characterId: string,
  date: Date,
  offset = 0,
): EnvironmentGreeting {
  const slot = timeSlotOf(date)
  const weekend = isWeekend(date)
  const table = ENVIRONMENT_LINES[characterId]
  if (!table) {
    return {
      slot,
      weekend,
      line: weekend ? '周末好。' : `${slotLabel(slot)}好。`,
    }
  }
  const lines = (weekend ? table.weekend : table.weekday)[slot]
  if (!lines || !lines.length) {
    return { slot, weekend, line: `${slotLabel(slot)}好。` }
  }
  const index = ((Math.abs(offset) % lines.length) + lines.length) % lines.length
  return { slot, weekend, line: lines[index] }
}
