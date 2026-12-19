<template>
  <StudioDialog
    v-if="phase !== 'unseen'"
    :open="phase === 'open'"
    :title="t('welcome')"
    size="md"
    :close-label="t('closeGuide')"
    :described-by="isLocalHost || phase === 'closed' ? undefined : descriptionId"
    borderless-header
    dialog-class="guest-guide-dialog"
    @update:open="!$event && dismiss()"
    @close="onDialogClose"
  >
    <div v-if="phase !== 'closed'" ref="guideBody" class="guest-guide-body">
      <nav class="guest-guide-destinations" :aria-label="t('start')">
        <CreationDestinations @navigate="dismiss" />
      </nav>
      <UiLanguageSelector show-save-status />
      <p v-if="!isLocalHost" :id="descriptionId" class="guest-guide-note">{{ t('guestExecution') }}</p>
    </div>

    <template v-if="phase !== 'closed'" #footer>
      <div class="guest-guide-actions" @focusin.once="resetDestinations">
        <RouterLink class="btn btn-quiet" to="/guide" @click="dismiss"><span class="studio-control-label">{{ shellText('guide') }}</span></RouterLink>
        <button
          v-if="isLocalHost"
          class="btn btn-primary"
          type="button"
          autofocus
          @click="beginSetup"
        >{{ t('configureDrawing') }}</button>
        <button
          class="btn"
          :class="isLocalHost ? 'btn-ghost' : 'btn-primary'"
          type="button"
          :autofocus="!isLocalHost || undefined"
          @click="dismiss"
        >
          {{ t(isLocalHost ? 'browseFirst' : 'browse') }}
        </button>
      </div>
    </template>
  </StudioDialog>
</template>

<script setup lang="ts">
import { welcomeText as t } from '@/i18n/welcome'
import { shellText } from '@/i18n/shell'
import { defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, useId } from 'vue'
import { appearanceFocusOrigin } from '@/composables/useDesktopInteraction'
import { settingsRepository, GUEST_GUIDE_DISMISSED_SETTING } from '@/storage/settingsRepository.ts'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { useRouter } from 'vue-router'

const isLocalHost = isLocalStudioHost()
const forcedGuest = new URLSearchParams(window.location.search).get('guest') === '1'
const router = useRouter()
const descriptionId = useId()

/**
 * 首次访问一律展示，文案按本机 / 访客分流（2026-08-30 UX 审计 P1）。
 *
 * 原先这里要求 isNonLocal，而本项目是单人本机部署，条件恒为假——主人自己
 * 反而永远看不到引导。`?guest=1` 保留作「强制再看一次」的开关。
 */
const shouldShow = forcedGuest || (isLocalHost && !settingsRepository.get(GUEST_GUIDE_DISMISSED_SETTING))
const StudioDialog = defineAsyncComponent(() => import('@/components/ui/StudioDialog.vue'))
const UiLanguageSelector = defineAsyncComponent(() => import('@/components/UiLanguageSelector.vue'))
const CreationDestinations = defineAsyncComponent(() => import('@/components/home/CreationDestinations.vue'))
// Keep the shell for reversible exits; its destination cards only live for one visit.
const phase = ref<'unseen' | 'open' | 'closing' | 'closed'>('unseen')
const guideBody = ref<HTMLElement>()
let openOrigin: HTMLElement | null = null
let firstPaint = 0

function openGuide() {
  cancelAnimationFrame(firstPaint)
  if (phase.value === 'open') return
  openOrigin = document.activeElement instanceof HTMLElement ? document.activeElement : null
  phase.value = 'open'
}

function resetDestinations() {
  // Native dialogs retain scroll while hidden. Reset only upon initial footer autofocus,
  // when the scroll area is laid out and before the visitor starts tabbing through cards.
  const scroller = guideBody.value?.parentElement
  if (scroller) scroller.scrollTop = 0
}

function beginSetup() {
  dismiss()
  void router.push('/control#control-inference')
}

onMounted(() => {
  if (shouldShow) firstPaint = requestAnimationFrame(() => {
    firstPaint = requestAnimationFrame(openGuide)
  })
  window.addEventListener('atelier:welcome', openGuide)
})

onUnmounted(() => {
  cancelAnimationFrame(firstPaint)
  window.removeEventListener('atelier:welcome', openGuide)
})

function dismiss() {
  if (phase.value !== 'open') return
  phase.value = 'closing'
  // Save once at intent, before a destination can unmount the guide.
  void settingsRepository.set(GUEST_GUIDE_DISMISSED_SETTING, true)
}

async function onDialogClose() {
  if (phase.value !== 'closing') return
  const origin = openOrigin
  openOrigin = null
  // Native close has released focus and captured the inert exit picture.
  phase.value = 'closed'
  await nextTick()
  if (phase.value === 'closed' && document.activeElement === document.body) {
    appearanceFocusOrigin(origin)?.focus({ preventScroll: true })
  }
}
</script>

<style scoped>
.guest-guide-body {
  display: grid;
  gap: var(--s-3);
}

.guest-guide-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
}

.guest-guide-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s-2);
  width: 100%;
}

.guest-guide-actions > a {
  margin-inline-end: auto;
}
</style>
