import { tUtilsCompanion, type UtilsCompanionMessageKey } from '../i18n/utilsCompanion.ts'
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
  get 'image-ready'() { return tUtilsCompanion('evtImageReady') },
  get 'studio-inspiration'() { return tUtilsCompanion('evtStudioInspiration') },
  get 'service-back'() { return tUtilsCompanion('evtServiceBack') },
  get 'service-down'() { return tUtilsCompanion('evtServiceDown') },
  get 'image-files-ready'() { return tUtilsCompanion('evtImageFilesReady') },
  get 'image-files-missing'() { return tUtilsCompanion('evtImageFilesMissing') },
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

const SLOT_LABEL_KEYS: Record<EnvironmentTimeSlot, UtilsCompanionMessageKey> = {
  'late-night': 'slotLateNight',
  'early-morning': 'slotEarlyMorning',
  morning: 'slotMorning',
  noon: 'slotNoon',
  afternoon: 'slotAfternoon',
  evening: 'slotEvening',
  night: 'slotNight',
}

function slotLabel(slot: EnvironmentTimeSlot): string {
  return tUtilsCompanion(SLOT_LABEL_KEYS[slot])
}

/** 角色环境台词表：每时间片若干句，周末优先取 weekend 条目。 */
const ENVIRONMENT_LINE_KEYS: Record<string, {
  weekday: Record<EnvironmentTimeSlot, UtilsCompanionMessageKey[]>
  weekend: Record<EnvironmentTimeSlot, UtilsCompanionMessageKey[]>
}> = {
  nene: {
    weekday: {
      'late-night': ['neneWdLate1', 'neneWdLate2'],
      'early-morning': ['neneWdEarly1', 'neneWdEarly2'],
      morning: ['neneWdMorn1', 'neneWdMorn2'],
      noon: ['neneWdNoon1', 'neneWdNoon2'],
      afternoon: ['neneWdAft1', 'neneWdAft2'],
      evening: ['neneWdEve1', 'neneWdEve2'],
      night: ['neneWdNight1', 'neneWdNight2'],
    },
    weekend: {
      'late-night': ['neneWeLate1', 'neneWeLate2'],
      'early-morning': ['neneWeEarly1', 'neneWeEarly2'],
      morning: ['neneWeMorn1', 'neneWeMorn2'],
      noon: ['neneWeNoon1', 'neneWeNoon2'],
      afternoon: ['neneWeAft1', 'neneWeAft2'],
      evening: ['neneWeEve1', 'neneWeEve2'],
      night: ['neneWeNight1', 'neneWeNight2'],
    },
  },
  natsume: {
    weekday: {
      'late-night': ['natWdLate1', 'natWdLate2'],
      'early-morning': ['natWdEarly1', 'natWdEarly2'],
      morning: ['natWdMorn1', 'natWdMorn2'],
      noon: ['natWdNoon1', 'natWdNoon2'],
      afternoon: ['natWdAft1', 'natWdAft2'],
      evening: ['natWdEve1', 'natWdEve2'],
      night: ['natWdNight1', 'natWdNight2'],
    },
    weekend: {
      'late-night': ['natWeLate1', 'natWeLate2'],
      'early-morning': ['natWeEarly1', 'natWeEarly2'],
      morning: ['natWeMorn1', 'natWeMorn2'],
      noon: ['natWeNoon1', 'natWeNoon2'],
      afternoon: ['natWeAft1', 'natWeAft2'],
      evening: ['natWeEve1', 'natWeEve2'],
      night: ['natWeNight1', 'natWeNight2'],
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
  const table = ENVIRONMENT_LINE_KEYS[characterId]
  if (!table) {
    return {
      slot,
      weekend,
      line: weekend ? tUtilsCompanion('greetingWeekendFallback') : tUtilsCompanion('greetingSlotFallback', { slot: slotLabel(slot) }),
    }
  }
  const lines = (weekend ? table.weekend : table.weekday)[slot]
  if (!lines || !lines.length) {
    return { slot, weekend, line: tUtilsCompanion('greetingSlotFallback', { slot: slotLabel(slot) }) }
  }
  const index = ((Math.abs(offset) % lines.length) + lines.length) % lines.length
  return { slot, weekend, line: tUtilsCompanion(lines[index]) }
}
