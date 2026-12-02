import { createFluidMotion, TOGGLE_SPRING } from '@/utils/fluidSpring'
import { onActivated, onDeactivated, onMounted, onScopeDispose, readonly, shallowRef, watch } from 'vue'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

/** Binary control artwork follows one continuous spring; native state commits
 * immediately. CSS reversing-shortening must not accelerate repeated presses. */
export function useToggleMotion(selected: () => boolean, paint: (progress: number) => void) {
  let motion: ReturnType<typeof createFluidMotion> | undefined
  function start() {
    if (motion) return
    const initial = Number(selected())
    motion = createFluidMotion([initial], ([progress]) => paint(progress), TOGGLE_SPRING.frequency, TOGGLE_SPRING.damping)
    paint(initial)
  }
  function stop() {
    motion?.dispose()
    motion = undefined
    paint(Number(selected()))
  }
  watch(selected, value => motion?.to([Number(value)]), { flush: 'post' })
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onScopeDispose(stop)
}

/** Keep component effects in sync with the system and the user's live override. */
export function useMotionPreference() {
  const reduced = shallowRef(prefersReducedMotion())
  let release: (() => void) | undefined
  const update = () => { reduced.value = prefersReducedMotion() }
  function start() { update(); release ??= listenMotionChanges(update) }
  function stop() { release?.(); release = undefined }
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onScopeDispose(stop)
  return readonly(reduced)
}
