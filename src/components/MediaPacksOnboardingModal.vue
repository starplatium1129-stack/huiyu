<script setup lang="ts">
import FirstRunPanel from './FirstRunPanel.vue'
import { firstRunText } from '@/i18n/firstRun'
import { onboardingText as t } from '@/i18n/onboarding'
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'
import MediaPacksOnboardingProgress from '@/components/MediaPacksOnboardingProgress.vue'
import SystemDriveDownloadModal from '@/components/control/SystemDriveDownloadModal.vue'
import UiLanguageSelector from './UiLanguageSelector.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useSystemDriveGuard } from '@/composables/control/useSystemDriveGuard'
import { useFluidDialog, isBackdropClick } from '@/composables/useFluidDialog'
import { formatPackBytes, useMediaPacks } from '@/composables/useMediaPacks'
import { hasResourceAssistant, openResourceAssistant } from '@/platform/desktop/resourceAssistant'

const systemDrive = useSystemDriveGuard()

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

async function runSelectedInstall() {
  const previous = task.value?.id
  await installPreset(selectedMode.value)
  // A lost POST receipt can be recovered directly as a completed download.
  if (onboardingVisible.value && completedDownload.value && task.value?.id !== previous) closeOnboarding()
}

async function beginSelected() {
  if (!selectedPlan.value) return refresh()
  await systemDrive.guard(runSelectedInstall, { needsDownload: selectedPlan.value.length > 0 })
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
    <header class="media-onboarding-head">
      <div class="media-onboarding-heading">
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

    <div class="media-onboarding-body">
      <ol v-if="desktopAssistant" class="media-onboarding-steps" aria-label="Setup steps">
        <li><span>1</span><strong>{{ t('stepDrive') }}</strong></li>
        <li><span>2</span><strong>{{ t('stepPrepare') }}</strong></li>
        <li><span>3</span><strong>{{ t('stepDraw') }}</strong></li>
      </ol>

      <UiLanguageSelector show-save-status compact />

      <p v-if="error || task?.error" class="media-onboarding-error" role="alert">
        <ArchiveIcon name="warning" />
        <span lang="zh-CN">{{ error || task?.error }}</span>
      </p>

      <FirstRunPanel v-if="desktopAssistant && onboardingVisible" class="media-onboarding-first-run" @leave="dismissOnboarding" />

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

      <fieldset v-else-if="showLegacy" class="media-preset-grid">
        <legend class="media-visually-hidden">{{ t('preset') }}</legend>
        <label class="media-preset-card" :class="{ selected: selectedMode === 'full' }" :for="`${titleId}-full`">
          <input :id="`${titleId}-full`" v-model="selectedMode" class="media-visually-hidden" :name="titleId" type="radio" value="full" :aria-labelledby="`${titleId}-full-label`">
          <span class="media-preset-top">
            <strong :id="`${titleId}-full-label`">{{ t('full') }}</strong>
            <span class="media-preset-badges">
              <span class="media-preset-badge">{{ t('recommended') }}</span>
              <ArchiveIcon v-if="selectedMode === 'full'" name="success" class="media-preset-check" />
            </span>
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
            <span class="media-preset-badges">
              <span class="media-preset-badge subtle">{{ t('savesSpace') }}</span>
              <ArchiveIcon v-if="selectedMode === 'lite'" name="success" class="media-preset-check" />
            </span>
          </span>
          <span class="media-preset-description">{{ t('liteDesc') }}</span>
          <span class="media-preset-meta">
            <span>{{ downloadSize(litePlan) }}</span>
            <span>{{ planDetails(litePlan) }}</span>
          </span>
        </label>
      </fieldset>

      <p v-if="status?.remoteError && !isRunning" class="media-onboarding-hint">
        {{ t('mirrors') }}
      </p>
    </div>

    <footer v-if="!isRunning" class="media-onboarding-foot">
      <div class="media-onboarding-secondary">
        <button
          v-if="desktopAssistant"
          class="btn btn-ghost btn-sm media-onboarding-toggle"
          type="button"
          :aria-expanded="showLegacy"
          @click="showLegacy = !showLegacy"
        >
          <span>{{ firstRunText('library') }}</span>
          <ArchiveIcon name="chevron-down" class="media-onboarding-chevron" :class="{ open: showLegacy }" />
        </button>
        <button v-if="desktopAssistant && showLegacy" class="btn btn-ghost btn-sm" type="button" @click="openOfflineAssistant">
          <ArchiveIcon name="folder" />{{ t('offlineImport') }}
        </button>
        <button v-if="!desktopAssistant" class="btn btn-ghost" type="button" @click="dismissOnboarding">{{ t('later') }}</button>
      </div>
      <div class="media-onboarding-primary">
        <button v-if="desktopAssistant" class="btn btn-ghost" type="button" @click="dismissOnboarding">{{ t('later') }}</button>
        <button
          v-if="showLegacy"
          class="btn btn-primary"
          type="button"
          autofocus
          :disabled="busy || loading || selectedPlan?.length === 0"
          @click="beginSelected"
        >
          <ArchiveIcon name="download" />
          {{ actionLabel }}
        </button>
      </div>
    </footer>
  </dialog>
  <SystemDriveDownloadModal
    v-model:open="systemDrive.open.value"
    :workspace-path="systemDrive.workspacePath.value"
    @switch-workspace="systemDrive.onSwitchWorkspace"
    @continue="systemDrive.onContinueOnSystemDrive"
  />
</template>

<style scoped>
.media-onboarding-dialog {
  position: fixed;
  inset: var(--desktop-chrome-height, 0px) 0 0;
  box-sizing: border-box;
  inline-size: min(700px, calc(100vw - 2 * var(--s-4)));
  max-inline-size: calc(100vw - 2 * var(--s-4));
  max-block-size: calc(100dvh - var(--desktop-chrome-height, 0px) - 2 * var(--s-4));
  margin: auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border-media-dialog, var(--border-strong));
  border-radius: var(--r-xl);
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: var(--elevation-media-dialog, var(--shadow-lg));
}
.media-onboarding-dialog[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
}
.media-onboarding-dialog::before {
  content: '';
  position: absolute;
  inset: 0 0 auto;
  block-size: 2px;
  z-index: var(--z-raised);
  pointer-events: none;
  background: linear-gradient(
    90deg,
    transparent 0%,
    color-mix(in srgb, var(--accent) 72%, transparent) 16%,
    var(--accent) 50%,
    color-mix(in srgb, var(--accent) 72%, transparent) 84%,
    transparent 100%
  );
}
.media-onboarding-dialog:modal {
  overscroll-behavior: contain;
}
.media-onboarding-dialog::backdrop {
  background: var(--art-backdrop);
  -webkit-backdrop-filter: var(--glass-filter-scrim);
  backdrop-filter: var(--glass-filter-scrim);
  overflow: hidden;
  overscroll-behavior: contain;
}
.media-onboarding-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-4);
  padding: var(--s-5) var(--s-6) var(--s-4);
  border-bottom: 1px solid var(--border-soft);
}
.media-onboarding-heading {
  min-inline-size: 0;
  flex: 1;
}
.media-onboarding-kicker {
  display: inline-flex;
  align-items: center;
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  letter-spacing: 0.02em;
}
.media-onboarding-head h1 {
  margin: var(--s-2) 0 var(--s-2);
  font-family: var(--font-serif);
  font-size: var(--fs-title);
  font-weight: 600;
  line-height: var(--lh-tight);
  text-wrap: balance;
}
.media-onboarding-sub {
  margin: 0;
  max-inline-size: 56ch;
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
}
.media-onboarding-body {
  display: grid;
  align-content: start;
  gap: var(--s-4);
  min-block-size: 0;
  padding: var(--s-4) var(--s-6) var(--s-5);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  scroll-padding-block: var(--s-3);
}
.media-onboarding-first-run {
  margin-block: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.media-onboarding-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--s-2);
  list-style: none;
  margin: 0;
  padding: 0 0 var(--s-3);
  border-bottom: 1px solid var(--border-soft);
}
.media-onboarding-steps li {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  padding: var(--s-1) var(--s-2);
  border-radius: var(--r-md);
  background: transparent;
  font-size: var(--fs-label-xs);
  min-inline-size: 0;
}
.media-onboarding-steps span {
  display: inline-grid;
  place-items: center;
  flex: none;
  inline-size: 22px;
  block-size: 22px;
  border-radius: var(--r-pill);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.media-onboarding-steps strong {
  color: var(--text-primary);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.media-onboarding-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 36px;
  block-size: 36px;
  margin: calc(-1 * var(--s-1)) calc(-1 * var(--s-1)) 0 0;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.media-onboarding-close:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
  background: var(--bg-elevated);
}
.media-onboarding-close:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}
.media-preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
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
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  text-align: left;
  padding: var(--s-4);
  border: 1.5px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-base);
  color: var(--text-primary);
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), transform var(--motion-hover) var(--ease-out);
}
.media-preset-card:hover {
  border-color: var(--border-strong);
}
.media-preset-card.selected {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 7%, var(--bg-elevated));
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
.media-preset-badges {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
}
.media-preset-check {
  color: var(--accent);
}
.media-preset-badge {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  color: var(--accent);
  background: var(--accent-soft);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
}
.media-preset-badge.subtle {
  color: var(--text-secondary);
  background: transparent;
  border-color: var(--border-strong);
}
.media-preset-description {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-body);
}
.media-preset-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--s-2);
  margin-block-start: auto;
  padding-top: var(--s-2);
  border-top: 1px solid var(--border-soft);
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.media-onboarding-error {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  margin: 0;
  padding: var(--s-3);
  border: 1px solid color-mix(in srgb, var(--danger) 50%, var(--border-soft));
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--danger) 8%, var(--bg-base));
  color: var(--danger-text);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-body);
}
.media-onboarding-error .archive-icon {
  margin-block-start: 2px;
}
.media-onboarding-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-6);
  border-top: 1px solid var(--border-soft);
  background: var(--bg-base);
}
.media-onboarding-secondary,
.media-onboarding-primary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.media-onboarding-primary {
  margin-inline-start: auto;
}
.media-onboarding-chevron {
  transition: transform var(--motion-hover) var(--ease-out);
}
.media-onboarding-chevron.open {
  transform: rotate(180deg);
}
.media-onboarding-foot button:disabled {
  color: var(--text-disabled);
  opacity: 1;
}
.media-onboarding-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-body);
}
@media (pointer: coarse) {
  .media-onboarding-close {
    min-inline-size: 44px;
    min-block-size: 44px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .media-preset-card,
  .media-onboarding-close,
  .media-onboarding-chevron {
    transition: none;
  }
}
@media (forced-colors: active) {
  .media-onboarding-dialog {
    background: Canvas;
    color: CanvasText;
    border: 1px solid CanvasText;
    box-shadow: none;
  }
  .media-onboarding-dialog::before {
    display: none;
  }
  .media-onboarding-dialog::backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}
@media (max-width: 600px) {
  .media-onboarding-head {
    padding: var(--s-4) var(--s-4) var(--s-3);
  }
  .media-onboarding-body {
    padding: var(--s-3) var(--s-4) var(--s-4);
  }
  .media-onboarding-foot {
    padding: var(--s-3) var(--s-4);
  }
  .media-onboarding-steps,
  .media-preset-grid {
    grid-template-columns: 1fr;
  }
  .media-onboarding-secondary,
  .media-onboarding-primary {
    inline-size: 100%;
    justify-content: flex-end;
  }
  .media-onboarding-foot button {
    white-space: normal;
  }
}
</style>
