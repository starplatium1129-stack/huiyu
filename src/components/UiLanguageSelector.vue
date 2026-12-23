<script setup lang="ts">
import { nextTick, onMounted, ref, useId } from 'vue'
import { RadioGroupItem, RadioGroupRoot } from 'reka-ui'
import { appearanceWriter, setUiLocale } from '@/composables/useDesktopInteraction'
import { appearanceText as t } from '@/i18n/appearance'
import { UI_LOCALES } from '@/i18n/locales'
import { uiLocale } from '@/i18n/runtime'
import ArchiveIcon from './visual/ArchiveIcon.vue'

defineProps<{ showSaveStatus?: boolean }>()
const id = useId()
const choices = ref<InstanceType<typeof RadioGroupRoot> | null>(null)
const saveState = appearanceWriter.state
onMounted(() => {
  void import('./LocaleTravelOverlay.vue')
  void import('@/assets/css/locale-travel.css')
})
async function resolveSave(action: 'retry' | 'discard') {
  appearanceWriter[action]()
  await nextTick()
  if (document.activeElement === document.body && choices.value?.$el instanceof HTMLElement) {
    choices.value.$el.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
  }
}
</script>

<template>
  <fieldset class="ui-language">
    <legend :id="`${id}-label`">{{ t('language') }}</legend>
    <RadioGroupRoot ref="choices" class="ui-language-options" :model-value="uiLocale"
      :aria-labelledby="`${id}-label`" :aria-describedby="`${id}-hint`" @update:model-value="setUiLocale">
      <RadioGroupItem v-for="locale in UI_LOCALES" :key="locale.id" class="ui-language-option"
        :value="locale.id" :lang="locale.id">
        <span>{{ locale.name }}</span>
        <ArchiveIcon v-if="uiLocale === locale.id" name="success" />
      </RadioGroupItem>
    </RadioGroupRoot>
    <p :id="`${id}-hint`" class="ui-language-note">{{ t('languageHint') }}</p>
    <template v-if="showSaveStatus && (saveState === 'failed' || saveState === 'unconfirmed')">
      <p class="ui-language-note" role="status">{{ t(saveState === 'failed' ? 'saveFailed' : 'saveUnconfirmed') }}</p>
      <div class="ui-language-options">
        <button type="button" class="btn btn-ghost btn-sm" @click="resolveSave('retry')">{{ t('retrySave') }}</button>
        <button v-if="saveState === 'failed'" type="button" class="btn btn-ghost btn-sm" @click="resolveSave('discard')">{{ t('discard') }}</button>
      </div>
    </template>
  </fieldset>
</template>

<style scoped>
.ui-language { display:grid; gap:var(--s-2); padding:0; margin:0; border:0; min-inline-size:0; }
.ui-language legend { margin-block-end:var(--s-2); color:var(--text-secondary); font-size:var(--fs-body); }
.ui-language-options { display:flex; flex-wrap:wrap; gap:var(--s-2); min-inline-size:0; }
.ui-language-option {
  display:inline-flex; align-items:center; justify-content:center; gap:var(--s-2);
  min-block-size:var(--control-height); min-inline-size:5.5em; max-inline-size:100%;
  padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md);
  background:var(--bg-surface); color:var(--text-secondary); font:inherit; cursor:pointer;
}
.ui-language-option[aria-checked="true"] { color:var(--text-primary); background:var(--bg-elevated); border-color:var(--border-strong); }
.ui-language-option .archive-icon { flex:none; inline-size:1em; block-size:1em; }
.ui-language-option:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.ui-language-note { margin:0; color:var(--text-muted); font-size:var(--fs-label); overflow-wrap:anywhere; }
@media (forced-colors:active) {
  .ui-language-option[aria-checked="true"] { border-color:Highlight; }
  .ui-language-option:focus-visible { outline:2px solid Highlight; outline-offset:2px; }
}
</style>
