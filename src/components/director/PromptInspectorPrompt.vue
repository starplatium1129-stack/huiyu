<template>
  <PromptTagWorkbench :prompt-format="previewContext.format" :model-profile="modelProfileView" />
  <PromptHealthPanel class="advanced-decision basic-visible"
    :prompt="previewPromptView" :context="previewContext" :model-name="modelProfileView?.name"
    :report="reportView" :art-violations="artViolationsView"
    :lora-text="loraText"
    :copy-action="copyPrompt" @save="saveDraft" />
</template>

<script setup lang="ts">
import type { PromptHealthBindings } from '@/composables/prompt/promptPanelBindings'
import PromptTagWorkbench from './PromptTagWorkbench.vue'
import PromptHealthPanel from '@/components/PromptHealthPanel.vue'

const props = defineProps<{ bindings: PromptHealthBindings }>()
const { previewPromptView, previewContext, modelProfileView, reportView, artViolationsView, loraText, copyPrompt, saveDraft } = props.bindings
</script>
