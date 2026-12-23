import { runtimeFetch } from '../../platform/runtimeUrl.ts'
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
const INPAINT_MAX_EDGE = 1216
const INPAINT_MAX_AREA = 1_400_000
function inpaintCanvasSize(sourceWidth: number, sourceHeight: number): { width: number; height: number } | null {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) return null
  const scale = Math.min(1, INPAINT_MAX_EDGE / Math.max(sourceWidth, sourceHeight), Math.sqrt(INPAINT_MAX_AREA / (sourceWidth * sourceHeight)))
  return { width: Math.max(512, Math.floor((sourceWidth * scale) / 16) * 16), height: Math.max(512, Math.floor((sourceHeight * scale) / 16) * 16) }
}
import { useToast } from '../../composables/useToast.ts'
import { tInpaintRuntime } from '../../i18n/inpaintRuntime.ts'

export interface InpaintSource {
  url: string | null | undefined
  blob: Blob | null | undefined
  historyId: string | number | null
}

interface InpaintImageSourceDeps {
  open: () => boolean
  source: () => InpaintSource
  previewImage: () => HTMLImageElement | null
  /** 图片更换后清空遮罩（useInpaintMaskCanvas.clearMask）。 */
  clearMask: () => void
  /** 画幅探测完成后重同步遮罩画布尺寸（useInpaintMaskCanvas.syncMaskCanvas）。 */
  syncMaskCanvas: () => boolean
}

/**
 * 局部换装弹窗「图片源 + 画幅探测」（2026-08-22 自 AnimaInpaintModal 下沉）。
 *
 * 三个来源的优先级：本地上传（拖拽/选择，blob URL 生命周期自持）→
 * source.blob（引擎结果直通）→ source.url 兜底 fetch。换图时
 * 用实际预览图 onload 探测 naturalWidth/Height 并经 inpaintCanvasSize 收敛
 * 到受支持画幅，同时重置遮罩画布；重开保留编辑，换图/卸载释放 blob URL。
 */
export function useInpaintImageSource(deps: InpaintImageSourceDeps) {
  const uploadedBlob = ref<Blob | null>(null)
  const uploadedUrl = ref<string>('')
  const fileInputRef = ref<HTMLInputElement | null>(null)
  const isDragging = ref(false)
  const detectedResolution = ref<{ width: number; height: number } | null>(null)
  const imageReady = ref(false)
  const previewFailed = ref(false)
  const previewAttempt = ref(0)
  const sourceRevision = ref(0)
  const sourceHistoryId = ref<string | number | null>(null)
  let alive = true, attached = true, decodeRequest = 0

  const activeImageUrl = computed(() => uploadedUrl.value || deps.source().url || '')

  // 自定义属性载体：预览画幅比例规则留在 scoped CSS，内联只承载数据（style-debt 门禁约定）
  const previewSurfaceStyle = computed(() => ({
    '--preview-ratio': detectedResolution.value ? `${detectedResolution.value.width} / ${detectedResolution.value.height}` : undefined,
  }))

  function clearUploadedImage() {
    if (uploadedUrl.value) URL.revokeObjectURL(uploadedUrl.value)
    uploadedBlob.value = null
    uploadedUrl.value = ''
  }

  function triggerUpload() {
    fileInputRef.value?.click()
  }

  function processUploadedFile(file: File) {
    if (!file.type.startsWith('image/')) {
      useToast().error(tInpaintRuntime('invalidImageFile'))
      return
    }
    uploadedBlob.value = file
    if (uploadedUrl.value) {
      URL.revokeObjectURL(uploadedUrl.value)
    }
    uploadedUrl.value = URL.createObjectURL(file)
  }

  function onFileChange(e: Event) {
    const target = e.target as HTMLInputElement
    const file = target.files?.[0]
    if (file) {
      processUploadedFile(file)
    }
    target.value = ''
  }

  function onDrop(e: DragEvent) {
    isDragging.value = false
    const file = e.dataTransfer?.files?.[0]
    if (file) {
      processUploadedFile(file)
    }
  }

  /** 提交用原图 blob：上传 > source.blob > url 兜底拉取。 */
  async function getBlob(signal?: AbortSignal): Promise<Blob | null> {
    if (uploadedBlob.value) {
      return uploadedBlob.value
    }
    const propBlob = deps.source().blob
    if (propBlob && propBlob.size > 0) {
      return propBlob
    }
    if (activeImageUrl.value) {
      try {
        const res = await runtimeFetch(activeImageUrl.value, { cache: 'no-store', signal })
        if (!res.ok) return null
        return await res.blob()
      } catch {
        return null
      }
    }
    return null
  }

  // A different parent result starts a new edit; closing the same edit does not.
  watch([() => deps.source().url, () => deps.source().blob], () => {
    if (uploadedBlob.value) clearUploadedImage()
  }, { flush: 'sync' })

  watch([activeImageUrl, () => deps.source().blob], () => {
    decodeRequest++
    sourceRevision.value++
    // Adopt the URL/blob and its parent together; later gallery selection is not this source.
    sourceHistoryId.value = uploadedBlob.value ? null : deps.source().historyId
    imageReady.value = false
    previewFailed.value = false
    previewAttempt.value = 0
    detectedResolution.value = null
    deps.clearMask()
  }, { immediate: true, flush: 'sync' })

  function currentImage(image: HTMLImageElement, revision: number, attempt: number) {
    return alive && attached && deps.open() && image === deps.previewImage()
      && revision === sourceRevision.value && attempt === previewAttempt.value
  }

  async function measurePreview(image: HTMLImageElement | null) {
    if (!image || imageReady.value) return
    // Capture the element and attempt before yielding; never reread the load event.
    const revision = Number(image.dataset.sourceRevision), attempt = Number(image.dataset.previewAttempt)
    if (!currentImage(image, revision, attempt)) return
    const request = ++decodeRequest
    try {
      await image.decode()
      if (!currentImage(image, revision, attempt) || request !== decodeRequest || imageReady.value) return
      if (!image.naturalWidth || !image.naturalHeight) { previewFailed.value = true; return }
      detectedResolution.value = inpaintCanvasSize(image.naturalWidth, image.naturalHeight)
      imageReady.value = deps.syncMaskCanvas()
      previewFailed.value = !imageReady.value
    } catch {
      if (currentImage(image, revision, attempt) && request === decodeRequest) previewFailed.value = true
    }
  }

  function onPreviewLoad(event: Event) {
    const image = deps.previewImage()
    if (event.target === image) void measurePreview(image)
  }

  function onPreviewError(event: Event) {
    const image = deps.previewImage()
    if (!image || event.target !== image || imageReady.value
      || !currentImage(image, Number(image.dataset.sourceRevision), Number(image.dataset.previewAttempt))) return
    decodeRequest++
    previewFailed.value = true
  }

  function retryPreview() {
    if (!alive || !attached || !deps.open() || imageReady.value) return
    decodeRequest++
    previewFailed.value = false
    previewAttempt.value++
  }

  watch(deps.open, open => {
    decodeRequest++
    if (open) {
      const image = deps.previewImage()
      if (image?.complete) void measurePreview(image)
    }
  }, { flush: 'post' })

  onActivated(() => { attached = true })
  onDeactivated(() => { attached = false; decodeRequest++; isDragging.value = false })
  onBeforeUnmount(() => {
    alive = false; decodeRequest++
    clearUploadedImage()
  })

  return {
    activeImageUrl,
    previewSurfaceStyle,
    detectedResolution,
    imageReady,
    previewFailed,
    previewAttempt,
    sourceRevision,
    sourceHistoryId,
    onPreviewLoad,
    onPreviewError,
    retryPreview,
    /** 本地上传的原图 blob（模板用它区分「已导入外部图片/原图基准」标签）。 */
    uploadedBlob,
    fileInputRef,
    isDragging,
    triggerUpload,
    processUploadedFile,
    onFileChange,
    onDrop,
    getBlob,
  }
}
