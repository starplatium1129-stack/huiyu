<template>
  <fieldset class="download-source-fieldset" :class="{ 'download-source-fieldset--compact': compact }" :disabled="effectiveDisabled" :aria-busy="effectiveSaving">
    <legend class="download-source-legend">
      <ArchiveIcon name="download" />
      <span>{{ t('title') }}</span>
    </legend>
    <p class="download-source-hint">{{ effectiveSaving ? t('saving') : t('hint') }}</p>
    <div class="download-source-options">
      <label
        v-for="opt in options"
        :key="opt.value"
        class="download-source-option"
        :data-selected="effectiveMode === opt.value ? '1' : '0'"
      >
        <input
          type="radio"
          :name="groupName"
          :value="opt.value"
          :checked="effectiveMode === opt.value"
          :disabled="effectiveDisabled"
          @change="select(opt.value)"
        />
        <span class="download-source-copy">
          <strong>{{ opt.label }}</strong>
          <span v-if="!compact">{{ opt.desc }}</span>
        </span>
      </label>
    </div>
    <p v-if="effectiveIssue" class="download-source-issue" role="alert">{{ effectiveIssue }}</p>
  </fieldset>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, useId } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useToast } from '@/composables/useToast'
import { downloadSourceText as t } from '@/i18n/downloadSource'
import type { DownloadSourceMode } from '@/types/api'

const props = defineProps<{
  compact?: boolean
  mode?: DownloadSourceMode
  saving?: boolean
  disabled?: boolean
  issue?: string
}>()

const emit = defineEmits<{
  select: [mode: DownloadSourceMode]
  changed: [mode: DownloadSourceMode]
}>()

const controlled = computed(() => props.mode !== undefined)
const toast = useToast()
const groupName = useId()

const standaloneMode = ref<DownloadSourceMode>('auto')
const standaloneLoaded = ref(false)
const standaloneSaving = ref(false)
const standaloneIssue = ref('')

onMounted(async () => {
  if (controlled.value) return
  try {
    const { controlApi } = await import('@/api/controlApi')
    const data = await controlApi.getStatus()
    if (data.downloadSourceMode === 'auto' || data.downloadSourceMode === 'china' || data.downloadSourceMode === 'direct') {
      standaloneMode.value = data.downloadSourceMode
    }
  } catch {
    // Keep default 'auto' if status is transiently unavailable.
  } finally {
    standaloneLoaded.value = true
  }
})

const effectiveMode = computed<DownloadSourceMode>(() => controlled.value ? props.mode! : standaloneMode.value)
const effectiveSaving = computed(() => controlled.value ? Boolean(props.saving) : standaloneSaving.value)
const effectiveIssue = computed(() => controlled.value ? (props.issue ?? '') : standaloneIssue.value)
const effectiveDisabled = computed(() => controlled.value ? Boolean(props.disabled) : (!standaloneLoaded.value || standaloneSaving.value))

const options = computed(() => [
  { value: 'auto' as const, label: t('autoLabel'), desc: t('autoDesc') },
  { value: 'china' as const, label: t('chinaLabel'), desc: t('chinaDesc') },
  { value: 'direct' as const, label: t('directLabel'), desc: t('directDesc') },
])

async function select(mode: DownloadSourceMode) {
  if (effectiveDisabled.value || mode === effectiveMode.value) return
  if (controlled.value) {
    emit('select', mode)
    return
  }
  const previous = standaloneMode.value
  standaloneSaving.value = true
  standaloneIssue.value = ''
  standaloneMode.value = mode
  try {
    const { controlApi } = await import('@/api/controlApi')
    const result = await controlApi.saveConfig({ downloadSourceMode: mode })
    const confirmed = result.downloadSourceMode === 'auto' || result.downloadSourceMode === 'china' || result.downloadSourceMode === 'direct'
      ? result.downloadSourceMode
      : mode
    standaloneMode.value = confirmed
    const msgKey = confirmed === 'china' ? 'savedChina' : confirmed === 'direct' ? 'savedDirect' : 'savedAuto'
    toast.info(t(msgKey))
    emit('changed', confirmed)
  } catch (cause) {
    standaloneMode.value = previous
    const err = cause instanceof Error ? cause.message : ''
    const message = t('saveFailed', { error: err })
    standaloneIssue.value = message
    toast.error(message)
  } finally {
    standaloneSaving.value = false
  }
}
</script>

<style scoped>
.download-source-fieldset {
  margin: var(--s-3) 0 0;
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-deep);
  display: grid;
  gap: var(--s-2);
  min-inline-size: 0;
}
.download-source-fieldset--compact {
  margin: 0;
  padding: var(--s-2) var(--s-3);
}
.download-source-legend {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  padding: 0 var(--s-1);
  font-size: var(--fs-label);
  font-weight: 600;
  color: var(--text-primary);
}
.download-source-legend .archive-icon {
  width: 1rem;
  height: 1rem;
  color: var(--accent);
}
.download-source-hint {
  margin: 0;
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
  line-height: 1.5;
}
.download-source-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: var(--s-2);
}
.download-source-fieldset--compact .download-source-options {
  grid-template-columns: repeat(auto-fit, minmax(136px, 1fr));
}
.download-source-option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.download-source-option[data-selected="1"] {
  border-color: var(--accent);
  background: var(--accent-soft, var(--bg-surface));
}
.download-source-option:has(input:disabled) {
  color: var(--text-disabled);
  opacity: 1;
  cursor: not-allowed;
}
.download-source-option:has(input:disabled) .download-source-copy strong,
.download-source-option:has(input:disabled) .download-source-copy span {
  color: var(--text-disabled);
}
.download-source-option input[type="radio"] {
  margin-top: 3px;
  flex-shrink: 0;
  accent-color: var(--accent);
}
.download-source-option input[type="radio"]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.download-source-copy {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
}
.download-source-copy strong {
  font-size: var(--fs-label-sm);
  color: var(--text-primary);
  font-weight: 600;
}
.download-source-copy span {
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
  line-height: 1.45;
}
.download-source-issue {
  margin: 0;
  font-size: var(--fs-label-xs);
  color: var(--danger-text);
}

@supports not (accent-color: var(--accent)) {
  .download-source-option input[type="radio"] {
    position: absolute;
    clip-path: inset(50%);
    overflow: hidden;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    border: 0;
    white-space: nowrap;
  }
  .download-source-option {
    padding-left: calc(var(--s-3) + 1.4rem);
  }
  .download-source-copy::before {
    content: "";
    position: absolute;
    left: var(--s-3);
    top: calc(var(--s-2) + 2px);
    width: 1rem;
    height: 1rem;
    border-radius: 999px;
    border: 2px solid var(--border-strong);
    background: var(--bg-surface);
    box-sizing: border-box;
  }
  .download-source-option input[type="radio"]:checked + .download-source-copy::before {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 3px var(--bg-surface);
    background: var(--accent);
  }
  .download-source-option input[type="radio"]:focus-visible + .download-source-copy::before {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}
</style>
