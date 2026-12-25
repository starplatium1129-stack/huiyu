<template>
  <div
    v-if="routeRecovery"
    class="route-recovery-host"
    :class="hasCurrentPage ? 'is-overlay' : 'is-standalone'"
    :aria-label="t(panelFailure ? 'panelRecovery' : 'pageRecovery')"
  >
    <ArchiveStatePanel
      class="route-recovery"
      kind="error"
      heading-level="h2"
      :title="panelFailure ? t('panelsUnavailable') : t('cantOpen', { page: targetTitle })"
      :message="t('draftRetained')"
    >
      <button v-if="recoverInAtelier && !panelFailure" class="btn btn-primary" type="button" :aria-disabled="retrying || undefined" :aria-busy="retrying || undefined" @click="retryRoute">{{ t(retrying ? 'openingPage' : 'reopenPage', { page: targetTitle }) }}</button>
      <button v-else-if="panelFailure" class="btn btn-primary" type="button" @click="reloadCurrent">{{ t('reloadCurrent') }}</button>
      <a v-else class="btn btn-primary" :href="targetHref">{{ t('reopenPage', { page: targetTitle }) }}</a>
      <button v-if="hasCurrentPage" class="btn btn-ghost" type="button" @click="continueCurrent">{{ t('stayCurrent') }}</button>
      <RouterLink v-if="recoverInAtelier" class="btn btn-ghost" to="/">{{ t('backHome') }}</RouterLink>
      <a v-else class="btn btn-ghost" :href="homeHref">{{ t('backHome') }}</a>
      <details v-if="retryFailed" class="route-recovery-details">
        <summary>{{ t('notOpened') }}</summary>
        <p>{{ t('reloadAssets') }}</p>
        <a class="btn btn-ghost" :href="targetHref">{{ t('reloadPage', { page: targetTitle }) }}</a>
      </details>
    </ArchiveStatePanel>
  </div>
</template>
<script setup lang="ts">
import { shellText as t } from '@/i18n/shell'
import { routeTitle } from '@/router/routeTitle'
import { computed, nextTick, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { routeRecovery } from '@/router/navigationRequests'
import { getDesktopWindowRole } from '@/platform/desktop/runtime'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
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
.route-recovery-host {
  display: grid;
  place-items: center;
  box-sizing: border-box;
  padding: var(--s-4);
  z-index: var(--z-overlay);
}
.route-recovery-host.is-standalone,
.route-recovery-host.is-overlay {
  position: fixed;
  inset: var(--desktop-chrome-height, 0px) 0 0;
}
.route-recovery-host.is-standalone { background: var(--bg-base); }
.route-recovery-host.is-overlay { background: color-mix(in srgb, var(--bg-base) 78%, transparent); }
.route-recovery { width: min(100%, 40rem); margin: 0; }
.route-recovery-details {
  flex-basis: 100%;
  margin-top: var(--s-2);
  color: var(--text-secondary);
  font-size: var(--fs-label);
  text-align: center;
}
.route-recovery-details summary { cursor: pointer; }
.route-recovery-details p { margin: var(--s-2) 0; }
@media (forced-colors: active) {
  .route-recovery-host.is-standalone,
  .route-recovery-host.is-overlay { background: Canvas; }
}
</style>
