<template>
  <div class="image-tools" aria-label="参考图与图像编辑">
    <section class="image-tools-section" aria-labelledby="image-reference-heading">
      <h4 id="image-reference-heading">参考与构图</h4>
      <div class="image-tool-list">
        <details class="reference-interrogate" @toggle="onReferenceToggle">
          <StudioDisclosureSummary class="image-tool-action"><ArchiveIcon name="search" /><span>图片反推</span><small>{{ interrogateMode === 'caption' ? '描述' : '词条' }}</small></StudioDisclosureSummary>
          <div data-disclosure-content class="reference-interrogate-body">
            <div class="image-tool-assist">
              <ToggleSwitch :model-value="interrogateAssist" :disabled="interrogateBusy" @update:model-value="$emit('update:interrogateAssist', $event)">智能精读</ToggleSwitch>
              <small v-if="interrogateAssist" class="image-tool-status">跟随房间当前 AI；不支持看图时仅保留本地 PixAI。</small>
            </div>
            <div class="image-tool-subactions">
              <StudioTooltip anchor content="上传图片，提取画面词条或描述"><button class="btn btn-ghost btn-sm" type="button" :disabled="interrogateBusy || !readiness.available.value" @click="$emit('interrogateUpload')"><ArchiveIcon name="upload" />上传图片</button></StudioTooltip>
              <StudioTooltip anchor content="读取剪贴板图片，也可按 Ctrl+V 粘贴"><button class="btn btn-ghost btn-sm" type="button" :disabled="interrogateBusy || !readiness.available.value" @click="$emit('interrogateClipboard')" @paste="readiness.available.value && $emit('interrogatePaste', $event)"><ArchiveIcon name="copy" />粘贴图片</button></StudioTooltip>
              <StudioTooltip v-if="displayResultUrl" anchor content="提取当前画布的参考词条，保留手写画面描述"><button class="btn btn-ghost btn-sm" type="button" :disabled="interrogateBusy || !readiness.available.value" @click="$emit('interrogateCurrent')"><ArchiveIcon name="image" />使用当前图</button></StudioTooltip>
              <button v-if="interrogateBusy" class="btn btn-ghost btn-sm" type="button" @click="$emit('interrogateCancel')"><ArchiveIcon name="close" />停止反推</button>
            </div>
            <p v-if="interrogateBusy || !readiness.available.value" class="image-tool-status" role="status">{{ interrogateBusy ? '正在反推…' : readiness.status.value.message }}</p>
            <div v-if="interrogateReview" class="image-tool-assist">
              <p class="image-tool-status" role="status">草稿有新修改，本次结果未套用。</p>
              <textarea aria-label="未套用的反推结果" readonly rows="4" :value="interrogateReview" />
              <StudioCopyButton class="btn btn-ghost btn-sm" label="复制反推结果" :content-key="interrogateReview" :action="() => copyText(interrogateReview)" />
            </div>
            <button class="btn btn-quiet btn-sm" type="button" :disabled="interrogateBusy" :aria-disabled="readiness.checking.value || undefined" :aria-busy="readiness.checking.value" @click="!readiness.checking.value && readiness.refresh()">重新检查</button>
          </div>
        </details>
        <div v-if="drawEngine === 'anima'" :ref="el => { compositionLauncher.host.value = el as HTMLElement | null }" class="deferred-tool-launcher image-tool-entry">
          <component :is="compositionLauncher.panel.value" v-if="compositionLauncher.panel.value" :bindings="composition" :open="compositionLauncher.open.value" @update:open="compositionLauncher.update" />
          <button v-else class="btn btn-quiet image-tool-action" type="button" data-control-motion
            aria-label="构图控制" aria-haspopup="dialog" :aria-expanded="compositionLauncher.requested.value" :aria-busy="compositionLauncher.loading.value" :disabled="generationBusy" @click="compositionLauncher.toggle">
            <span v-if="compositionLauncher.loading.value && compositionLauncher.requested.value" class="tool-launcher-spinner"><StudioOrbitSpinner /></span><ArchiveIcon v-else name="rule3" />
            <span class="studio-control-label">构图控制</span>
            <ArchiveIcon name="chevron-down" class="image-tool-chevron" />
          </button>
          <span v-if="compositionLauncher.loading.value && compositionLauncher.requested.value" class="sr-only" role="status">正在准备构图控制…</span>
        </div>
      </div>
      <p v-if="interrogateError" class="image-tools-error" role="alert">{{ interrogateError }}</p>
    </section>

    <section class="image-tools-section" aria-labelledby="image-edit-heading">
      <h4 id="image-edit-heading">编辑与处理</h4>
      <div class="image-tool-list">
        <StudioTooltip anchor :content="displayResultUrl ? '在独立窗口中按指令编辑当前画布' : '导入图片，在独立窗口中按指令编辑'">
          <button class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy || drawing.importing.value || drawing.openingEditor.value" :aria-busy="drawing.importing.value || drawing.openingEditor.value" @click="drawing.editImage(displayResultUrl)"><ArchiveIcon name="inpaint" /><span>{{ drawing.openingEditor.value ? '打开中…' : drawing.importing.value ? '读取画布中…' : 'Qwen 编辑' }}</span><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        </StudioTooltip>
        <StudioTooltip v-if="drawEngine === 'anima'" anchor :content="generationBusy ? BUSY_HINT : displayResultUrl ? '锁定角色与背景，对当前画布局部换装' : '导入图片，进行智能局部换装'">
          <button class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy" @click="$emit('openInpaint')"><ArchiveIcon name="wardrobe" /><span>局部换装</span><small v-if="!displayResultUrl">导入图片</small><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        </StudioTooltip>
        <StudioTooltip v-if="inpaintOriginalUrl && displayResultUrl" anchor content="左右滑动，对比换装前后的画面">
          <button class="btn btn-quiet image-tool-action" type="button" :aria-pressed="inpaintCompareActive" @click="$emit('update:inpaintCompareActive', !inpaintCompareActive)"><ArchiveIcon name="compare" /><span>换装前后对比</span><small v-if="inpaintCompareActive">对比中</small><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        </StudioTooltip>
        <MangaScreenLauncher class="image-tool-entry" variant="row" :source-url="displayResultUrl" :disabled="generationBusy || drawing.importing.value" />
        <template v-if="resultUpscalers">
          <template v-for="(method, id) in ANIMA_PIXEL_UPSCALERS" :key="id">
            <StudioTooltip v-if="resultUpscalers.includes(id)" anchor
              :content="nativeUltraSharp && id === '4x-UltraSharp' ? '支持 CUDA 加速时默认使用快速版。按住 Shift 点击可用原算法放大这张图。' : null">
              <button class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy"
                @click="$emit('upscale', id, nativeUltraSharp && id === '4x-UltraSharp' && $event.shiftKey)">
                <ArchiveIcon name="spark" /><span>{{ method.label }}</span><small>1.5×</small>
              </button>
            </StudioTooltip>
            <RouterLink v-else class="btn btn-quiet image-tool-action" :to="{ path: '/control', query: { resource: method.resource }, hash: '#control-image-resources' }">
              <ArchiveIcon name="download" /><span>{{ method.label }}</span><small>准备权重</small>
            </RouterLink>
          </template>
        </template>
      </div>
      <p v-if="drawing.error.value" class="image-tools-error" role="alert">{{ drawing.error.value }}</p>
    </section>

    <section v-if="displayResultUrl && supportsContinuation || shotsPending > 0" class="image-tools-section" aria-labelledby="image-continuation-heading">
      <h4 id="image-continuation-heading">延续创作</h4>
      <div class="image-tool-list">
        <button v-if="displayResultUrl && supportsContinuation" class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy || transferBusy" :aria-busy="transferBusy" @click="$emit('goVideo')"><ArchiveIcon name="play" /><span>生成短片</span><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        <button v-if="displayResultUrl && supportsContinuation" class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy || transferBusy" :aria-busy="transferBusy" @click="$emit('addToShots')"><ArchiveIcon name="gallery" /><span>加入分镜</span><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        <button v-if="shotsPending > 0" class="btn btn-quiet image-tool-action" type="button" :disabled="transferBusy" @click="$emit('goShots')"><ArchiveIcon name="play" /><span>查看分镜短片</span><small>{{ shotsPending }} 个分镜</small><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        <button v-if="displayResultUrl && canSetRoomBackground" class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy || transferBusy" @click="$emit('setRoomBackground')"><ArchiveIcon name="image" /><span>设为房间背景</span><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
        <button v-if="displayResultUrl" class="btn btn-quiet image-tool-action" type="button" :disabled="generationBusy || transferBusy" @click="$emit('goChatWithResult')"><ArchiveIcon name="chat" /><span>带图去角色房间</span><ArchiveIcon name="chevron-down" class="image-tool-chevron" /></button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { useInterrogateReadiness } from '@/composables/useInterrogateReadiness'
import { useDrawingNavigation, useDeferredToolLauncher } from '@/composables/prompt/promptPanelBindings'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import { copyText } from '@/utils/clipboard'
import StudioOrbitSpinner from '@/components/ui/StudioOrbitSpinner.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import MangaScreenLauncher from '@/components/manga/MangaScreenLauncher.vue'
import type { AnimaCompositionBindings } from '@/composables/generation/useAnimaComposition'
import { ANIMA_PIXEL_UPSCALERS, type AnimaPixelUpscaler } from '@/config/animaHires'

const props = defineProps<{
  composition: AnimaCompositionBindings
  generationBusy: boolean
  resultUpscalers: readonly string[] | null
  nativeUltraSharp: boolean
  interrogateBusy: boolean
  interrogateMode: 'caption' | 'tag'
  interrogateAssist: boolean
  interrogateError: string | null
  interrogateReview: string
  displayResultUrl: string
  characterId?: string
  drawEngine: string
  inpaintOriginalUrl: string | null
  inpaintCompareActive: boolean
  shotsPending: number
  transferBusy: boolean
}>()
const readiness = useInterrogateReadiness(true)
const drawing = useDrawingNavigation()
const supportsContinuation = computed(() => props.drawEngine === 'anima' || props.drawEngine === 'sd')
const canSetRoomBackground = computed(() => props.characterId === 'nene' || props.characterId === 'natsume')
const loadComposition = () => import('@/components/AnimaCompositionLauncher.vue')
const compositionLauncher = useDeferredToolLauncher(
  loadComposition,
  () => props.generationBusy || props.drawEngine !== 'anima',
  () => props.composition.flash('构图控制暂未加载，请刷新页面后重试。'),
)
watch(() => props.drawEngine, engine => {
  if (engine !== 'anima') compositionLauncher.update(false)
})
function onReferenceToggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) {
    void readiness.refresh()
    if (!props.generationBusy && !props.interrogateBusy) {
      void import('@/api/interrogateImage').then(mod => mod.warmupInterrogate())
    }
  }
}
const BUSY_HINT = '生成中，等这一张出完就能用'
defineEmits<{
  interrogateCurrent: []
  interrogateUpload: []
  interrogateClipboard: []
  interrogatePaste: [event: ClipboardEvent]
  interrogateCancel: []
  'update:interrogateAssist': [value: boolean]
  openInpaint: []
  'update:inpaintCompareActive': [value: boolean]
  upscale: [method: AnimaPixelUpscaler, classic: boolean]
  goVideo: []
  addToShots: []
  goShots: []
  setRoomBackground: []
  goChatWithResult: []
}>()
</script>

<style>
/* Image tools share one row geometry before and after their dialogs load. */
.pb .image-tools { display:grid; align-content:start; gap:var(--s-4); min-width:0; }
.pb .image-tools-section { display:grid; gap:var(--s-1); min-width:0; }
.pb .image-tools-section + .image-tools-section { padding-top:var(--s-3); border-top:1px solid var(--border-soft); }
.pb .image-tools-section > h4 { margin:0; padding-inline:var(--s-1); color:var(--text-secondary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.pb .image-tool-list { display:grid; min-width:0; border:0; border-radius:0; background:transparent; }
.pb .image-tool-list > :not(:first-child) { border-top:1px solid color-mix(in srgb, var(--border-soft) 72%, transparent); }
.pb .image-tool-list > .studio-tooltip-anchor[data-anchor],.pb .image-tools .image-tool-entry { display:grid; width:100%; min-width:0; }
.pb .image-tools .image-tool-action { display:flex; align-items:center; justify-content:flex-start; gap:var(--s-3); width:100%; min-width:0; min-height:48px; margin:0; padding:var(--s-3); border:0; border-radius:var(--r-sm); background:transparent; box-shadow:none; color:var(--text-primary); font:500 var(--fs-label)/var(--lh-label) var(--font-sans); text-align:start; white-space:normal; }
.pb .image-tools .image-tool-action > .archive-icon { width:18px; height:18px; flex:none; color:var(--text-secondary); }
.pb .image-tools .image-tool-action > span { min-width:0; overflow-wrap:anywhere; }
.pb .image-tools .image-tool-action > small { margin-inline-start:auto; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); white-space:nowrap; }
.pb .image-tools .image-tool-action .image-tool-chevron { width:14px; height:14px; margin-inline-start:auto; transform:rotate(-90deg); }
.pb .image-tools .image-tool-action > small + .image-tool-chevron { margin-inline-start:0; }
.pb .image-tools .image-tool-action:disabled { color:var(--text-disabled); }
.pb .image-tools .image-tool-action:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.pb .image-tools .image-tool-action[aria-pressed='true'] { background:var(--bg-elevated); }
.pb .image-tools .reference-interrogate { min-width:0; }
.pb .image-tools .reference-interrogate > summary { cursor:pointer; list-style:none; }
.pb .image-tools .reference-interrogate > summary::-webkit-details-marker { display:none; }
.pb .image-tools .reference-interrogate-body { display:grid; gap:var(--s-3); padding:0 var(--s-3) var(--s-3); }
.pb .image-tool-assist { display:grid; justify-items:start; gap:var(--s-1); min-width:0; }
.pb .image-tool-assist textarea { width:100%; min-width:0; padding:var(--s-2); resize:vertical; }
.pb .image-tool-subactions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:var(--s-2); }
.pb .image-tool-subactions > .studio-tooltip-anchor[data-anchor] { display:flex; min-width:0; }
.pb .image-tool-subactions .btn { width:100%; min-width:0; white-space:normal; }
.pb .reference-interrogate-body > .btn { justify-self:start; }
.pb .image-tool-status,.pb .image-tools-error { margin:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
.pb .image-tools-error { color:var(--danger-text); }
.pb .image-tools .anima-composition-controls { display:grid; width:100%; gap:0; }
.pb .image-tools .anima-composition-controls > .composition-help,.pb .image-tools .manga-launcher-error { margin:0; padding:0 var(--s-3) var(--s-3); }
@media (hover:hover) and (pointer:fine) { .pb .image-tools .image-tool-action:hover:not(:disabled) { background:var(--bg-elevated); } }
@media (forced-colors:active) { .pb .image-tool-list { border-color:ButtonText; }.pb .image-tools .image-tool-action:focus-visible { outline:2px solid Highlight; } }
</style>

<style scoped>
.deferred-tool-launcher { display:inline-flex; align-items:center; min-width:0; }
.tool-launcher-spinner { display:grid; place-items:center; flex:none; width:18px; height:18px; }
.tool-launcher-spinner :deep(.studio-orbit-spinner) { transform:scale(.45); }
</style>
