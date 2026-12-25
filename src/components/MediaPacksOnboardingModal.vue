<script setup lang="ts">
import FirstRunPanel from './FirstRunPanel.vue'
import { firstRunText } from '@/i18n/firstRun'
import { onboardingText as t } from '@/i18n/onboarding'
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import MediaPacksOnboardingProgress from '@/components/MediaPacksOnboardingProgress.vue'
import UiLanguageSelector from './UiLanguageSelector.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useFluidDialog, isBackdropClick } from '@/composables/useFluidDialog'
import { formatPackBytes, useMediaPacks } from '@/composables/useMediaPacks'
import { hasResourceAssistant, openResourceAssistant } from '@/platform/desktop/resourceAssistant'

const titleId = useId()
const progressId = useId()
const dialogRef = ref<HTMLDialogElement | null>(null)
const progressPanel = ref<InstanceType<typeof MediaPacksOnboardingProgress> | null>(null)
const fluid = useFluidDialog(dialogRef)
const desktopAssistant = hasResourceAssistant()
const showLegacy = ref(!desktopAssistant)
const selectedMode = ref<'full' | 'lite'>('full')

const {
  status,
  busy,
  task,
  completedDownload,
  error,
  loading,
  refresh,
  presetPlan,
  onboardingVisible,
  retain,
  release,
  installPreset,
  pauseAction,
  cancel,
  dismissOnboarding,
  closeOnboarding,
} = useMediaPacks()

const fullPlan = computed(() => presetPlan('full'))
const litePlan = computed(() => presetPlan('lite'))
const selectedPlan = computed(() => selectedMode.value === 'full' ? fullPlan.value : litePlan.value)
const actionLabel = computed(() => {
  const plan = selectedPlan.value
  if (loading.value) return t('checking')
  if (!plan) return t('checkAgain')
  if (!plan.length) return t('ready')
  if (plan.every(pack => pack.installed)) return t('update')
  return plan.some(pack => pack.installed) ? t('installAndUpdate') : t('install')
})

function downloadSize(plan: ReturnType<typeof presetPlan>) {
  if (!plan) return t('unknownStatus')
  if (!plan.length) return t('noDownload')
  let total = 0
  for (const pack of plan) {
    const size = pack.remote.downloadBytes || pack.remote.bytes
    if (!Number.isFinite(size) || size <= 0) return t('unknownSize')
    total += size
  }
  return t('estimatedSize', { size: formatPackBytes(total) })
}

function planDetails(plan: ReturnType<typeof presetPlan>) {
  return plan?.map(pack => t(pack.id === 'portraits'
    ? pack.installed ? 'updatePortrait' : 'downloadPortrait'
    : pack.installed ? 'updateSamples' : 'downloadSamples')).join(' + ')
}

const progressValue = computed<number | undefined>(() => {
  const current = task.value
  if (!current) return undefined
  if (current.phase === 'extracting' && current.filesTotal > 0) {
    return Math.min(100, Math.round((current.filesDone / current.filesTotal) * 100))
  }
  if (current.phase === 'downloading' && current.total > 0) {
    return Math.min(100, Math.round((current.bytes / current.total) * 100))
  }
  return undefined
})

const activePackLabel = computed(() => {
  if (task.value?.packId === 'portraits') return t('portraitPack')
  if (task.value?.packId === 'showcase') return t('samplePack')
  return t('pack')
})

const isRunning = computed(() => task.value?.state === 'running' || task.value?.state === 'cancelling')

function syncDialog(visible: boolean) {
  const el = dialogRef.value
  if (!el) return
  if (visible) {
    if (!el.open) fluid.open()
  } else if (el.open) {
    fluid.close()
  }
}

watch(onboardingVisible, visible => syncDialog(visible))
watch(task, (current, previous) => {
  // A completed history entry may arrive while the user is still choosing.
  if (onboardingVisible.value && completedDownload.value && previous?.id === current?.id
    && (previous?.state === 'running' || previous?.state === 'cancelling')) closeOnboarding()
})
watch(isRunning, async running => {
  if (!running || !dialogRef.value?.contains(document.activeElement)) return
  await nextTick()
  if (dialogRef.value?.open && document.activeElement === document.body) {
    progressPanel.value?.focusBackgroundButton()
  }
})

function dismissOrBackground() {
  if (isRunning.value) closeOnboarding()
  else void dismissOnboarding()
}

function onDialogClose() {
  if (dialogRef.value) dialogRef.value.returnValue = ''
  if (onboardingVisible.value) closeOnboarding()
}

function onDialogClick(event: MouseEvent) {
  if (isBackdropClick(event, dialogRef.value)) {
    dismissOrBackground()
  }
}

async function beginSelected() {
  if (!selectedPlan.value) return refresh()
  const previous = task.value?.id
  await installPreset(selectedMode.value)
  // A lost POST receipt can be recovered directly as a completed download.
  if (onboardingVisible.value && completedDownload.value && task.value?.id !== previous) closeOnboarding()
}

async function openOfflineAssistant() {
  closeOnboarding()
  try { await openResourceAssistant() } catch { /* handled in panel */ }
}

onMounted(() => {
  retain({ onboarding: true })
  if (onboardingVisible.value) syncDialog(true)
})
onUnmounted(() => release())
</script>

<template>
  <dialog
    ref="dialogRef"
    class="media-onboarding-dialog"
    :aria-labelledby="titleId"
    @cancel.prevent="dismissOrBackground"
    @close="onDialogClose"
    @click="onDialogClick"
  >
    <div class="media-onboarding-shell">
      <header class="media-onboarding-head">
        <div>
          <span class="media-onboarding-kicker">{{ desktopAssistant ? t('desktopFirstSetup') : t('firstSetup') }}</span>
          <h1 :id="titleId">{{ desktopAssistant ? t('desktopHeading') : t('heading') }}</h1>
          <p class="media-onboarding-sub">
            {{ desktopAssistant ? t('desktopDescription') : t('description') }}
          </p>
        </div>
        <button
          class="media-onboarding-close"
          type="button"
          :aria-label="t('closeWindow')"
          @click="dismissOrBackground"
        >
          <ArchiveIcon name="close" />
        </button>
      </header>

      <ol v-if="desktopAssistant" class="media-onboarding-steps" aria-label="Setup steps">
        <li><span>1</span><strong>{{ t('stepDrive') }}</strong></li>
        <li><span>2</span><strong>{{ t('stepPrepare') }}</strong></li>
        <li><span>3</span><strong>{{ t('stepDraw') }}</strong></li>
      </ol>

      <UiLanguageSelector show-save-status />

      <p v-if="error || task?.error" class="media-onboarding-error" role="alert">
        <ArchiveIcon name="warning" />
        <span lang="zh-CN">{{ error || task?.error }}</span>
      </p>

      <FirstRunPanel v-if="desktopAssistant && onboardingVisible" @leave="dismissOnboarding" />
      <div v-if="desktopAssistant && !isRunning" class="media-onboarding-secondary">
        <button class="btn btn-ghost" type="button" :aria-expanded="showLegacy" @click="showLegacy = !showLegacy">{{ firstRunText('library') }}</button>
        <button v-if="!showLegacy" class="btn btn-ghost" type="button" @click="dismissOnboarding">{{ t('later') }}</button>
      </div>
      <MediaPacksOnboardingProgress
        v-if="isRunning"
        ref="progressPanel"
        :task="task"
        :pause-action="pauseAction"
        :active-pack-label="activePackLabel"
        :progress-value="progressValue"
        :progress-id="progressId"
        @background="closeOnboarding"
        @cancel="cancel"
      />

      <template v-else-if="showLegacy">
        <fieldset class="media-preset-grid">
          <legend class="media-visually-hidden">{{ t('preset') }}</legend>
          <label class="media-preset-card" :class="{ selected: selectedMode === 'full' }" :for="`${titleId}-full`">
            <input :id="`${titleId}-full`" v-model="selectedMode" class="media-visually-hidden" :name="titleId" type="radio" value="full" :aria-labelledby="`${titleId}-full-label`">
            <span class="media-preset-top">
              <strong :id="`${titleId}-full-label`">{{ t('full') }}</strong>
              <span class="media-preset-badge">{{ t('recommended') }}</span>
            </span>
            <span class="media-preset-description">{{ t('fullDesc') }}</span>
            <span class="media-preset-meta">
              <span>{{ downloadSize(fullPlan) }}</span>
              <span>{{ planDetails(fullPlan) }}</span>
            </span>
          </label>

          <label class="media-preset-card" :class="{ selected: selectedMode === 'lite' }" :for="`${titleId}-lite`">
            <input :id="`${titleId}-lite`" v-model="selectedMode" class="media-visually-hidden" :name="titleId" type="radio" value="lite" :aria-labelledby="`${titleId}-lite-label`">
            <span class="media-preset-top">
              <strong :id="`${titleId}-lite-label`">{{ t('lite') }}</strong>
              <span class="media-preset-badge subtle">{{ t('savesSpace') }}</span>
            </span>
            <span class="media-preset-description">{{ t('liteDesc') }}</span>
            <span class="media-preset-meta">
              <span>{{ downloadSize(litePlan) }}</span>
              <span>{{ planDetails(litePlan) }}</span>
            </span>
          </label>
        </fieldset>

        <footer class="media-onboarding-foot">
          <div class="media-onboarding-secondary">
            <button class="btn btn-ghost" type="button" @click="dismissOnboarding">{{ t('later') }}</button>
            <button v-if="desktopAssistant" class="btn btn-ghost" type="button" @click="openOfflineAssistant">
              <ArchiveIcon name="folder" />{{ t('offlineImport') }}
            </button>
          </div>
          <button class="btn btn-primary" type="button" autofocus :disabled="busy || loading || selectedPlan?.length === 0" @click="beginSelected">
            <ArchiveIcon name="download" />
            {{ actionLabel }}
          </button>
        </footer>
      </template>

      <p v-if="status?.remoteError && !isRunning" class="media-onboarding-hint">
        {{ t('mirrors') }}
      </p>
    </div>
  </dialog>
</template>

<style scoped>
.media-onboarding-dialog {
  padding: 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-xl);
  background: var(--bg-surface);
  color: var(--text-primary);
  max-inline-size: min(680px, calc(100vw - 32px));
  inline-size: 100%;
  box-shadow: var(--shadow-lg);
}
.media-onboarding-dialog[open] {
  display: block;
}
.media-onboarding-dialog:modal {
  overscroll-behavior: contain;
}
.media-onboarding-dialog::backdrop {
  background: var(--bg-scrim, color-mix(in srgb, var(--bg-base) 72%, transparent));
  overflow: hidden;
  overscroll-behavior: contain;
}
.media-onboarding-shell {
  display: grid;
  gap: var(--s-5);
  padding: var(--s-6);
}
.media-onboarding-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-4);
}
.media-onboarding-kicker {
  display: inline-block;
  font-size: var(--fs-label-xs);
  color: var(--accent);
  letter-spacing: 0.02em;
}
.media-onboarding-head h1 {
  margin: var(--s-1) 0 var(--s-2);
  font-size: var(--fs-title);
  line-height: 1.3;
  text-wrap: balance;
}
.media-onboarding-sub {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: 1.7;
}
.media-onboarding-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--s-2);
  list-style: none;
  margin: 0;
  padding: 0;
}
.media-onboarding-steps li {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-deep);
  font-size: var(--fs-label-xs);
}
.media-onboarding-steps span {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--accent-soft, var(--bg-surface));
  color: var(--accent);
  font-weight: 700;
}
.media-onboarding-steps strong {
  color: var(--text-primary);
  font-weight: 600;
}
.media-onboarding-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 36px;
  block-size: 36px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.media-onboarding-close:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}
.media-onboarding-close:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.media-preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-4);
  border: 0;
  padding: 0;
  margin: 0;
  min-inline-size: 0;
}
.media-visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.media-preset-card {
  position: relative;
  display: grid;
  gap: var(--s-3);
  align-content: start;
  text-align: left;
  padding: var(--s-4);
  border: 1.5px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-deep);
  color: var(--text-primary);
  cursor: pointer;
  transition: border-color 160ms ease, transform 160ms ease;
}
.media-preset-card:hover {
  border-color: var(--border-strong);
}
.media-preset-card.selected {
  border-color: var(--accent);
  background: var(--bg-elevated, var(--bg-deep));
}
.media-preset-card:has(input:focus-visible) {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.media-preset-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.media-preset-top strong {
  font-size: var(--fs-body-lg);
}
.media-preset-badge {
  padding: 2px 8px;
  border-radius: var(--r-pill);
  font-size: var(--fs-label-xs);
  color: var(--accent);
  border: 1px solid var(--accent);
}
.media-preset-badge.subtle {
  color: var(--text-secondary);
  border-color: var(--border-strong);
}
.media-preset-description {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: 1.65;
}
.media-preset-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--s-2);
  padding-top: var(--s-2);
  border-top: 1px solid var(--border-soft);
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion: reduce) {
  .media-preset-card { transition: none; }
}
.media-onboarding-error {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  margin: 0;
  padding: var(--s-3);
  border: 1px solid var(--danger-text);
  border-radius: var(--r-md);
  color: var(--danger-text);
  font-size: var(--fs-label-sm);
  line-height: 1.6;
}
.media-onboarding-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}
.media-onboarding-secondary {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.media-onboarding-foot button:disabled {
  color: var(--text-disabled);
  opacity: 1;
}
.media-onboarding-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: 1.6;
}
@media (max-width: 640px) {
  .media-preset-grid { grid-template-columns: 1fr; }
  .media-onboarding-secondary, .media-onboarding-foot > button { max-inline-size:100%; }
  .media-onboarding-foot button { white-space:normal; }
  .media-onboarding-shell { padding: var(--s-4); }
}
</style>
