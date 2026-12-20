<template>
<div class="result-frame inspector-delivery">
          <GenerationQueuePanel v-if="sdQueue.total.value > 0"
            :total="sdQueue.total.value"
            :done="sdQueue.done.value"
            :paused="sdQueue.paused.value"
            :active-job="sdQueue.activeJob.value"
            :queue="sdQueue.queue.value"
            :progress="legacyProgress"
            :paused-reason="queuePausedReason"
            @pause="sdQueue.pause"
            @resume="sdQueue.resume"
            @clear="sdQueue.clear"
            @remove="sdQueue.remove"
          />


          <!-- 批量出图入口（多场景 / 多角色） -->
          <div class="batch-entry-row">
            <StudioTooltip anchor :content="generationBusy ? BUSY_HINT : (batchRunning ? panelText('checkBatch') : panelText('batchHint'))">
              <button
                class="btn btn-ghost"
                type="button"
                :disabled="generationBusy"
                @click="openBatch"
              >{{ batchRunning ? panelText('batchProgress') : panelText('batchGenerate') }}</button>
            </StudioTooltip>
          </div>

          <!-- 进度统一由画布舞台的 is-generating 态承担（魔法阵 + 进度环，
               2026-08-28 审计后舞台在生成期间保持可见，不再在此重复进度条） -->

          <!-- 出图自动入册偏好（2026-08-31 用户偏好：默认关；开则直出成片自动进作品册，
               批量/队列不受此开关影响，它们按收集语义始终入册） -->
          <ToggleSwitch v-model="autoSaveToGallery" class="auto-save-gallery-row" :label="panelText('autoSave')">
            <span class="auto-save-gallery-label">{{ panelText('autoSave') }}</span>
          </ToggleSwitch>

          <VoiceStudio
            ref="voiceStudioRef"
            :initial-voice="pb.char || 'nene'"
            :suggested-caption="pb.activeScene?.story || pb.story"
          />

          <DeferredPanel :active="batchOpen">
          <BatchSceneDrawPanel
            :open="batchOpen"
            :scenes="scenes"
            :anima-available="animaOnline"
            :deps="batchPanelDeps"
            @close="batchOpen = false"
            @running-change="batchRunning = $event"
          />
          </DeferredPanel>

          </div>
</template>

<script setup lang="ts">
import { drawingInspectorText as panelText } from '@/i18n/drawingInspector'
import { defineAsyncComponent } from 'vue'
import type { PromptDeliveryBindings } from '@/composables/prompt/promptPanelBindings'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import BatchSceneDrawPanel from '@/components/BatchSceneDrawPanel.vue'
const GenerationQueuePanel = defineAsyncComponent(() => import('@/components/GenerationQueuePanel.vue'))
const VoiceStudio = defineAsyncComponent(() => import('@/components/VoiceStudio.vue'))
import DeferredPanel from '@/components/director/DeferredPanel.vue'

const props = defineProps<{ bindings: PromptDeliveryBindings }>()
const { voiceStudioRef, pb, generationBusy, legacyProgress, animaOnline, sdQueue, BUSY_HINT, autoSaveToGallery, batchRunning, batchOpen, queuePausedReason, scenes, batchPanelDeps } = props.bindings
async function openBatch() {
  try { await batchPanelDeps.pb.loadPopularCatalog(); batchOpen.value = true }
  catch { batchPanelDeps.pb.flash(panelText('characterReadFailed')) }
}
</script>

<style>
@reference "../../assets/css/tailwind.css";
/* 多场景批量出图入口行 */
.pb .batch-entry-row { @apply tw:flex tw:flex-wrap tw:items-center tw:gap-s-3; margin: var(--s-2) 0; }

/* 出图自动入册偏好行（2026-08-31 用户偏好：默认关） —— 轻分割线替代内嵌二层边框壳 */
.pb .auto-save-gallery-row {
  @apply tw:flex tw:items-center tw:gap-s-2 tw:w-full tw:min-h-[40px];
  margin: var(--s-2) 0 0;
  padding: var(--s-3) 0;
  border: 0;
  border-top: 1px solid var(--border-soft);
  border-radius: 0;
  background: transparent;
  @apply tw:text-primary;
}
.pb .auto-save-gallery-label { min-width:0; font:400 var(--fs-label)/var(--lh-label) var(--font-sans); color:var(--text-primary); }
</style>
