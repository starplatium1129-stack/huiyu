/** Only one GPU request at a time. Replacing the pending stroke also
 * invalidates a completed frame whose fetch or decode is still in flight. */
export class PreviewQueue<T> {
  private revision = 0
  private active?: AbortController
  private timer?: ReturnType<typeof setTimeout>
  private pending?: (signal: AbortSignal) => Promise<T>

  private readonly publish: (value: T) => void
  private readonly fail: (error: unknown) => void

  constructor(publish: (value: T) => void, fail: (error: unknown) => void) {
    this.publish = publish
    this.fail = fail
  }

  clear() {
    this.revision++
    clearTimeout(this.timer)
    this.pending = undefined
    this.active?.abort()
  }

  schedule(render: (signal: AbortSignal) => Promise<T>, delay = 180) {
    this.clear()
    this.timer = setTimeout(() => {
      this.pending = render
      void this.drain()
    }, delay)
  }

  private async drain() {
    if (this.active || !this.pending) return
    const run = this.pending, current = this.revision
    this.pending = undefined
    const controller = new AbortController()
    this.active = controller
    try {
      const frame = await run(controller.signal)
      if (current === this.revision) this.publish(frame)
    } catch (error) {
      if (current === this.revision) this.fail(error)
    } finally {
      this.active = undefined
      void this.drain()
    }
  }
}
