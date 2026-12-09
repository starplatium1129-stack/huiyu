import { companionPerformance } from '@/config/companionPerformances'
import type { useVoice } from './useVoice'
import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { usePolling } from './usePolling'
import type { CompanionDesktopBridge } from '@/types/desktop'
import { controlApi } from '@/api/controlApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { hasRuntimeTasks, getDesktopRuntime, onDesktopRuntime } from '@/platform/desktop/runtime'
import { hostApi, isNativeDesktopOrigin } from '@/platform/desktop/hostApi'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { pickCompanionLine } from '@/config/characters'
import {
  pickEnvironmentGreeting, createCompanionBehavior, normalizeCompanionConfig,
  type CompanionReminder, createCompanionEventDetector, EVENT_NOTIFY_TITLE, EVENT_ROUTE,
  type CompanionDetectedEvent, type CompanionTaskSnapshot,
} from '@/utils/companionBehavior'
import { buildStudioReactionLine, subscribeStudioLiveEvents } from '@/utils/studioLiveBridge'
import { COMPANION_BEHAVIOR_KEY } from '@/utils/storageKeys'

interface PerformanceDeps {
  activeChar: Ref<string>
  reminders: Ref<CompanionReminder[]>
  stage: Ref<{ setEmotion: (value: string) => void } | undefined>
  allowed: () => boolean
  autoVoice: Ref<boolean>
  voiceActive: Ref<boolean>
  voiceId: () => string
  affection: () => number
  voice: Pick<ReturnType<typeof useVoice>, 'isActive' | 'ownsTurn' | 'readyFor' | 'startTurn' | 'append' | 'finishTurn' | 'stop' | 'clearMessages'>
}

/** Shares the room's audio/Live2D lifecycle. Passive cues never write chat history or run tools. */
export function useCompanionPerformance(deps: PerformanceDeps) {
  const seen = new Set<string>()
  let owner: { id: string; character: string; audio: boolean } | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  function release(stop = false) {
    const previous = owner
    owner = null
    clearTimeout(timer)
    if (!previous) return
    const ownsAudio = previous.audio && deps.voice.ownsTurn(previous.id)
    if (stop && ownsAudio) deps.voice.stop({ preserveMessageAudio: true, silent: true })
    if (previous.audio) deps.voice.clearMessages([previous.id])
    if (previous.character === deps.activeChar.value && (ownsAudio || !deps.voice.isActive())) deps.stage.value?.setEmotion('neutral')
  }

  function reconcile() {
    if (disposed) return
    if (!deps.allowed() || owner && (owner.character !== deps.activeChar.value || owner.audio && !deps.autoVoice.value)) {
      release(true)
      return
    }
    if (owner) {
      if (owner.audio && !deps.voice.ownsTurn(owner.id) || !owner.audio && deps.voice.isActive()) release()
      else if (owner.audio && !deps.voiceActive.value && !deps.voice.isActive()) release()
      else return
    }
    if (!deps.stage.value || deps.voice.isActive()) return
    // At most one fresh cue per observed change. Old queued bubbles stay readable but are not replayed.
    for (const reminder of deps.reminders.value) {
      const key = `${deps.activeChar.value}:${reminder.id}`
      if (seen.has(key)) continue
      seen.add(key)
      if (seen.size > 100) seen.delete(seen.values().next().value!)
      const cue = companionPerformance(reminder, deps.affection())
      if (!cue) continue
      const id = `companion-cue-${reminder.id}`
      const audio = deps.autoVoice.value && deps.voice.readyFor(deps.voiceId())
      owner = { id, character: deps.activeChar.value, audio }
      try {
        if (audio) {
          deps.voice.startTurn({ mid: id, character: deps.activeChar.value, voice: deps.voiceId(), emotion: cue.emotion })
          deps.voice.append(reminder.line)
          deps.voice.finishTurn()
        }
        deps.stage.value.setEmotion(cue.emotion)
        timer = setTimeout(() => release(true), audio ? 45_000 : 8000)
      } catch { release(true) }
      return
    }
  }
  watch(() => [deps.allowed(), deps.activeChar.value, deps.autoVoice.value], () => {
    if (owner && (!deps.allowed() || owner.character !== deps.activeChar.value || owner.audio && !deps.autoVoice.value)) release(true)
  }, { flush: 'sync' })
  watch(() => [deps.reminders.value, deps.stage.value, deps.activeChar.value, deps.allowed(), deps.autoVoice.value, deps.voiceActive.value], reconcile, { immediate: true, flush: 'post' })
  onUnmounted(() => { disposed = true; release(true) })
}

/** Observe accepted results, never media aliases created by imports or staging. */
function createCompanionTaskReader() {
  let revision: number | undefined
  let snapshot: CompanionTaskSnapshot[] = []
  function reset() { revision = undefined; snapshot = [] }
  const copy = () => snapshot.map(task => ({ ...task }))

  async function read(signal: AbortSignal): Promise<CompanionTaskSnapshot[]> {
    signal.throwIfAborted()
    if (hasRuntimeTasks()) {
      const { readRuntimeTaskPage } = await import('@/api/runtimeTasks')
      if (revision !== undefined) {
        const changes = await readRuntimeTaskPage('all', { after: revision, limit: 1, signal })
        signal.throwIfAborted()
        if (!changes.items.length) {
          revision = changes.throughRevision
          return copy()
        }
      }
      const tasks: CompanionTaskSnapshot[] = []
      let before: number | undefined, through: number | undefined
      do {
        const page = await readRuntimeTaskPage('overview', { before, through, limit: 100, signal })
        signal.throwIfAborted()
        for (const task of page.items) {
          if (!['generation', 'anima', 'creative', 'qwen', 'manga', 'lineart'].includes(task.kind)) continue
          tasks.push({ id: task.taskId, createdAt: task.createdAt,
            ready: task.status === 'succeeded' && task.upstreamSettled && task.recoveryState === 'normal'
              && task.deliveryState !== 'discarded' && task.resultState === 'available'
              && task.resultRefs.some(media => media.mime.startsWith('image/')) })
        }
        through = page.throughRevision
        before = page.nextCursor ?? undefined
      } while (before !== undefined)
      revision = through
      snapshot = tasks
      return copy()
    }
    if (isNativeDesktopOrigin(location.origin) || hostApi() && getDesktopRuntime().connection !== 'ready')
      throw new Error('任务资料来源尚未确认，请恢复原工作区连接。')
    const { readBrowserTaskRecords } = await import('./useTaskCenter')
    const records = await readBrowserTaskRecords()
    signal.throwIfAborted()
    return records.filter(task => task.kind === 'image' || task.kind === 'batch' && task.route.startsWith('/prompt-builder'))
      .map(task => ({ id: task.id, createdAt: task.createdAt, ready: task.status === 'succeeded' }))
  }
  return { read, reset }
}

interface CompanionBehaviorRuntimeDeps {
  activeChar: Ref<string>
  desktopBridge?: CompanionDesktopBridge
  /** 桌面悬浮窗当前是否可见（不可见时不问候、不轮询下行）。 */
  desktopWindowVisible: () => boolean
  /** 语音自动收听重算（勿扰/安静时段/时间片变化影响 gating）。 */
  reconcileAutoListen: () => void
}

/**
 * 陪伴页「角色行为运行时」（2026-08-22 自 CompanionView 下沉）。
 *
 * 两只 30s 心跳：behavior.tick 驱动待办提醒与时间片环境问候
 * （同一时间片只问候一次，周日/周末视为不同片）；pollCompanionEvents
 * 聚合真实任务结果、ComfyUI/语音/聊天状态与原生入口文件状态，产出事件提醒。
 * 勿扰/安静时段 gating、提醒入队（noteReturn 族）
 * 与事件路由跳转同归此处；两个定时器与轮询 AbortController 的
 * 生命周期由本 composable 自持。
 */
export function useCompanionBehaviorRuntime(deps: CompanionBehaviorRuntimeDeps) {
  const { activeChar, desktopBridge, desktopWindowVisible, reconcileAutoListen } = deps
  const router = useRouter()

  const config = ref(readBehaviorConfig())
  const behavior = createCompanionBehavior(config.value)
  const behaviorEnabled = computed(() => config.value.enabled)
  const dnd = ref(behavior.config().dnd)
  const pendingReminders = ref<CompanionReminder[]>([])
  const inQuietHours = ref(behavior.inQuietHours())
  const quietHoursText = computed(() => {
    const { quietStartHour, quietEndHour } = config.value
    return `安静时段 ${quietStartHour}:00 – ${quietEndHour}:00 不主动问候`
  })

  const eventDetector = createCompanionEventDetector()
  const taskReader = createCompanionTaskReader()
  const pageVisible = ref(!document.hidden)
  const paused = () => !pageVisible.value || !desktopWindowVisible()
  let stopVisibility: (() => void) | undefined
  let stopStudioLive: (() => void) | undefined
  const behaviorPoll = usePolling({ intervalMs: 30_000, tickTimeoutMs: 12_000, immediate: false, paused, tick: runBehaviorTick })
  const eventPoll = usePolling({ intervalMs: 30_000, tickTimeoutMs: 12_000, paused, tick: pollCompanionEvents })
  watch(paused, hidden => {
    if (hidden) resetEventDetector()
    behaviorPoll.sync()
    eventPoll.sync()
  }, { flush: 'sync' })
  let reminderLineOffset = 0
  let eventLineOffset = 0
  let eventPolling = false
  let eventPollController: AbortController | null = null
  let lastActivityAt = Date.now()
  let greetedSlotKey = ''
  let alive = true

  function readBehaviorConfig() {
    try {
      return normalizeCompanionConfig(JSON.parse(localStorage.getItem(COMPANION_BEHAVIOR_KEY) || 'null'))
    } catch {
      return normalizeCompanionConfig(null)
    }
  }

  function persistBehaviorConfig() {
    try { localStorage.setItem(COMPANION_BEHAVIOR_KEY, JSON.stringify(behavior.config())) } catch { /* 隐私模式忽略 */ }
  }

  function syncReminders() {
    inQuietHours.value = behavior.inQuietHours()
    for (const reminder of behavior.pending()) if (Date.now() - reminder.at > 30 * 60_000) behavior.dismiss(reminder.id)
    pendingReminders.value = behaviorEnabled.value && !dnd.value && !inQuietHours.value ? behavior.pending().slice() : []
  }

  function showGreeting(reminder: CompanionReminder) {
    syncReminders()
    desktopBridge?.notify('绘遇 · 桌面陪伴', reminder.line)
  }

  function noteActivity() {
    behavior.noteActivity()
    lastActivityAt = Date.now()
  }

  /** 离开时长判定用（窗口重新可见时决定是否给「回来」问候）。 */
  function getLastActivityAt(): number {
    return lastActivityAt
  }

  /** 「回来」问候的离开阈值（分钟，0 = 关闭）。 */
  function getIdleMinutes(): number {
    return behavior.config().idleMinutes
  }

  /** 带台词轮转入队：先轮转 offset 再取词（返回/导入问候路径）。 */
  function noteReturn(pickLine: (offset: number) => string) {
    reminderLineOffset += 1
    const reminder = behavior.noteReturn(pickLine(reminderLineOffset))
    if (reminder) showGreeting(reminder)
  }

  /** 不轮转台词序号的入队（剪贴板固定话术路径）。 */
  function noteReturnPlain(line: string) {
    const reminder = behavior.noteReturn(line)
    if (reminder) showGreeting(reminder)
  }

  function toggleDnd() {
    const next = !behavior.config().dnd
    behavior.setConfig({ dnd: next })
    config.value = behavior.config()
    dnd.value = next
    persistBehaviorConfig()
    syncReminders()
    reconcileAutoListen()
  }

  function dismissReminder(id: string) {
    behavior.dismiss(id)
    syncReminders()
  }

  /** 时间片问候：同一时间片只入队一次；周日/周末视为不同片 */
  function currentGreetedSlotKey(): string {
    const now = new Date()
    const greeting = pickEnvironmentGreeting(activeChar.value, now)
    return `${activeChar.value}:${now.toDateString()}:${greeting.slot}:${greeting.weekend ? 'w' : 'd'}`
  }

  function maybeGreetByTime(force = false) {
    if (!behaviorEnabled.value || !desktopWindowVisible()) return
    const key = currentGreetedSlotKey()
    if (!force && key === greetedSlotKey) return
    const greeting = pickEnvironmentGreeting(activeChar.value, new Date(), reminderLineOffset)
    reminderLineOffset += 1
    const reminder = behavior.noteReturn(greeting.line)
    if (reminder) { greetedSlotKey = key; showGreeting(reminder) }
  }

  function runBehaviorTick() {
    syncReminders()
    const reminder = desktopWindowVisible() ? behavior.tick() : null
    if (reminder) {
      reminderLineOffset += 1
      reminder.line = pickCompanionLine(activeChar.value, 'idle', reminderLineOffset)
      showGreeting(reminder)
    }
    // 跨时间片（午→下午、工作日→周末）时给一条环境问候
    if (alive && desktopWindowVisible()) maybeGreetByTime()
    reconcileAutoListen()
  }

  async function pollCompanionEvents() {
    if (eventPolling || !alive) return
    if (!desktopWindowVisible() || !behaviorEnabled.value || dnd.value || behavior.inQuietHours()) { eventDetector.reset(); return }
    const character = activeChar.value
    const revision = eventRevision
    const source = imageMediaSession()
    eventPolling = true
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    eventPollController = controller
    try {
      const [status, tasks] = await Promise.all([
        controlApi.getStatus({ signal }).catch(() => null),
        taskReader.read(signal).catch(() => null),
      ])
      if (!alive || signal.aborted || revision !== eventRevision || source !== imageMediaSession() || character !== activeChar.value || !desktopWindowVisible()
        || !behaviorEnabled.value || dnd.value || behavior.inQuietHours()) return
      const available = status?.ok === true
      const events = eventDetector.ingest({
        observedAt: Date.now(), tasks,
        services: available ? { comfy: status.comfyOnline, tts: status.ttsOnline, ollama: status.ollamaOnline,
          ...(status.llama ? { llama: status.llama.online } : {}) } : null,
        nativeFiles: available ? status.imageProvider === 'native' ? status.nativeRuntimeFilesReady ?? null : null : undefined,
      })
      for (const event of events) {
        eventLineOffset += 1
        const line = pickCompanionLine(activeChar.value, 'event', eventLineOffset, event)
        const reminder = behavior.noteEvent(event, line)
        if (reminder) {
          syncReminders()
          if (desktopBridge) void Promise.resolve(desktopBridge.notify(EVENT_NOTIFY_TITLE[event], line)).catch(() => {})
        }
      }
    } catch {
      // 轮询失败静默：下次再试
    } finally {
      if (eventPollController === controller) eventPollController = null
      eventPolling = false
    }
  }

  function openReminderRoute(reminder: CompanionReminder) {
    if (reminder.kind !== 'event' || !reminder.eventKind) return
    const route = EVENT_ROUTE[reminder.eventKind as CompanionDetectedEvent]
    if (!route) return
    if (desktopBridge) {
      dismissReminder(reminder.id)
      desktopBridge.openAtelier(route)
    } else { dismissReminder(reminder.id); void router.push(route) }
  }

  let eventRevision = 0
  function resetEventDetector() {
    eventRevision++
    eventPollController?.abort()
    eventDetector.reset()
    taskReader.reset()
  }
  watch(runtimeResourceIdentity, resetEventDetector, { flush: 'sync' })
  let source = imageMediaSession()
  const stopSource = onDesktopRuntime(() => {
    const next = imageMediaSession()
    if (source !== next) { source = next; resetEventDetector() }
  })
  watch(() => behaviorEnabled.value && !dnd.value && !inQuietHours.value && desktopWindowVisible(), resetEventDetector, { flush: 'sync' })

  function onBehaviorStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== COMPANION_BEHAVIOR_KEY) return
    config.value = readBehaviorConfig()
    behavior.setConfig(config.value)
    dnd.value = config.value.dnd
    syncReminders()
    reconcileAutoListen()
  }
  watch(activeChar, () => {
    resetEventDetector()
    behavior.clear(); greetedSlotKey = ''
    syncReminders(); maybeGreetByTime()
  })

  onMounted(() => {
    dnd.value = behavior.config().dnd
    window.addEventListener('storage', onBehaviorStorage)
    stopVisibility = observeWindowVisibility(value => { pageVisible.value = value })
    stopStudioLive = subscribeStudioLiveEvents(studioEvent => {
      if (!alive || !desktopWindowVisible() || !behaviorEnabled.value || dnd.value || behavior.inQuietHours()) return
      eventLineOffset += 1
      const eventKind: CompanionDetectedEvent = studioEvent.kind === 'inspiration-rolled' ? 'studio-inspiration' : 'image-ready'
      const line = buildStudioReactionLine(activeChar.value, studioEvent, eventLineOffset)
      const reminder = behavior.noteEvent(eventKind, line)
      if (reminder) {
        syncReminders()
        if (desktopBridge) void Promise.resolve(desktopBridge.notify(EVENT_NOTIFY_TITLE[eventKind], line)).catch(() => {})
      }
    })
    behaviorPoll.start()
    eventPoll.start()
    syncReminders()
    maybeGreetByTime()
  })

  onUnmounted(() => {
    alive = false
    stopSource()
    stopVisibility?.()
    stopStudioLive?.()
    eventPollController?.abort()
    window.removeEventListener('storage', onBehaviorStorage)
    eventPollController = null
    behaviorPoll.stop()
    eventPoll.stop()
  })

  return {
    behaviorEnabled,
    dnd,
    pendingReminders,
    inQuietHours,
    quietHoursText,
    noteActivity,
    getLastActivityAt,
    getIdleMinutes,
    noteReturn,
    noteReturnPlain,
    toggleDnd,
    dismissReminder,
    maybeGreetByTime,
    openReminderRoute,
  }
}
