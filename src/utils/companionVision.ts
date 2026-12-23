import { browserFetch } from '@/api/client'
import { executeCompanionTool } from '@/composables/chat/executeCompanionTool'
import { confirmAction } from '@/composables/useConfirm'
import { acquireCompanionCaptureExclusion, getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { tUtilsCompanionLazy } from '../i18n/utilsCompanionLazy.ts'
/**
 * 桌宠屏幕感知与多模态视觉工具集
 *
 * 支持：
 * 1. 原生 getDisplayMedia 屏幕截帧
 * 2. 图片 Blob / File 转换为 DataURL
 * 3. 角色专属看屏锐评 Prompt 生成
 */

// i18n-ignore: LLM screen-watch prompt instruction, not UI
const SCREEN_SELF_AWARENESS_HINT = '（你正以桌面伙伴的身份陪在我屏幕旁边，直接用自然口语简短回应 1–2 句即可，别长篇大论播报界面；若画面里偶尔带到你自己的桌宠立绘或绘遇窗口，那是你自己，直接略过别说成陌生小人）'

/** 根据角色生成看屏锐评的 Prompt */
export function getCharacterInspectionPrompt(character: string): string {
  if (character === 'natsume') {
    // i18n-ignore: LLM screen-watch prompt instruction, not UI
    return `${SCREEN_SELF_AWARENESS_HINT}夏目，帮我瞄一眼现在屏幕上的东西，用你平时的口吻简短锐评一两句吧～`
  }
  if (character === 'nene') {
    // i18n-ignore: LLM screen-watch prompt instruction, not UI
    return `${SCREEN_SELF_AWARENESS_HINT}宁宁，看看我现在的屏幕，觉得怎么样呀？`
  }
  // i18n-ignore: LLM screen-watch prompt instruction, not UI
  return `${SCREEN_SELF_AWARENESS_HINT}帮我看看现在的屏幕画面，随口聊一两句吧～`
}

/**
 * 抓取当前屏幕的一帧画面并转为压缩后的 DataURL (1080p 紧凑格式，防传输超限)
 */
export async function captureScreenFrame(origin: string, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted()
  if (getDesktopCapabilities()) {
    const releaseCaptureExclusion = await acquireCompanionCaptureExclusion()
    try {
      signal.throwIfAborted()
      const result = await executeCompanionTool('capture_screen', {}, signal, origin)
      signal.throwIfAborted()
      if (result.cancelled) return null
      if (!result.ok) throw new Error(result.output || tUtilsCompanionLazy('screenNotCapturedRetry'))
      if (!result.imageDataUrl) throw new Error(tUtilsCompanionLazy('screenImageInvalidRetry'))
      try {
        const frame = await browserFetch(result.imageDataUrl, { signal }).then(response => response.blob())
        return await imageForInspection(frame, signal)
      } catch {
        signal.throwIfAborted()
        throw new Error(tUtilsCompanionLazy('screenImageUnreadableRetry'))
      }
    } finally {
      releaseCaptureExclusion()
    }
  }
  // Browser sharing starts in the original click, before any network await.
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    throw new Error(tUtilsCompanionLazy('browserNoScreenShare'))
  }
  let stream: MediaStream | null = null
  const deadline = AbortSignal.any([AbortSignal.timeout(45_000), signal])
  const stopTracks = () => stream?.getTracks().forEach(track => track.stop())
  let rejectInterrupted = () => {}
  const interrupted = new Promise<never>((_, reject) => {
    rejectInterrupted = () => reject(deadline.reason)
    deadline.addEventListener('abort', rejectInterrupted, { once: true })
  })
  let video: HTMLVideoElement | null = null
  let dataUrl: string
  try {
    const acquisition = navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 },
        frameRate: { ideal: 5, max: 10 },
      },
      audio: false,
    })
    void acquisition.then(value => { if (deadline.aborted) value.getTracks().forEach(track => track.stop()) }, () => {})
    stream = await Promise.race([acquisition, interrupted])
    deadline.throwIfAborted()
    deadline.addEventListener('abort', stopTracks, { once: true })
    const videoTrack = stream.getVideoTracks()[0]
    if (!videoTrack || videoTrack.readyState !== 'live') throw new Error(tUtilsCompanionLazy('noScreenFrameAcquired'))

    video = document.createElement('video')
    video.srcObject = stream
    video.muted = true
    await Promise.race([video.play(), interrupted])
    deadline.throwIfAborted()

    const canvas = document.createElement('canvas')
    if (videoTrack.readyState !== 'live' || videoTrack.muted || !video.videoWidth || !video.videoHeight) {
      throw new Error(tUtilsCompanionLazy('screenUnavailableRestore'))
    }
    const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(tUtilsCompanionLazy('screenReadFailedRetry'))

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    dataUrl = canvas.toDataURL('image/jpeg', 0.82)
  } finally {
    deadline.removeEventListener('abort', stopTracks)
    deadline.removeEventListener('abort', rejectInterrupted)
    stopTracks()
    if (video) { video.pause(); video.srcObject = null }
  }
  // The picker authorizes local acquisition, not transmission. Release its
  // tracks before asking the user about the destination of this single frame.
  return await confirmAction({ title: tUtilsCompanionLazy('sendFrameConfirmTitle'),
    message: tUtilsCompanionLazy('sendFrameConfirmMessage', { origin }),
    confirmLabel: tUtilsCompanionLazy('sendFrameConfirmBtn'), cancelLabel: tUtilsCompanionLazy('sendFrameCancelBtn'), timeoutMs: 60_000, signal }) ? dataUrl : null
}

/** Bound the vision payload while leaving clipboard/gallery originals intact. */
export async function imageForInspection(blob: Blob, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const bitmap = await createImageBitmap(blob)
  try {
    signal?.throwIfAborted()
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error(tUtilsCompanionLazy('clipboardImageReadFailed'))
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', .85)
  } finally { bitmap.close() }
}

