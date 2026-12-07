<template>
  <section v-if="routeRecovery" class="route-recovery tw:sticky tw:top-0 tw:flex tw:gap-s-3 tw:m-s-4 tw:p-s-4 tw:rounded-lg tw:text-primary" role="alert" :aria-label="panelFailure ? '面板加载恢复' : '页面加载恢复'">
    <ArchiveIcon name="warning" />
    <div><h2>{{ panelFailure ? '部分面板暂未打开' : `暂时无法打开${targetTitle}` }}</h2><p>已打开的内容和草稿仍然保留。</p>
      <div class="route-recovery-actions tw:flex tw:flex-wrap tw:gap-s-2">
        <button v-if="recoverInAtelier && !panelFailure" class="btn btn-primary" type="button" :aria-disabled="retrying || undefined" :aria-busy="retrying || undefined" @click="retryRoute">{{ retrying ? `正在打开${targetTitle}…` : `重新打开${targetTitle}` }}</button>
        <button v-else-if="panelFailure" class="btn btn-primary" type="button" @click="reloadCurrent">重新载入当前页面</button>
        <a v-else class="btn btn-primary" :href="targetHref">重新打开{{ targetTitle }}</a>
        <button v-if="hasCurrentPage" class="btn btn-ghost" type="button" @click="continueCurrent">继续当前页面</button>
        <RouterLink v-if="recoverInAtelier" class="btn btn-ghost" to="/">返回首页</RouterLink>
        <a v-else class="btn btn-ghost" :href="homeHref">返回首页</a>
      </div>
      <details v-if="retryFailed" class="route-recovery-details">
        <summary>页面仍未打开</summary>
        <p>页面文件可能需要重新读取。可以重新载入后再试。</p>
        <a class="btn btn-ghost" :href="targetHref">重新载入{{ targetTitle }}</a>
      </details>
    </div>
  </section>
</template>
<script setup lang="ts">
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
const targetTitle = computed(() => typeof target.value.meta.title === 'string' ? target.value.meta.title : '页面')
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
