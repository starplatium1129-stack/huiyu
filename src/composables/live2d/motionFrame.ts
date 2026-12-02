import { isStageHidden, prefersReducedMotion, type Live2DCtx } from '@/composables/live2d/context'

interface Live2DGazePoint { x: number; y: number }
interface Live2DGazeRect { left: number; top: number; width: number; height: number }
function clampGaze(value: number, limit = 1): number {
  const safeLimit = Math.max(0, Math.min(1, Number(limit) || 0))
  return Math.max(-safeLimit, Math.min(safeLimit, Number(value) || 0))
}
function gazeFromClientPoint(clientX: number, clientY: number, rect: Live2DGazeRect, limit = 1): Live2DGazePoint {
  if (!rect.width || !rect.height) return { x: 0, y: 0 }
  return { x: clampGaze(((clientX - rect.left) / rect.width - 0.5) * 2, limit), y: clampGaze(((clientY - rect.top) / rect.height - 0.5) * -2, limit) }
}
function stepGaze(current: Live2DGazePoint, target: Live2DGazePoint, deltaSeconds: number, response = 10): Live2DGazePoint {
  const dt = Math.max(0, Math.min(0.1, Number(deltaSeconds) || 0))
  const blend = 1 - Math.exp(-Math.max(0, Number(response) || 0) * dt)
  return { x: current.x + (target.x - current.x) * blend, y: current.y + (target.y - current.y) * blend }
}
function gazeSettled(current: Live2DGazePoint, target: Live2DGazePoint, epsilon = 0.002): boolean {
  return Math.abs(current.x - target.x) <= epsilon && Math.abs(current.y - target.y) <= epsilon
}

const normalizedLevel = (value: number): number => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0

/**
 * 原生情绪时钟：bridge 通道独立的 requestAnimationFrame 推进 emotionRuntime——
 * 原生后端没有 beforeModelUpdate 钩子，情绪推进只有这一个时钟（口型回调不得再次
 * update emotionRuntime，否则同一帧被推进两次）。取消仍由 destroyRuntime 统一执行。
 */
export function createNativeEmotionClock(ctx: Live2DCtx) {
  function syncIntent() {
    if (ctx.session?.capability.emotionChannel !== 'bridge' || !ctx.emotionRuntime) return
    ctx.session.sendEmotion?.(ctx.emotionRuntime.lastEmotion(), ctx.emotionRuntime.intensity())
  }

  function stop() {
    if (ctx.frames.nativeEmotion) window.cancelAnimationFrame(ctx.frames.nativeEmotion)
    ctx.frames.nativeEmotion = 0
    ctx.nativeEmotionLastFrame = 0
  }

  function tick(now: number) {
    ctx.frames.nativeEmotion = 0
    if (
      ctx.destroyed.value
      || isStageHidden(ctx) || prefersReducedMotion()
      || !ctx.model?.visible
      || ctx.session?.capability.emotionChannel !== 'bridge'
    ) return
    const dt = Math.min(0.12, (now - ctx.nativeEmotionLastFrame) / 1000 || 1 / 60)
    ctx.nativeEmotionLastFrame = now
    ctx.emotionRuntime?.update(dt)
    if (ctx.stageEl && ctx.emotionRuntime) ctx.stageEl.dataset.emotionIntensity = ctx.emotionRuntime.intensity().toFixed(3)
    syncIntent()
    ctx.frames.nativeEmotion = window.requestAnimationFrame(tick)
  }

  function start() {
    if (ctx.session?.capability.emotionChannel !== 'bridge' || ctx.frames.nativeEmotion || isStageHidden(ctx) || prefersReducedMotion()) return
    ctx.nativeEmotionLastFrame = performance.now()
    ctx.frames.nativeEmotion = window.requestAnimationFrame(tick)
  }

  return { start, stop, syncIntent }
}

/**
 * 指针凝视控制器：窗口内 mousemove/mouseleave 驱动 + 自包含 rAF 平滑循环 + 桌面全局指针入口。
 * 凝视共享值存 ctx.gaze（applyParameters 的参数回退路径读取 currentX/Y）。
 * DOM 监听移除（destroy）与 rAF 取消（destroyRuntime）仍由 lifecycle 统一执行。
 */
export function createPointerGazeController(ctx: Live2DCtx) {
  let pendingPointer: { x: number; y: number; global: boolean; token: number } | null = null

  function queuePointer(x: number, y: number, global: boolean) {
    if (ctx.session?.kind === 'native' || !ctx.ready.value || !ctx.model || ctx.destroyed.value || isStageHidden(ctx) || prefersReducedMotion()) return
    // High-rate pointer devices can deliver many events per rendered frame.
    // Measure the stage once, using the latest coordinates at frame time.
    pendingPointer = { x, y, global, token: ctx.lifecycleToken }
    schedule()
  }

  function bind() {
    if (!ctx.stageEl || ctx.pointerGazeHandler) return
    ctx.pointerGazeHandler = (event) => {
      queuePointer(event.clientX, event.clientY, false)
    }
    ctx.pointerGazeLeaveHandler = release
    ctx.stageEl.addEventListener('mousemove', ctx.pointerGazeHandler)
    ctx.stageEl.addEventListener('mouseleave', ctx.pointerGazeLeaveHandler)
  }

  function schedule() {
    if (ctx.session?.kind === 'native' || ctx.frames.gaze || !ctx.ready.value || !ctx.model || isStageHidden(ctx) || prefersReducedMotion()) return
    ctx.gaze.lastFrame = performance.now()
    ctx.frames.gaze = window.requestAnimationFrame(runFrame)
  }

  function runFrame(now: number) {
    ctx.frames.gaze = 0
    const pointer = pendingPointer
    pendingPointer = null
    if (ctx.session?.kind === 'native' || !ctx.ready.value || !ctx.model || ctx.destroyed.value || isStageHidden(ctx) || prefersReducedMotion()) return
    if (pointer && pointer.token === ctx.lifecycleToken) {
      const rect = ctx.stageEl?.getBoundingClientRect()
      if (rect?.width && rect.height) {
        const target = gazeFromClientPoint(pointer.x, pointer.y, rect, pointer.global ? 0.82 : 1)
        ctx.gaze.x = target.x
        ctx.gaze.y = target.y
        ctx.gaze.active = true
        ctx.gaze.kind = pointer.global ? 'global' : typeof ctx.model.focus === 'function' ? 'native' : 'fallback'
      }
    }
    const dt = Math.max(1 / 240, Math.min(0.05, (now - ctx.gaze.lastFrame) / 1000))
    ctx.gaze.lastFrame = now
    const next = stepGaze(
      { x: ctx.gaze.currentX, y: ctx.gaze.currentY },
      { x: ctx.gaze.x, y: ctx.gaze.y },
      dt,
      ctx.gaze.active ? 12 : 6,
    )
    ctx.gaze.currentX = next.x
    ctx.gaze.currentY = next.y
    const focus = ctx.model.focus
    if (focus) {
      const screen = ctx.session?.getScreenSize() ?? { width: 420, height: 610 }
      focus.call(
        ctx.model,
        (ctx.gaze.currentX + 1) * 0.5 * screen.width,
        (1 - ctx.gaze.currentY) * 0.5 * screen.height,
      )
    }
    if (ctx.stageEl) {
      ctx.stageEl.dataset.pointerFocus = ctx.gaze.active ? ctx.gaze.kind : 'idle'
      ctx.stageEl.dataset.pointerGazeX = ctx.gaze.currentX.toFixed(3)
      ctx.stageEl.dataset.pointerGazeY = ctx.gaze.currentY.toFixed(3)
    }
    const settled = gazeSettled(
      { x: ctx.gaze.currentX, y: ctx.gaze.currentY },
      { x: ctx.gaze.x, y: ctx.gaze.y },
    )
    if (settled) {
      ctx.gaze.currentX = ctx.gaze.x
      ctx.gaze.currentY = ctx.gaze.y
      return
    }
    ctx.frames.gaze = window.requestAnimationFrame(runFrame)
  }

  function release() {
    pendingPointer = null
    ctx.gaze.active = false
    ctx.gaze.x = 0
    ctx.gaze.y = 0
    ctx.gaze.kind = 'idle'
    if (ctx.stageEl) ctx.stageEl.dataset.pointerFocus = 'idle'
    schedule()
  }

  /**
   * 全局目光凝视（桌面悬浮窗外）：主进程轮询屏幕鼠标坐标并经 IPC 送达。
   * 与窗口内 DOM 逻辑共用同一套归一化与 focus 坐标变换；窗口内更新由
   * DOM 事件负责（更平滑），这里只处理鼠标在窗口外的时刻。
   */
  function setGlobalPointer(screenX: number, screenY: number, windowBounds: { x: number; y: number; width: number; height: number }): void {
    // 无边框窗口的 bounds 即内容区在屏幕上的位置：clientX = 屏幕坐标 − bounds
    const clientX = screenX - windowBounds.x
    const clientY = screenY - windowBounds.y
    queuePointer(clientX, clientY, true)
  }

  return { bind, release, setGlobalPointer }
}

/**
 * 每帧参数写入热路径：口型/眨眼/登场窗口/叠层守卫与回落/情绪平滑/凝视回退。
 * 被 beforeModelUpdate 钩子与 setMouth 双入口调用；原生后端只传口型意图。
 * 全部事故注释是实机实证记录，禁止改写。
 */
export function createParameterFrame(
  ctx: Live2DCtx,
  hooks: {
    beginOverlaySettle: () => void
  },
) {
  let parameterDefaults: Record<string, number> = {}
  function apply() {
    if (!ctx.model?.visible) return
    const now = performance.now()
    const dt = Math.min(0.12, (now - ctx.lastParamFrame) / 1000 || 1 / 60)
    ctx.lastParamFrame = now
    if (ctx.session?.capability.parameterOverride === false) {
      // 原生后端：只传口型意图，参数级写入由 Cubism Native 按作者工程执行。
      // blinkScheduler / MOUTH_PARAMS 参数 hack 全部退役。情绪推进只有一个
      // 时钟（nativeEmotionTick 的 requestAnimationFrame），口型回调不得再次
      // update emotionRuntime，否则同一帧会被推进两次。
      if (ctx.speaking && ctx.adapter?.mouth) ctx.session.sendMouthLevel?.(ctx.mouthValue.value)
      if (ctx.stageEl) ctx.stageEl.dataset.blink = '1.000'
      return
    }
    try {
      // Cubism motion/physics run before this event. Write with full weight so
      // their idle values cannot overwrite the audio amplitude or emotion.
      if (ctx.speaking) {
        const mouth = ctx.adapter?.mouth
        if (mouth) ctx.model.setParameterValueById(mouth.id, Math.max(mouth.range?.[0] ?? -Infinity,
          Math.min(mouth.range?.[1] ?? Infinity, mouth.closed !== undefined && mouth.open !== undefined
            ? mouth.closed + normalizedLevel(ctx.mouthValue.value) * (mouth.open - mouth.closed) : ctx.mouthValue.value * mouth.scale)), 1)
      }
      // 覆盖式眨眼：双眼参数永远写同一个值（1=睁、0=闭），修掉作者眼曲线
      // 左右眼不同步造成的"单眼 Wink"，并保证定时眨眼（见 blinkScheduler）。
      // 登场动作（Start 组）期间暂停覆盖：其眼曲线左右同步（含开场闭眼），
      // 让作者动画原样呈现。
      // Cubism 在本帧参数钩子之前更新动作状态。优先按实际结束交还控制权，
      // 避免短变体结束后仍按整组最长时长放行叠层；旧运行库保留计时兜底。
      const activeGroup = ctx.model.getActiveMotionGroup?.()
      const entranceGroup = ctx.adapter?.entranceGroup
      const inEntrance = Boolean(entranceGroup && now < ctx.entranceUntil
        && (activeGroup === undefined || activeGroup === entranceGroup))
      if (!inEntrance) ctx.entranceUntil = 0
      if (ctx.activeInteraction && activeGroup !== undefined && activeGroup !== ctx.activeInteraction) {
        ctx.activeInteraction = ''
        clearTimeout(ctx.timers.interaction)
        ctx.timers.interaction = 0
      }
      if (inEntrance) {
        if (ctx.stageEl) ctx.stageEl.dataset.blink = '1.000'
      } else {
        const blinkValue = ctx.blinkScheduler.update(dt)
        const blinkIds = ctx.adapter?.blink
        if (blinkIds?.length) {
          for (const id of blinkIds) if (!ctx.expressionParamIds.has(id)) {
            const binding = ctx.adapter?.blinkCalibration?.[id]
            const value = binding ? binding.closed + normalizedLevel(blinkValue) * (binding.open - binding.closed) : blinkValue
            ctx.model.setParameterValueById(id, value, 1)
          }
        }
        if (ctx.stageEl) ctx.stageEl.dataset.blink = blinkValue.toFixed(3)
      }
      if (ctx.stageEl) ctx.stageEl.dataset.entrance = inEntrance ? '1' : '0'
      // 叠层参数守卫 + 平滑回落（2026-08-23 换装闪回修复）：Idle 动作
      // Idle_6 会把 Param36/37 拉出隐藏态（到 5+），静止时叠层显示 →
      // 眼睛/全身发灰；互动（Tap）或登场（Start）播放期间让动作曲线驱动
      // 叠层（设计行为）。动作曲线交还所有权的瞬间（entranceUntil 过期/
      // 互动计时清空 activeInteraction）启动 smoothstep 回落（与原生端
      // OVERLAY_SETTLE_SECONDS 同款），替代原先的单帧硬写——后者让换装
      // 部件一帧内消失/回穿，视觉上是"闪一下"；回落结束后恢复每帧硬性
      // 写回隐藏态（0/-1 分组）——与 native 端按 profile 回落及隐藏
      // 守卫的行为一致。
      const interactionPlaying = ctx.activeInteraction !== ''
      const overlayByMotion = inEntrance || interactionPlaying
      if (overlayByMotion) {
        ctx.overlaySettle = null
      } else if (ctx.overlayWasByMotion && ctx.adapter?.overlaySettle) {
        hooks.beginOverlaySettle()
      }
      ctx.overlayWasByMotion = overlayByMotion
      const overlay = ctx.adapter?.overlaySettle
      if (!overlayByMotion && overlay) {
        if (ctx.overlaySettle) {
          const t = Math.min(1, (now - ctx.overlaySettle.start) / overlay.settleMs)
          const eased = t * t * (3 - 2 * t)
          for (const { id, from, to } of ctx.overlaySettle.entries) {
            try { ctx.model.setParameterValueById(id, from + (to - from) * eased, 1) } catch { /* 参数缺失忽略 */ }
          }
          if (t >= 1) ctx.overlaySettle = null
        } else {
          for (const [id, value] of Object.entries(overlay.resetDefaults)) {
            try { ctx.model.setParameterValueById(id, value, 1) } catch { /* 参数缺失忽略 */ }
          }
        }
      }
      if (!ctx.emotionRuntime) return
      ctx.emotionRuntime.update(dt)
      if (ctx.stageEl) ctx.stageEl.dataset.emotionIntensity = ctx.emotionRuntime.intensity().toFixed(3)
      const frame = ctx.emotionRuntime.performanceFrame()
      if (!prefersReducedMotion()) {
        void ctx.nativeAnimationAdapter.apply(frame.nativeAnimation, ctx.model, ctx.character.value)
      }
      const targets = { ...frame.live2dParams, ...ctx.emotionRuntime.targets() }
      const releasing = new Set<string>()
      // Read real Core defaults once when the model loads. Imported eye-open
      // or custom face parameters must not be guessed neutral at zero.
      for (const id of Object.keys(ctx.emotionCurrent)) if (!(id in targets)) {
        const neutral = ctx.adapter?.emotionParams.neutral?.[id] ?? parameterDefaults[id]
        if (typeof neutral !== 'number') { delete ctx.emotionCurrent[id]; continue }
        targets[id] = neutral
        releasing.add(id)
      }
      for (const id of ctx.expressionParamIds) { delete targets[id]; delete ctx.emotionCurrent[id] }
      for (const id of ctx.nativeAnimationAdapter.activeSuppressedParamIds()) {
        delete targets[id]
        delete ctx.emotionCurrent[id]
      }
      if (typeof ctx.model.focus === 'function') {
        // pixi-live2d-display already maps focus to the model's authored eye
        // and head parameters. Do not overwrite those values with SoulLink.
        if (ctx.gaze.active) {
          for (const id of ctx.adapter?.focus || []) {
            delete targets[id]
            delete ctx.emotionCurrent[id]
          }
        }
      } else {
        // Keep a parameter fallback for runtimes without the native focus API.
        if (ctx.gaze.active || Math.abs(ctx.gaze.currentX) > 0.01 || Math.abs(ctx.gaze.currentY) > 0.01) {
          targets.ParamEyeBallX = ctx.gaze.currentX
          targets.ParamEyeBallY = ctx.gaze.currentY
        }
      }
      for (const [id, target] of Object.entries(targets)) {
        const current = ctx.emotionCurrent[id] ?? parameterDefaults[id] ?? target
        const next = current + (target - current) * Math.min(1, dt * 6)
        ctx.emotionCurrent[id] = next
        ctx.model.setParameterValueById(id, next, 1)
      }
      // 已回到作者中性值的参数交还给 idle 动作，不要求默认值为零。
      for (const id of releasing) {
        if (id in ctx.emotionCurrent && Math.abs(ctx.emotionCurrent[id] - targets[id]) < 0.004) {
          ctx.model.setParameterValueById(id, targets[id], 1)
          delete ctx.emotionCurrent[id]
        }
      }
    } catch {}
  }

  function bindMouthOverride() {
    if (!ctx.model || ctx.mouthHooked) return
    // 原生后端：参数由作者工程执行，不需要 beforeModelUpdate 钩子
    if (ctx.session?.capability.parameterOverride === false) return
    const snapshot = ctx.model.enumerateParameters?.()
    parameterDefaults = snapshot?.supported ? Object.fromEntries(snapshot.parameters.map(param => [param.id, param.defaultValue])) : {}
    ctx.mouthHooked = true
    ctx.model.onBeforeModelUpdate(apply)
  }

  return { apply, bindMouthOverride }
}
