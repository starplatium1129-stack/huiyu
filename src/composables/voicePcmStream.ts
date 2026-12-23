import { runtimeFetch } from '../platform/runtimeUrl.ts'
import { IRODORI_REQUEST_TIMEOUT_MS } from '../application/voice/enginePolicy.ts'
import { SpeechEdges, type IrodoriTiming } from './voice/irodoriPauses.ts'
import { tComposablesVoice } from '@/i18n/composablesVoice'

/** Mono PCM16 WAV encoding shared by microphone input and synthesized speech. */
function createPcm16MonoWavHeader(dataSize: number, sampleRate: number): ArrayBuffer {
  const header = new ArrayBuffer(44)
  const view = new DataView(header)
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataSize, true)
  return header
}

/** 将单声道 Float32 采样编码为标准 WAV（PCM16）。 */
export function encodeWav16k(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataSize = samples.length * 2
  const bytes = new Uint8Array(44 + dataSize)
  bytes.set(new Uint8Array(createPcm16MonoWavHeader(dataSize, sampleRate)))
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
  }
  return bytes
}

/** 线性插值重采样到 16kHz。 */
export function resampleTo16k(input: Float32Array, srcRate: number): Float32Array {
  if (srcRate === 16_000) return input
  if (srcRate <= 0 || !Number.isFinite(srcRate)) return input
  const ratio = srcRate / 16_000
  const out = new Float32Array(Math.max(1, Math.round(input.length / ratio)))
  for (let i = 0; i < out.length; i += 1) {
    const pos = i * ratio
    const i0 = Math.min(input.length - 1, Math.floor(pos))
    const i1 = Math.min(input.length - 1, i0 + 1)
    const frac = pos - i0
    out[i] = input[i0] * (1 - frac) + input[i1] * frac
  }
  return out
}

interface PcmPacket {
  bytes: Uint8Array<ArrayBuffer>
  previousLow: number | null
  samples: number
}

/** One PCM request owns its decoder, playback nodes and cancellation. */
export class VoicePcmStream {
  private abort = new AbortController()
  private task: Promise<Blob> | null = null
  private rate = 48000
  private parts: ArrayBuffer[] = []
  private packets: PcmPacket[] = []
  private sources = new Set<AudioBufferSourceNode>()
  private context: AudioContext | null = null
  private destination: AudioNode | null = null
  private nextTime = 0
  private complete = false
  private cancelled = false
  private stopReason: Error | null = null
  private playbackTimer: ReturnType<typeof setTimeout> | null = null
  private started = false
  private speculativeStatus: 'hit' | 'inflight-hit' | 'miss' | null = null
  private onStarted: (() => void) | null = null
  private resolvePlayback: (() => void) | null = null
  private rejectPlayback: ((error: unknown) => void) | null = null
  private onContextStateChange = () => {
    if (this.context?.state === 'closed') { this.fail(new Error(tComposablesVoice('vpsPlaybackInterrupted'))); return }
    if (this.context?.state === 'running') {
      try { this.schedule() } catch (error) { this.fail(error) }
    }
  }

  private edges?: SpeechEdges
  private speechAt = 0

  constructor(private url: string, private timing?: IrodoriTiming, private wholeWave = false) {
    if (timing) this.edges = new SpeechEdges(timing)
  }

  get playing() { return this.sources.size > 0 }
  get remainingMs() { return this.context ? Math.max(0, (this.nextTime - this.context.currentTime) * 1000) : 0 }
  get speculativeHit() { return this.speculativeStatus }

  start(): Promise<Blob> {
    if (!this.task) {
      this.task = this.stopReason ? Promise.reject(this.stopReason) : this.read()
      // A prefetched request may fail before it is selected for playback.
      void this.task.catch(() => {})
    }
    return this.task
  }

  private async read(): Promise<Blob> {
    const timer = setTimeout(() => this.fail(new Error(tComposablesVoice('vpsGenTimeout'))),
      this.wholeWave ? IRODORI_REQUEST_TIMEOUT_MS : 180_000)
    try {
      const response = await runtimeFetch(this.url, { signal: this.abort.signal })
      if (!response.ok) {
        const value = await response.json().catch(() => null)
        throw new Error(value?.error || tComposablesVoice('vpsRequestFailed', { status: response.status }))
      }
      const spec = response.headers.get('X-Tts-Speculative')
      if (spec === 'hit' || spec === 'inflight-hit' || spec === 'miss') {
        this.speculativeStatus = spec
      }
      this.rate = this.wholeWave ? 48000 : Number(response.headers.get('X-Audio-Sample-Rate'))
      const invalidPcm = response.headers.get('X-Audio-Format') !== 'pcm_s16le'
        || response.headers.get('X-Audio-Channels') !== '1'
        || !Number.isInteger(this.rate) || this.rate < 8000 || this.rate > 96000
      if (!response.body || (!this.wholeWave && invalidPcm)) {
        throw new Error(tComposablesVoice('vpsInvalidChunk'))
      }
      const reader = response.body.getReader()
      // Cold Irodori uses /api/tts and the runtime's fixed 44-byte PCM WAV header.
      const header = this.wholeWave ? new Uint8Array(44) : null
      let tail: number | null = null, bytes = 0
      try {
        while (!this.cancelled) {
          const { value, done } = await reader.read()
          if (done) break
          if (!value?.length) continue
          let data = value
          if (header && bytes < header.length) {
            const prefix = data.subarray(0, header.length - bytes)
            header.set(prefix, bytes)
            data = data.subarray(prefix.length)
          }
          bytes += value.length
          if (bytes > 128 * 1024 * 1024) throw new Error(tComposablesVoice('vpsChunkTooLong'))
          if (!data.length) continue
          // One owned PCM chunk serves both replay and pending playback. Decode
          // into the actual AudioBuffer only when the graph can schedule it.
          const pcm = Uint8Array.from(data)
          this.parts.push(pcm.buffer)
          const length: number = pcm.length + Number(tail !== null)
          const samples = Math.floor(length / 2)
          this.edges?.read(pcm, tail, this.rate)
          if (samples) this.packets.push({ bytes: pcm, previousLow: tail, samples })
          tail = length % 2 ? pcm[pcm.length - 1]! : null
          if (samples && !header) this.schedule()
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      if (this.stopReason) throw this.stopReason
      if (header) {
        bytes -= header.length
        const expected = new Uint8Array(createPcm16MonoWavHeader(bytes, this.rate))
        if (bytes <= 0 || !header.every((v, i) => v === expected[i])) throw new Error(tComposablesVoice('vpsInvalidWav'))
      }
      if (!bytes || tail !== null) throw new Error(tComposablesVoice('vpsIncompleteChunk'))
      const wave = this.wave(bytes)
      this.parts = []
      this.complete = true
      if (this.packets.length) this.schedule()
      this.finishIfIdle()
      return wave
    } catch (error) {
      this.fail(error)
      throw this.stopReason
    } finally { clearTimeout(timer) }
  }

  play(context: AudioContext, destination: AudioNode, onStarted: () => void, speechAt = 0): Promise<void> {
    if (this.cancelled) return this.stopReason?.name === 'AbortError' ? Promise.resolve() : Promise.reject(this.stopReason)
    this.context = context; this.destination = destination; this.onStarted = onStarted
    this.speechAt = speechAt
    context.addEventListener('statechange', this.onContextStateChange)
    const result = new Promise<void>((resolve, reject) => {
      this.resolvePlayback = resolve; this.rejectPlayback = reject
    })
    // resume() may remain pending under autoplay restrictions. The playback
    // deadline also bounds a suspended/interrupted context after download ends.
    this.playbackTimer = setTimeout(() => this.fail(new Error(tComposablesVoice('vpsPlayTimeout'))),
      this.wholeWave ? IRODORI_REQUEST_TIMEOUT_MS + 270_000 : 270_000)
    const begin = () => {
      if (this.cancelled) return
      if (context.state !== 'running') { this.fail(new Error(tComposablesVoice('vpsAudioLocked'))); return }
      try { this.schedule() } catch (error) { this.fail(error); return }
      void this.start().then(() => this.finishIfIdle(), error => this.fail(error))
    }
    if (context.state === 'running') begin()
    else void context.resume().then(begin, () => this.fail(new Error(tComposablesVoice('vpsAutoplayBlocked'))))
    return result
  }

  private schedule() {
    if (!this.context || !this.destination || this.context.state !== 'running' || this.cancelled) return
    if (this.wholeWave && !this.complete) return
    // Never buffer the first sentence. On later cuts wait only for the leading
    // silence measurement, and let any real network/synthesis delay count too.
    const remaining = this.speechAt - performance.now() - (this.timing?.leadingMs ?? 0)
    if (!this.started && remaining > 20 && this.edges && !this.edges.heard && !this.complete) return
    while (this.packets.length) {
      const { bytes, previousLow, samples } = this.packets.shift()!
      const buffer = this.context.createBuffer(1, samples, this.rate)
      const output = buffer.getChannelData(0)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let next = 0, offset = 0
      if (previousLow !== null) {
        const raw = previousLow | (bytes[0]! << 8)
        output[next++] = (raw < 0x8000 ? raw : raw - 0x10000) / 32768
        offset = 1
      }
      for (; next < output.length; next++, offset += 2) {
        output[next] = view.getInt16(offset, true) / 32768
      }
      const source = this.context.createBufferSource()
      this.sources.add(source)
      source.buffer = buffer
      source.connect(this.destination)
      source.onended = () => {
        source.disconnect(); this.sources.delete(source); this.finishIfIdle()
      }
      const now = this.context.currentTime
      // Add scheduling lead only at startup or after a real underrun. Adding
      // it to a still-queued seam inserts silence between valid PCM samples.
      if (!this.started) this.nextTime = now + Math.max(.02, remaining / 1000)
      else if (this.nextTime < now) this.nextTime = now + .02
      source.start(this.nextTime)
      this.nextTime += buffer.duration
      if (!this.started) { this.started = true; this.onStarted?.() }
    }
    this.finishIfIdle()
  }

  private finishIfIdle() {
    if (this.complete && !this.packets.length && !this.sources.size) this.finishPlayback()
  }

  private finishPlayback() {
    if (this.playbackTimer !== null) clearTimeout(this.playbackTimer)
    this.playbackTimer = null
    if (this.stopReason && this.stopReason.name !== 'AbortError') this.rejectPlayback?.(this.stopReason)
    else this.resolvePlayback?.()
    this.resolvePlayback = null; this.rejectPlayback = null
    this.context?.removeEventListener('statechange', this.onContextStateChange)
    this.context = null; this.destination = null; this.onStarted = null
  }

  private fail(error: unknown) {
    this.stopReason ??= error instanceof Error ? error : new Error(String(error))
    this.cancel()
  }

  cancel() {
    this.stopReason ??= new DOMException('aborted', 'AbortError')
    this.cancelled = true; this.abort.abort()
    for (const source of this.sources) {
      source.onended = null
      try { source.stop() } catch {}
      source.disconnect()
    }
    this.sources.clear(); this.packets = []; this.parts = []
    this.finishPlayback()
  }

  private wave(bytes: number): Blob {
    return new Blob([createPcm16MonoWavHeader(bytes, this.rate), ...this.parts], { type: 'audio/wav' })
  }
}
