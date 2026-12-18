<template>
  <section class="panel-card share-panel" aria-labelledby="control-share-title">
    <header class="share-head">
      <div class="share-head-title">
        <h2 id="control-share-title" class="panel-heading">好友试玩</h2>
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
            <span class="access-title">本机地址</span>
            <div class="inline-actions tw:flex tw:gap-s-1">
              <StudioCopyButton class="btn btn-ghost btn-sm" label="复制地址" :content-key="localLink" :action="() => showCopyResult(copyText(localLink))" />
              <a class="btn btn-quiet btn-sm" :href="localLink" target="_blank" rel="noreferrer">打开</a>
            </div>
          </header>
          <div class="link-value">{{ localLink }}</div>
        </article>
        <article class="access-card">
          <header class="access-card-head">
            <span class="access-title">{{ tunnelManaged ? '固定域名邀请' : '临时邀请' }}</span>
            <StudioCopyButton class="btn btn-ghost btn-sm" label="复制链接" :content-key="shareLink" :disabled="!statusUsable || !!shareAction || !shareLink" :action="() => showCopyResult(copyText(shareLink))" />
          </header>
          <div class="link-value" :class="{ waiting: !shareLink }">{{ inviteDisplay }}</div>
        </article>
      </div>

      <div class="share-meta-row">
        <span v-if="uptime" class="uptime">{{ uptime }}</span>
        <span class="security-note">本机出图 · 需保持运行并联网 · {{ tunnelManaged ? '手动停止后旧邀请失效' : '重连可能更换临时链接' }}</span>
      </div>

      <!-- 前端构建：分享伺服 dist/，源码改动后需重建 -->
      <details class="build-card" :data-stale="webBuildStale ? 'true' : 'false'">
        <StudioDisclosureSummary>
          <span>分享页面构建</span>
          <span class="share-build-meta" :data-stale="webBuildStale ? 'true' : 'false'" :data-fresh="webBuildFresh ? 'true' : 'false'">{{ buildLabel }}</span>
        </StudioDisclosureSummary>
        <div class="share-build-body" data-disclosure-content>
          <p class="build-desc">{{ buildDesc }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="buildingWeb || opBusy" @click="buildWeb">
            {{ buildingWeb ? '构建中…' : '重新构建前端' }}
          </button>
        </div>
      </details>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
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
  if (shareAction.value === 'start') return '正在开启…'
  if (shareAction.value === 'stop') return '正在停止…'
  return tunnelActive.value ? '停止好友试玩' : '开启好友试玩'
})
const shareStatus = computed(() => {
  if (!statusUsable.value) return '待确认'
  if (tunnelStatus.value === 'connecting') return '连接中…'
  return tunnelStatus.value === 'active' ? '公网可访问' : '未开启'
})
const inviteDisplay = computed(() => {
  if (!statusUsable.value) return '连接状态待确认，暂时无法复制邀请链接'
  if (shareAction.value === 'stop') return '正在停止好友试玩，暂时无法复制邀请链接'
  if (shareLinkFailed.value) return '暂未读到邀请链接，将自动重试'
  if (shareLink.value) return shareLink.value.split(/[?#]/, 1)[0]
  return tunnelActive.value ? '通过公网检查后即可复制' : '开启后生成邀请链接'
})
const webBuildStale = computed(() => !!webBuild.value && webBuild.value.stale && webBuild.value.distReady)
const webBuildFresh = computed(() => !!webBuild.value && webBuild.value.distReady && !webBuild.value.stale)
const buildLabel = computed(() => {
  if (!webBuild.value) return '状态未知'
  if (!webBuild.value.distReady) return '尚未构建'
  if (webBuild.value.stale) return '构建已过期'
  return '已是最新'
})
const buildDesc = computed(() => {
  if (!webBuild.value || !webBuild.value.distReady) return '请更新桌面端或构建网页，以安装好友试玩页面。'
  const built = webBuild.value.builtAt ? '于 ' + new Date(webBuild.value.builtAt).toLocaleString('zh-CN') + ' 构建' : ''
  if (webBuild.value.stale) return built + '，之后源码有更新。重新构建并开启试玩即可使用新版。'
  return built + '。进行中的分享继续使用开启时的版本。'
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
