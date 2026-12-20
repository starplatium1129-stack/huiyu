<template>
  <FluidTransition panel=".companion-clipboard-card">
    <div v-if="card" class="companion-clipboard-card" role="status" aria-live="polite">
      <img v-if="card.kind === 'image'" :src="card.previewUrl" :alt="companionImportsText('clipboardPreview')" />
      <div>
        <strong>{{ card.kind === 'image' ? companionImportsText('copiedImage') : companionImportsText('copiedText') }}</strong>
        <p v-if="card.kind === 'text'" class="companion-clipboard-preview">{{ card.text }}</p>
        <p v-if="card.error" class="tw:m-0 tw:text-warning-text tw:text-label tw:leading-body" role="alert">{{ card.error }}</p>
      </div>
      <div class="companion-clipboard-actions">
        <button v-if="card.kind === 'image'" type="button" class="btn btn-secondary btn-sm" :disabled="card.saving" @click="emit('inspect')">{{ companionImportsText('inspectClipboard', { characterName }) }}</button>
        <button type="button" class="btn btn-primary btn-sm" :disabled="card.saving" :aria-busy="card.saving || false" @click="emit('accept')">{{ card.saving ? companionImportsText('processing') : card.kind === 'image' ? companionImportsText('saveToAlbum') : companionImportsText('fillComposer') }}</button>
        <button type="button" class="btn btn-ghost btn-sm" @click="emit('dismiss')">{{ companionImportsText('ignore') }}</button>
      </div>
    </div>
  </FluidTransition>
</template>
<script setup lang="ts">
import { companionImportsText } from '@/i18n/companionImports'
import FluidTransition from '@/components/visual/FluidTransition.vue'
defineProps<{ card: { kind: 'image' | 'text'; previewUrl?: string; text?: string; saving?: boolean; error?: string } | null; characterName: string }>()
const emit = defineEmits<{ inspect: []; accept: []; dismiss: [] }>()
</script>

<style scoped>
.companion-clipboard-card { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-3); margin:var(--s-3) var(--s-4) 0; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); }
.companion-clipboard-card img { width:64px; height:64px; flex-shrink:0; object-fit:contain; border-radius:var(--r-sm); background:var(--bg-elevated); }
.companion-clipboard-card > div:not(.companion-clipboard-actions) { flex:1; min-width:0; }
.companion-clipboard-card strong { font-size:var(--fs-label); }
.companion-clipboard-preview { max-height:6em; overflow:auto; margin:var(--s-2) 0 0; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--text-secondary); font-size:var(--fs-body-sm); line-height:var(--lh-body); }
.companion-clipboard-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); width:100%; }
.companion-clipboard-actions button:disabled { opacity:1; color:var(--text-disabled); }
</style>
