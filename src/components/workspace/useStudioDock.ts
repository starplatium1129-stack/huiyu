import { computed, inject, onActivated, onBeforeUnmount, onDeactivated, onMounted, provide, ref, watch, type InjectionKey, type Ref } from 'vue'
import { useRoute } from 'vue-router'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { saveSettingValue } from '@/storage/settingWrites'
import { STUDIO_DOCK_LAYOUT_KEY } from '@/utils/storageKeys'
import { imageMediaSession } from '@/platform/imageMediaSession'
import {
  STUDIO_DOCK_BREAKPOINT, STUDIO_DOCK_DRAG_TYPE, clampDockWidth, createStudioDockTransfer, dockWidthLimits,
  readStudioDockPreference, readStudioDockRecipe, studioDockRoute, studioDockVisible, writeStudioDockPreference,
  type StudioDockRecipe, type StudioDockTab,
} from './studioDockContract'

interface Admission {
  signal: AbortSignal
  current(): boolean
}
type Receiver = { ready(): boolean; apply(recipe: StudioDockRecipe, admission: Admission): boolean | Promise<boolean> }
const dockKey: InjectionKey<ReturnType<typeof provideStudioDock>> = Symbol('studio-dock')

export function provideStudioDock(host: Ref<HTMLElement | null>, ready: () => boolean) {
  const route = useRoute()
  function read() {
    try { return readStudioDockPreference(profileLocalStorage.getItem(STUDIO_DOCK_LAYOUT_KEY)) }
    catch { return readStudioDockPreference(null) }
  }
  const preference = ref(read()), viewport = ref(0), hostWidth = ref(0), open = computed(() => preference.value.open)
  const eligible = computed(() => ready() && viewport.value >= STUDIO_DOCK_BREAKPOINT && studioDockRoute(route.path))
  const visible = computed(() => ready() && studioDockVisible(viewport.value, route.path, preference.value))
  const width = computed(() => clampDockWidth(preference.value.width, hostWidth.value || viewport.value))
  const limits = computed(() => dockWidthLimits(hostWidth.value || viewport.value))
  const tab = computed(() => preference.value.tab)
  const notice = ref(''), busy = ref(false), dragging = ref(false)
  const receivers = new Map<string, Set<Receiver>>()
  const transfer = createStudioDockTransfer()
  let observer: ResizeObserver | undefined
  let dispatch: AbortController | undefined
  let dispatchReceiver: Receiver | undefined
  let active = false

  const receiverVersion = ref(0)
  const activeReceiver = computed(() => {
    receiverVersion.value
    return [...(receivers.get(route.path) || [])].reverse().find(receiver => receiver.ready())
  })
  const canSend = computed(() => visible.value && !busy.value && !!activeReceiver.value)
  function subscribe(path: string, receiver: Receiver) {
    const group = receivers.get(path) || new Set<Receiver>()
    group.add(receiver); receivers.set(path, group); receiverVersion.value++
    return () => {
      if (!group.delete(receiver)) return
      if (!group.size) receivers.delete(path)
      if (dispatchReceiver === receiver) clearTransfer()
      receiverVersion.value++
    }
  }
  function measure() {
    viewport.value = window.innerWidth
    // ResizeObserver delivers the host width before paint. A synchronous
    // clientWidth read here would lay out the entire newly mounted workspace.
    if (!observer) hostWidth.value = host.value?.clientWidth || viewport.value
  }
  function start() {
    if (active) return
    active = true
    if (typeof ResizeObserver !== 'undefined' && host.value) {
      observer = new ResizeObserver((entries, source) => {
        if (entries[0] && active && source === observer) hostWidth.value = entries[0].contentRect.width
      })
      observer.observe(host.value)
    }
    measure()
    window.addEventListener('resize', measure)
  }
  function stop() {
    active = false; observer?.disconnect(); observer = undefined
    window.removeEventListener('resize', measure)
    clearTransfer()
  }
  function clearTransfer() {
    transfer.clear(); dragging.value = false; dispatch?.abort(); dispatch = undefined; dispatchReceiver = undefined
    notice.value = ''; busy.value = false
  }
  onMounted(start); onActivated(start); onDeactivated(stop); onBeforeUnmount(stop)
  watch([() => route.fullPath, visible, imageMediaSession], clearTransfer, { flush: 'sync' })
  watch(ready, value => { if (value) preference.value = read() })

  function save() { void saveSettingValue(STUDIO_DOCK_LAYOUT_KEY, writeStudioDockPreference(preference.value)) }
  function toggle() { if (eligible.value) { preference.value.open = !open.value; save() } }
  function close() { if (open.value) { preference.value.open = false; save() } }
  function chooseTab(value: StudioDockTab) {
    if (value !== tab.value) { preference.value.tab = value; save() }
  }
  function resize(value: number) { preference.value.width = clampDockWidth(value, hostWidth.value || viewport.value) }
  async function send(value: StudioDockRecipe) {
    const recipe = readStudioDockRecipe(value)
    if (!recipe || !canSend.value) return false
    const receiver = activeReceiver.value
    if (!receiver) return false
    const path = route.fullPath, owner = imageMediaSession(), controller = new AbortController()
    dispatch = controller; dispatchReceiver = receiver; busy.value = true; notice.value = ''
    const current = () => dispatch === controller && active && !controller.signal.aborted && visible.value
      && path === route.fullPath && owner === imageMediaSession() && receivers.get(route.path)?.has(receiver) === true
    try {
      const applied = await receiver.apply(recipe, { signal: controller.signal, current })
      if (!current()) return false
      notice.value = applied ? '已填入当前工作区，尚未开始生成。' : '当前工作区暂不能填入这份配方。'
      return applied
    } catch (error) {
      if (current()) notice.value = error instanceof Error ? error.message : '配方暂时无法读取，请重试。'
      return false
    } finally {
      if (dispatch === controller) { dispatch = undefined; dispatchReceiver = undefined; busy.value = false }
    }
  }
  function startDrag(event: DragEvent, recipe: StudioDockRecipe) {
    if (!event.dataTransfer || !canSend.value) return
    const token = crypto.randomUUID()
    if (!transfer.begin(token, route.path, recipe)) return
    event.dataTransfer.setData(STUDIO_DOCK_DRAG_TYPE, token)
    event.dataTransfer.effectAllowed = 'copy'
    dragging.value = true
  }
  function endDrag() { transfer.clear(); dragging.value = false }
  function over(event: DragEvent) {
    if (!event.dataTransfer?.types.includes(STUDIO_DOCK_DRAG_TYPE) || !transfer.active() || !canSend.value) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }
  function drop(event: DragEvent) {
    if (!transfer.active() || !event.dataTransfer?.types.includes(STUDIO_DOCK_DRAG_TYPE)) return
    event.preventDefault(); event.stopPropagation()
    const recipe = transfer.finish(event.dataTransfer.getData(STUDIO_DOCK_DRAG_TYPE), route.path)
    dragging.value = false
    if (recipe) void send(recipe)
  }
  const dock = { subscribe, visible, eligible, toggle, close, width, limits, tab, chooseTab, resize, save, canSend, send, notice, busy, dragging, startDrag, endDrag, over, drop }
  provide(dockKey, dock)
  return dock
}

export function useStudioDock() { return inject(dockKey, null) }

export function useStudioDockReceiver(path: string, receiver: Receiver) {
  const dock = useStudioDock()
  let release: (() => void) | undefined
  const start = () => { if (dock && !release) release = dock.subscribe(path, receiver) }
  const stop = () => { release?.(); release = undefined }
  onMounted(start); onActivated(start); onDeactivated(stop); onBeforeUnmount(stop)
}
