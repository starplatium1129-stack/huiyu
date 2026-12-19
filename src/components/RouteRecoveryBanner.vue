<template>
  <section v-if="routeRecovery" class="route-recovery tw:sticky tw:top-0 tw:flex tw:gap-s-3 tw:m-s-4 tw:p-s-4 tw:rounded-lg tw:text-primary" role="alert" :aria-label="t(panelFailure ? 'panelRecovery' : 'pageRecovery')">
    <ArchiveIcon name="warning" />
    <div><h2>{{ panelFailure ? t('panelsUnavailable') : t('cantOpen', { page: targetTitle }) }}</h2><p>{{ t('draftRetained') }}</p>
      <div class="route-recovery-actions tw:flex tw:flex-wrap tw:gap-s-2">
        <button v-if="recoverInAtelier && !panelFailure" class="btn btn-primary" type="button" :aria-disabled="retrying || undefined" :aria-busy="retrying || undefined" @click="retryRoute">{{ t(retrying ? 'openingPage' : 'reopenPage', { page: targetTitle }) }}</button>
        <button v-else-if="panelFailure" class="btn btn-primary" type="button" @click="reloadCurrent">{{ t('reloadCurrent') }}</button>
        <a v-else class="btn btn-primary" :href="targetHref">{{ t('reopenPage', { page: targetTitle }) }}</a>
        <button v-if="hasCurrentPage" class="btn btn-ghost" type="button" @click="continueCurrent">{{ t('stayCurrent') }}</button>
        <RouterLink v-if="recoverInAtelier" class="btn btn-ghost" to="/">{{ t('backHome') }}</RouterLink>
        <a v-else class="btn btn-ghost" :href="homeHref">{{ t('backHome') }}</a>
      </div>
      <details v-if="retryFailed" class="route-recovery-details">
        <summary>{{ t('notOpened') }}</summary>
        <p>{{ t('reloadAssets') }}</p>
        <a class="btn btn-ghost" :href="targetHref">{{ t('reloadPage', { page: targetTitle }) }}</a>
      </details>
    </div>
  </section>
</template>
<script setup lang="ts">
import { shellText as t } from '@/i18n/shell'
import { routeTitle } from '@/router/routeTitle'
import { computed, nextTick, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { routeRecovery } from '@/router/navigationRequests'
import { getDesktopWindowRole } from '@/platform/desktop/runtime'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
const router = useRouter()
const recoverInAtelier = getDesktopWindowRole() === 'atelier'
const hasCurrentPage = computed(() => router.currentRoute.value.matched.length > 0)
const panelFailure = computed(() => routeRecovery.value?.kind === 'panel')
const target = computed(() => router.resolve(routeRecovery.value?.target || '/'))
const targetHref = computed(() => target.value.href)
const targetTitle = computed(() => routeTitle(target.value))
const homeHref = router.resolve('/').href
const retrying = ref(false), retryFailed = ref(false)
let retryTarget: string | undefined
watch(() => routeRecovery.value?.target, next => {
  if (retryTarget !== next) { retryTarget = undefined; retrying.value = false; retryFailed.value = false }
})
async function retryRoute() {
  if (retrying.value || !routeRecovery.value) return
  const destination = routeRecovery.value.target
  retryTarget = destination
  retrying.value = true; retryFailed.value = false
  try { await router.push(destination) }
  catch { if (retryTarget === destination && routeRecovery.value?.target === destination) retryFailed.value = true }
  finally { if (retryTarget === destination) retrying.value = false }
}
function reloadCurrent() {
  // Native beforeunload listeners retain ownership of task and unsaved-data protection.
  window.location.reload()
}
function continueCurrent() {
  if (retrying.value) void router.push(router.currentRoute.value.fullPath).catch(() => {})
  routeRecovery.value = null
  void nextTick(() => document.getElementById('main')?.focus({ preventScroll: true }))
}
</script>
<style scoped>
@reference "../assets/css/tailwind.css";
.route-recovery { z-index: var(--z-overlay); border: 1px solid var(--border-strong); background: var(--bg-surface); }
.route-recovery > .archive-icon { @apply tw:shrink-0 tw:text-warning-text; }
.route-recovery > div { @apply tw:min-w-0; }
.route-recovery h2 { @apply tw:m-0 tw:text-body tw:leading-body; }
.route-recovery p { margin: var(--s-2) 0; @apply tw:text-secondary tw:text-label tw:leading-body; }
.route-recovery-details { margin-top:var(--s-2); color:var(--text-secondary); font-size:var(--fs-label); }
.route-recovery-details summary { cursor:pointer; }
</style>
