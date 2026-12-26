import { computed, onBeforeUnmount, onMounted, onActivated, onDeactivated, ref, watch, type Ref } from 'vue'

import { MaskTileHistory } from './maskTileHistory'

interface InpaintMaskCanvasDeps {
  /** 弹窗是否打开（关闭时不响应撤销快捷键）。 */
  active: () => boolean
  /** Native masks keep full paint strength; preview transparency is CSS-only. */
  opaquePaint?: () => boolean
  /** 预览 <img> 元素（同步画布尺寸时读 naturalWidth/Height）。 */
  imageEl: Ref<HTMLImageElement | null>
  /** 检测到的目标画幅（优先于 naturalWidth，见 useInpaintImageSource）。 */
  resolution: () => { width: number; height: number } | null
}

type MaskPointerSample = {
  canvas: HTMLCanvasElement
  position: { x: number; y: number }
  cursor: { x: number; y: number }
  radius: number
}

/**
 * 局部换装弹窗「手绘遮罩引擎」（2026-08-22 自 AnimaInpaintModal 下沉）。
 *
 * 半透明白色笔触（ComfyUI 以亮度识别遮罩）、Shift/右键擦除
 * （destination-out）、pointer capture 跨元素连续笔划、坐标按
 * canvas/display 双比例换算、最多 20 步局部像素撤销栈（Ctrl+Z）、
 * Alt+滚轮调笔刷、自定义属性笔刷光标。toBlob 导出前做空遮罩检测。
 */
export function useInpaintMaskCanvas(deps: InpaintMaskCanvasDeps) {
  const maskCanvasEl = ref<HTMLCanvasElement | null>(null)
  // 2026-08-30 默认切「自动识别」（CLIPSeg）：手绘涂抹门槛高、涂不准是换装效果差的
  // 主因；自动识别按服装词圈区域贴合衣服轮廓。手绘仍可随时切回精确微调。
  const maskMode = ref<'auto' | 'paint'>('auto')
  const brushSize = ref(36)
  const history = new MaskTileHistory()
  const maskUndoCount = ref(0)
  const strokeRevision = ref(0), painting = ref(false)
  const cursorVisible = ref(false)
  const cursorX = ref(0)
  const cursorY = ref(0)
  let attached = true
  let activePointer: { id: number; canvas: HTMLCanvasElement; erase: boolean } | null = null
  let lastMaskPoint: { x: number; y: number } | null = null
  let pendingCursor: { x: number; y: number } | null = null, cursorFrame = 0
  let pendingStrokes: MaskPointerSample[] = []
  let cachedRect: { canvas: HTMLCanvasElement; rect: DOMRect } | null = null

  function invalidateRectCache() {
    cachedRect = null
  }

  // 自定义属性载体：笔刷光标样式规则留在 scoped CSS，内联只承载数据（style-debt 门禁约定）
  const brushCursorStyle = computed(() => ({
    '--cursor-x': `${cursorX.value}px`,
    '--cursor-y': `${cursorY.value}px`,
    '--brush-diameter': `${brushSize.value * 2}px`,
  }))

  function maskContext() {
    // Every stroke reads pixels for undo; choose a readback context at creation.
    return maskCanvasEl.value?.getContext('2d', { willReadFrequently: true }) ?? null
  }

  function clearMask() {
    stopMaskPaint()
    history.clear()
    maskUndoCount.value = 0
    strokeRevision.value = 0
    const canvas = maskCanvasEl.value
    if (canvas) maskContext()?.clearRect(0, 0, canvas.width, canvas.height)
  }

  function undoMask() {
    const context = maskContext()
    if (!context) return
    stopMaskPaint()
    history.undo(context)
    maskUndoCount.value = history.strokes.length
    strokeRevision.value = maskUndoCount.value ? strokeRevision.value + 1 : 0
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (!attached || !deps.active() || maskMode.value !== 'paint' || event.defaultPrevented
      || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey
      || event.ctrlKey === event.metaKey || event.key.toLowerCase() !== 'z') return
    const target = event.target instanceof Element ? event.target : document.activeElement
    const dialog = maskCanvasEl.value?.closest('[role="dialog"], dialog')
    if (!target || !dialog || target.closest('[role="dialog"], [role="alertdialog"], dialog') !== dialog) return
    const editable = target.closest('[contenteditable]')
    if (target.closest('input, textarea, select, [inert], [hidden]') || editable && editable.getAttribute('contenteditable') !== 'false') return
    const nativeModal = document.querySelector('dialog:modal')
    if (nativeModal && !nativeModal.contains(dialog)) return
    event.preventDefault()
    undoMask()
  }

  function handleCanvasWheel(event: WheelEvent) {
    if (event.altKey && maskMode.value === 'paint') {
      event.preventDefault()
      const delta = event.deltaY < 0 ? 4 : -4
      brushSize.value = Math.max(8, Math.min(96, brushSize.value + delta))
    }
  }

  function syncMaskCanvas() {
    const image = deps.imageEl.value
    const canvas = maskCanvasEl.value
    if (!image || !canvas || !image.naturalWidth || !image.naturalHeight) return false
    canvas.width = deps.resolution()?.width ?? image.naturalWidth
    canvas.height = deps.resolution()?.height ?? image.naturalHeight
    invalidateRectCache()
    clearMask()
    return true
  }

  function readCanvasRect(canvas: HTMLCanvasElement, refresh = false): DOMRect {
    if (!refresh && cachedRect && cachedRect.canvas === canvas) return cachedRect.rect
    const rect = canvas.getBoundingClientRect()
    cachedRect = { canvas, rect }
    return rect
  }

  function samplePointer(event: PointerEvent, refreshRect = false): MaskPointerSample | null {
    if (!attached || !deps.active() || maskMode.value !== 'paint' || !event.isPrimary
      || activePointer && activePointer.id !== event.pointerId) return null
    const canvas = maskCanvasEl.value
    if (!canvas || activePointer && activePointer.canvas !== canvas) return null
    const rect = readCanvasRect(canvas, refreshRect)
    if (!rect.width || !rect.height) return null
    const cursor = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    return {
      canvas, cursor,
      position: { x: cursor.x * (canvas.width / rect.width), y: cursor.y * (canvas.height / rect.height) },
      radius: brushSize.value * (canvas.width / rect.width),
    }
  }

  function drawMaskStroke({ canvas, position, radius }: MaskPointerSample) {
    if (!activePointer || canvas !== activePointer.canvas) return
    const context = maskContext()
    if (!context) return
    // Include antialiasing fringe around the round cap and segment before drawing.
    const previous = lastMaskPoint ?? position
    history.capture(context,
      Math.min(previous.x, position.x) - radius - 2,
      Math.min(previous.y, position.y) - radius - 2,
      Math.max(previous.x, position.x) + radius + 2,
      Math.max(previous.y, position.y) + radius + 2)
    if (maskUndoCount.value !== history.strokes.length) {
      maskUndoCount.value = history.strokes.length
    }
    context.globalCompositeOperation = activePointer.erase ? 'destination-out' : 'source-over'
    context.fillStyle = deps.opaquePaint?.() ? 'white' : 'rgba(255, 255, 255, 0.72)'
    context.strokeStyle = context.fillStyle
    context.lineWidth = radius * 2
    context.lineCap = 'round'
    if (lastMaskPoint) {
      context.beginPath()
      context.moveTo(lastMaskPoint.x, lastMaskPoint.y)
      context.lineTo(position.x, position.y)
      context.stroke()
    } else {
      context.beginPath()
      context.arc(position.x, position.y, radius, 0, Math.PI * 2)
      context.fill()
    }
    lastMaskPoint = position
  }

  function flushPendingFrame() {
    cancelAnimationFrame(cursorFrame); cursorFrame = 0
    if (pendingStrokes.length) {
      const batch = pendingStrokes
      pendingStrokes = []
      for (const item of batch) drawMaskStroke(item)
    }
    if (!pendingCursor) return
    cursorX.value = pendingCursor.x; cursorY.value = pendingCursor.y
    pendingCursor = null
  }

  function scheduleFrame() {
    if (!cursorFrame) cursorFrame = requestAnimationFrame(flushPendingFrame)
  }

  function startMaskPaint(event: PointerEvent) {
    if (activePointer || event.button !== 0 && event.button !== 2) return
    const sample = samplePointer(event, true)
    if (!sample || !maskContext()) return
    sample.canvas.focus({ preventScroll: true })
    sample.canvas.setPointerCapture(event.pointerId)
    history.begin()
    painting.value = true
    activePointer = { id: event.pointerId, canvas: sample.canvas, erase: event.button === 2 || event.shiftKey }
    lastMaskPoint = null
    pendingStrokes = []
    cursorVisible.value = true
    updateCursor(sample, true)
    drawMaskStroke(sample)
  }

  function updateCursor(sample: MaskPointerSample, immediate = false) {
    pendingCursor = sample.cursor
    if (immediate) flushPendingFrame()
    else scheduleFrame()
  }

  function enterMaskCanvas(event: PointerEvent) {
    const sample = samplePointer(event, true)
    if (!sample) return
    cursorVisible.value = true
    updateCursor(sample, true)
  }

  function leaveMaskCanvas(event: PointerEvent) {
    if (!event.isPrimary || activePointer && activePointer.id !== event.pointerId) return
    cursorVisible.value = false
    invalidateRectCache()
    stopMaskPaint()
  }

  function continueMaskPaint(event: PointerEvent) {
    if (activePointer) {
      const coalesced = typeof event.getCoalescedEvents === 'function' ? event.getCoalescedEvents() : []
      const events = coalesced.length ? coalesced : [event]
      let latest: MaskPointerSample | null = null
      for (const item of events) {
        const sample = samplePointer(item)
        if (!sample) continue
        pendingStrokes.push(sample)
        latest = sample
      }
      if (latest) updateCursor(latest)
      return
    }
    const sample = samplePointer(event)
    if (!sample) return
    updateCursor(sample)
  }

  function finishMaskPaint(event: PointerEvent) {
    if (activePointer?.id !== event.pointerId) return
    flushPendingFrame()
    const sample = samplePointer(event)
    if (sample) {
      updateCursor(sample, true)
      // A stationary release must not apply another translucent coat.
      if (sample.position.x !== lastMaskPoint?.x || sample.position.y !== lastMaskPoint?.y) drawMaskStroke(sample)
    }
    stopMaskPaint()
  }

  function stopMaskPaint(event?: PointerEvent) {
    if (event && activePointer?.id !== event.pointerId) return
    if (activePointer && pendingStrokes.length) flushPendingFrame()
    const previous = activePointer
    activePointer = null
    cancelAnimationFrame(cursorFrame); cursorFrame = 0; pendingCursor = null; pendingStrokes = []
    invalidateRectCache()
    if (event) cursorVisible.value = false
    history.end()
    if (previous) {
      strokeRevision.value++
      painting.value = false
    }
    lastMaskPoint = null
    if (previous?.canvas.hasPointerCapture(previous.id)) previous.canvas.releasePointerCapture(previous.id)
  }

  watch([deps.active, maskMode, maskCanvasEl], ([active, mode, canvas], previous) => {
    if (!active || mode !== 'paint' || canvas !== previous?.[2]) { stopMaskPaint(); cursorVisible.value = false }
  }, { flush: 'sync' })

  /** 导出遮罩 PNG；空遮罩（全 0 alpha）返回 null，交由宿主提示先涂抹。 */
  async function maskBlob(): Promise<Blob | null> {
    if (maskMode.value !== 'paint' || !maskCanvasEl.value) return null
    const canvas = maskCanvasEl.value
    const context = maskContext()
    if (!context || !history.hasPaint(context)) return null
    return new Promise(resolve => canvas.toBlob(blob => resolve(blob), 'image/png'))
  }

  onMounted(() => {
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', invalidateRectCache, { passive: true })
    window.addEventListener('scroll', invalidateRectCache, { passive: true, capture: true })
  })

  onActivated(() => {
    attached = true
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', invalidateRectCache, { passive: true })
    window.addEventListener('scroll', invalidateRectCache, { passive: true, capture: true })
  })
  onDeactivated(() => {
    attached = false
    window.removeEventListener('keydown', handleKeyDown)
    window.removeEventListener('resize', invalidateRectCache)
    window.removeEventListener('scroll', invalidateRectCache, true)
    stopMaskPaint()
    cursorVisible.value = false
  })

  onBeforeUnmount(() => {
    attached = false
    window.removeEventListener('keydown', handleKeyDown)
    window.removeEventListener('resize', invalidateRectCache)
    window.removeEventListener('scroll', invalidateRectCache, true)
    stopMaskPaint()
    history.clear()
    maskUndoCount.value = 0
  })

  return {
    maskCanvasEl,
    maskMode,
    brushSize,
    cursorVisible,
    brushCursorStyle,
    /** 视图只需要步数，不持有像素快照。 */
    maskUndoCount,
    strokeRevision,
    painting,
    clearMask,
    undoMask,
    handleCanvasWheel,
    syncMaskCanvas,
    enterMaskCanvas,
    leaveMaskCanvas,
    startMaskPaint,
    continueMaskPaint,
    finishMaskPaint,
    stopMaskPaint,
    maskBlob,
  }
}
