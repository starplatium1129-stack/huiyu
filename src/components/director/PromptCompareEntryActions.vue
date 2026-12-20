<template>
  <div :class="dock ? 'pb-compare-dock-actions' : 'pb-compare-actions'" :role="dock ? undefined : 'group'" :aria-label="dock ? undefined : panelText('actions', { label: item.label })">
    <div class="pb-compare-actions-primary">
      <span v-if="item.snap.archived" class="pb-compare-saved-state" role="status">
        <ArchiveIcon name="success" />
        <span>{{ dock ? panelText('added') : panelText('saved') }}</span>
      </span>
      <button
        v-else
        class="btn btn-primary btn-sm pb-compare-save-btn"
        type="button"
        :disabled="isSaving(item.side) || !(item.snap.archive || item.snap.url)"
        :aria-busy="isSaving(item.side)"
        @click="save(item.side)"
      >
        <ArchiveIcon :name="isSaving(item.side) ? 'refresh' : 'gallery'" />
        <span>{{ isSaving(item.side) ? panelText('saving') : panelText('save') }}</span>
      </button>
    </div>

    <div class="pb-compare-actions-secondary">
      <button
        v-if="item.snap.seed !== null"
        class="btn btn-ghost btn-sm pb-compare-util-btn"
        type="button"
        :aria-label="dock ? undefined : panelText('lockNamed', { label: item.label, seed: item.snap.seed })"
        @click="onApplySeed(item.snap.seed, item.side)"
      >
        <ArchiveIcon :name="lockedSeedSide === item.side ? 'success' : 'lock'" />
        <span>{{ lockedSeedSide === item.side ? panelText('locked') : panelText('lock') }}</span>
      </button>
      <button
        class="btn btn-ghost btn-sm pb-compare-util-btn"
        type="button"
        :disabled="downloading[item.side]"
        :aria-label="dock ? undefined : panelText('downloadNamed', { label: item.label })"
        @click="onDownload(item.snap, item.side)"
      >
        <ArchiveIcon :name="downloadedSide === item.side ? 'success' : 'download'" />
        <span>{{ downloadedSide === item.side ? panelText('exported') : panelText('download') }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingComparisonText as panelText } from '@/i18n/drawingComparison'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { CompareEntry } from './promptCompareFacts'
import type { PromptCompareActions } from './usePromptCompareActions'

const props = defineProps<{ item: CompareEntry; actions: PromptCompareActions; dock?: boolean }>()
const { isSaving, save, onApplySeed, onDownload, downloading, lockedSeedSide, downloadedSide } = props.actions
</script>

<style>
.pb-compare-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding-top: 2px;
}

.pb-compare-actions-primary,
.pb-compare-actions-secondary {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.pb-compare-save-btn {
  min-inline-size: 7.4em;
  justify-content: center;
}

.pb-compare-util-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.pb-compare-saved-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: var(--control-height-sm);
  padding: 0 var(--s-3);
  border: 1px solid color-mix(in srgb, var(--success) 46%, var(--border-soft));
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--success) 10%, var(--bg-elevated));
  color: var(--success-text);
  font: 600 var(--fs-label-sm)/1 var(--font-sans);
  white-space: nowrap;
}

.pb-compare-saved-state > .archive-icon {
  width: 14px;
  height: 14px;
  flex: none;
}

.pb-compare-dock-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

/* In the slider dock all three actions wrap together; cards keep two button groups. */
.pb-compare-dock-actions > .pb-compare-actions-primary,
.pb-compare-dock-actions > .pb-compare-actions-secondary { display: contents; }

@media (forced-colors: active) {
  .pb-compare-saved-state {
    background: Canvas;
    color: CanvasText;
    border-color: CanvasText;
  }
}
</style>
