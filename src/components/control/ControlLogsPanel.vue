<template>
<section class="panel-card log-panel" aria-labelledby="control-log-title">
        <header class="panel-summary">
          <span id="control-log-title" class="log-summary-title"><ArchiveIcon name="book" />{{ controlLogsPanelText('title') }}</span>
          <span class="summary-state">{{ logsSummary }}</span>
        </header>
        <div data-disclosure-content class="log-wrap" :aria-busy="logsLoading">
          <div class="log-toolbar" role="group" :aria-label="controlLogsPanelText('actions')">
            <StudioTooltip anchor :content="controlLogsPanelText('exportHelp')">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="exportingDiag" @click="exportDiag">{{ exportingDiag ? controlLogsPanelText('preparing') : controlLogsPanelText('export') }}</button>
            </StudioTooltip>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="logsLoading" :aria-busy="logsLoading" @click="retryLogs">{{ logsLoading ? controlLogsPanelText('reading') : controlLogsPanelText('readAgain') }}</button>
            <button class="btn btn-ghost btn-sm" type="button" :disabled="!logs.length" @click="clearLogs">{{ controlLogsPanelText('clearView') }}</button>
          </div>
          <div v-if="logsError" class="control-alert" role="alert"><ArchiveIcon name="warning" /><span>{{ logsError }}</span></div>
          <div v-memo="[logs, logs.length, logsLoading, logsLoaded, logsError, controlLogsPanelText('output')]" class="log-box" ref="logBoxEl" role="region" :aria-label="controlLogsPanelText('output')" tabindex="0">
            <div v-if="!logs.length && !logsError" class="log-empty" role="status">{{ logsLoading ? controlLogsPanelText('reading') : logsLoaded ? controlLogsPanelText('empty') : controlLogsPanelText('unread') }}</div>
            <div v-for="(line, i) in logs" :key="i" :class="lineClass(line)">{{ line }}</div>
          </div>
        </div>
      </section>
</template>

<script setup lang="ts">
import { controlLogsPanelText } from '@/i18n/controlLogsPanel'

import { watch, onUnmounted } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { useControlContext } from '@/composables/control/useControlContext'
const props = defineProps<{ active: boolean }>()
const { status, actions } = useControlContext()
const { logs, logBoxEl, logsOpen, logsLoading, logsLoaded, logsError, logsSummary, pollLogs, clearLogs, lineClass } = status
const { exportDiag, exportingDiag } = actions
watch(() => props.active, active => { logsOpen.value = active }, { immediate: true })
onUnmounted(() => { logsOpen.value = false })
function retryLogs() { if (!logsLoading.value) { logBoxEl.value?.focus(); void pollLogs() } }
</script>
