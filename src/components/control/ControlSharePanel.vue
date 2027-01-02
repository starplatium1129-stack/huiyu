<template>
  <section class="panel-card share-panel" aria-labelledby="control-share-title">
    <header class="share-head">
      <div class="share-head-title">
        <h2 id="control-share-title" class="panel-heading">{{ controlSharePanelText('guestAccess') }}</h2>
        <span class="share-status-pill" :data-state="!statusUsable ? 'idle' : tunnelStatus === 'active' ? 'active' : tunnelStatus === 'connecting' ? 'connecting' : 'idle'" role="status">
          {{ shareStatus }}
        </span>
      </div>
      <!-- 轮询可能在按下和松开之间改变状态，不让同一个按钮改做相反的操作。 -->
      <button
        v-if="tunnelActive"
        key="stop"
        class="btn btn-sm btn-danger"
        type="button"
        :disabled="!!shareAction"
        @click="doStop"
      >{{ mainBtnLabel }}</button>
      <button
        v-else
        key="start"
        class="btn btn-sm btn-primary"
        type="button"
        :disabled="!!shareAction || !canSubmitService"
        @click="doStart"
      >{{ mainBtnLabel }}</button>
    </header>

    <div class="share-content">
      <div class="access-grid tw:grid tw:gap-s-3">
        <article class="access-card">
          <header class="access-card-head">
            <span class="access-title">{{ controlSharePanelText('localAddress') }}</span>
            <div class="inline-actions tw:flex tw:gap-s-1">
              <StudioCopyButton class="btn btn-ghost btn-sm" :label="controlSharePanelText('copyAddress')" :content-key="localLink" :action="() => showCopyResult(copyText(localLink))" />
              <a class="btn btn-quiet btn-sm" :href="localLink" target="_blank" rel="noreferrer">{{ controlSharePanelText('open') }}</a>
            </div>
          </header>
          <div class="link-value">{{ localLink }}</div>
        </article>
        <article class="access-card">
          <header class="access-card-head">
            <span class="access-title">{{ tunnelManaged ? controlSharePanelText('fixedInvite') : controlSharePanelText('temporaryInvite') }}</span>
            <StudioCopyButton class="btn btn-ghost btn-sm" :label="controlSharePanelText('copyLink')" :content-key="shareLink" :disabled="!statusUsable || !!shareAction || !shareLink" :action="() => showCopyResult(copyText(shareLink))" />
          </header>
          <div class="link-value" :class="{ waiting: !shareLink }">{{ inviteDisplay }}</div>
        </article>
      </div>

      <div v-if="uptime || tunnelActive" class="share-meta-row">
        <span v-if="uptime" class="uptime">{{ uptime }}</span>
        <span v-if="tunnelActive" class="security-note">{{ controlSharePanelText('security', { value: tunnelManaged ? controlSharePanelText('manualStop') : controlSharePanelText('temporaryChanges') }) }}</span>
      </div>

      <!-- 前端构建：仅当开发服务器提供 webBuild 状态时显示 -->
      <details v-if="webBuild" class="build-card" :data-stale="webBuildStale ? 'true' : 'false'">
        <StudioDisclosureSummary>
          <span>{{ controlSharePanelText('webBuild') }}</span>
          <span class="share-build-meta" :data-stale="webBuildStale ? 'true' : 'false'" :data-fresh="webBuildFresh ? 'true' : 'false'">{{ buildLabel }}</span>
        </StudioDisclosureSummary>
        <div class="share-build-body" data-disclosure-content>
          <p class="build-desc">{{ buildDesc }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="buildingWeb || opBusy" @click="buildWeb">
            {{ buildingWeb ? controlSharePanelText('building') : controlSharePanelText('rebuild') }}
          </button>
        </div>
      </details>
    </div>
  </section>
</template>

<script setup lang="ts">
import { controlSharePanelText } from '@/i18n/controlSharePanel'

import { computed } from 'vue'
import { uiLocale } from '@/i18n/runtime'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { copyText } from '@/utils/clipboard'
import { showCopyResult } from '@/composables/useToast'
import { useControlContext } from '@/composables/control/useControlContext'
const { status, actions } = useControlContext()
const { tunnelActive, statusLoaded, statusError, tunnelStatus, tunnelManaged, shareLink, shareLinkFailed, localLink, uptime, webBuild, opBusy, canSubmitService } = status
const { doStart, doStop, buildWeb, buildingWeb, shareAction } = actions
const statusUsable = computed(() => statusLoaded.value && !statusError.value)
const mainBtnLabel = computed(() => {
  if (shareAction.value === 'start') return controlSharePanelText('starting')
  if (shareAction.value === 'stop') return controlSharePanelText('stopping')
  return tunnelActive.value ? controlSharePanelText('stop') : controlSharePanelText('start')
})
const shareStatus = computed(() => {
  if (!statusUsable.value) return controlSharePanelText('unconfirmed')
  if (tunnelStatus.value === 'connecting') return controlSharePanelText('connecting')
  return tunnelStatus.value === 'active' ? controlSharePanelText('public') : controlSharePanelText('inactive')
})
const inviteDisplay = computed(() => {
  if (!statusUsable.value) return controlSharePanelText('unavailable')
  if (shareAction.value === 'stop') return controlSharePanelText('stoppingLink')
  if (shareLinkFailed.value) return controlSharePanelText('missingLink')
  if (shareLink.value) return shareLink.value.split(/[?#]/, 1)[0]
  return tunnelActive.value ? controlSharePanelText('waitPublic') : controlSharePanelText('startToInvite')
})
const webBuildStale = computed(() => !!webBuild.value && webBuild.value.stale && webBuild.value.distReady)
const webBuildFresh = computed(() => !!webBuild.value && webBuild.value.distReady && !webBuild.value.stale)
const buildLabel = computed(() => {
  if (!webBuild.value) return controlSharePanelText('unknown')
  if (!webBuild.value.distReady) return controlSharePanelText('notBuilt')
  if (webBuild.value.stale) return controlSharePanelText('stale')
  return controlSharePanelText('fresh')
})
const buildDesc = computed(() => {
  if (!webBuild.value || !webBuild.value.distReady) return controlSharePanelText('install')
  const updated = webBuild.value.stale
  const date = webBuild.value.builtAt && new Date(webBuild.value.builtAt).toLocaleString(uiLocale.value)
  if (updated) return date ? controlSharePanelText('staleSince', { date }) : controlSharePanelText('staleNoDate')
  return date ? controlSharePanelText('freshSince', { date }) : controlSharePanelText('freshNoDate')
})
</script>

<style scoped>
.share-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-3);
}
.share-head-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.share-head-title .panel-heading { margin: 0; }
.share-status-pill {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
.share-status-pill[data-state='active'] { color: var(--success-text); border-color: var(--border-strong); }
.share-status-pill[data-state='connecting'] { color: var(--warning-text); }
.access-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.share-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.share-build-meta {
  margin-inline-start: auto;
  font-size: var(--fs-label-xs);
  font-weight: 400;
  color: var(--text-secondary);
}
.share-build-meta[data-stale='true'] { color: var(--warning-text); font-weight: 500; }
.share-build-meta[data-fresh='true'] { color: var(--success-text); }
.share-build-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.share-build-body { display: grid; gap: var(--s-3); justify-items: start; padding-top: var(--s-2); }
</style>
