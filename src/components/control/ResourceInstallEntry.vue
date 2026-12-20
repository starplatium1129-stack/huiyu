<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import { firstRunText } from '@/i18n/firstRun'
import { resourceInstallEntryText as t } from '@/i18n/resourceInstallEntry'
const FirstRunPanel = defineAsyncComponent(() => import('@/components/FirstRunPanel.vue'))
const showFirstRun = ref(false)
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import collectionArt from '@/assets/illustrations/atelier-collection-spot.webp'
import { openResourceAssistant } from '@/platform/desktop/resourceAssistant'
const opening = ref(false), error = ref('')
async function open() {
  if (opening.value) return
  opening.value = true; error.value = ''
  try { await openResourceAssistant() }
  catch { error.value = t('failed') }
  finally { opening.value = false }
}
</script>
<template>
  <button class="btn btn-ghost" type="button" :aria-expanded="showFirstRun" @click="showFirstRun = !showFirstRun">{{ firstRunText('title') }} · {{ firstRunText('optional') }}</button>
  <FirstRunPanel v-if="showFirstRun" />
  <div class="resource-install-entry">
    <div class="resource-install-copy"><span>{{ t('assets') }}</span><h3>{{ t('import') }}</h3><p>{{ t('hint') }}</p><button class="btn btn-primary" type="button" :disabled="opening" @click="open"><ArchiveIcon name="download" />{{ t(opening ? 'opening' : 'assistant') }}</button><p v-if="error" role="alert" class="resource-install-error">{{ error }}</p></div>
    <img :src="collectionArt" alt="" />
  </div>
</template>
<style scoped>
.resource-install-entry { display:flex; align-items:center; gap:var(--s-5); margin-block:var(--s-5); padding:var(--s-5); background:var(--bg-deep); border:1px solid var(--border-soft); border-radius:var(--r-lg); }
.resource-install-copy { flex:1; min-width:0; }
.resource-install-copy > span,.resource-install-copy small { color:var(--text-secondary); font-size:var(--fs-label-xs); }
.resource-install-copy h3 { font-size:20px; margin:var(--s-2) 0; }
.resource-install-copy p { color:var(--text-secondary); font-size:var(--fs-label); line-height:1.8; margin:0 0 var(--s-4); max-width:38em; }
.resource-install-copy small { display:block; margin-top:var(--s-2); }
.resource-install-entry img { width:180px; height:180px; object-fit:contain; }
.resource-install-entry button:disabled { color:var(--text-disabled); opacity:1; }
.resource-install-copy .resource-install-error { margin-top:var(--s-3); color:var(--danger-text); }
@media (max-width:760px) { .resource-install-entry img { width:100px; height:100px; } }
</style>
