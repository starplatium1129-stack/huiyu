/** Pause targets include the silence already present on both sides of a cut. */
export function irodoriPauseMs(text: string): number {
  if (/(?:…|\.{3})[。！？!?♡♥♪♫☆★～〜/wW\s]*$/u.test(text)) return 750
  if (/[！？!?][♡♥♪♫☆★～〜/wW\s]*$/u.test(text)) return 430
  if (/[。；;.][♡♥♪♫☆★～〜/wW\s]*$/u.test(text)) return 480
  if (/[、，,][♡♥♪♫☆★～〜/wW\s]*$/u.test(text)) return 200
  return 0 // Never add a pause at an arbitrary length limit.
}

export interface IrodoriTiming {
  paragraph: boolean
  afterMs: number
  leadingMs: number
  trailingMs: number
}

/** Measure mono PCM in 10 ms windows at -40 dBFS, even across network packets. */
export class SpeechEdges {
  private count = 0
  private energy = 0
  heard = false

  constructor(private timing: IrodoriTiming) {}

  read(bytes: Uint8Array, previousLow: number | null, rate: number) {
    const frame = Math.round(rate / 100)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let i = previousLow === null ? 0 : -1; i + 1 < bytes.length; i += 2) {
      const sample = i < 0 ? (view.getInt8(0) << 8) + previousLow! : view.getInt16(i, true)
      this.energy += sample * sample
      if (++this.count < frame) continue
      if (this.energy < frame * 327.68 ** 2) {
        if (!this.heard) this.timing.leadingMs += 10
        this.timing.trailingMs += 10
      } else {
        this.heard = true
        this.timing.trailingMs = 0
      }
      this.energy = this.count = 0
    }
  }
}
