<template>
  <div v-if="operation && showOperation" :key="operationId" class="panel-card operation-panel" :class="opDisconnected ? 'disconnected' : operation.cancelled ? 'cancelled' : operation.status">
    <details v-if="operation.status === 'completed' && !opDisconnected" class="operation-history">
      <StudioDisclosureSummary><span>上次操作 · {{ transfer ? setupOperationLabels[transfer.kind] : operationTitle }}</span><span class="op-state">已完成</span></StudioDisclosureSummary>
      <div class="operation-detail" data-disclosure-content>
        <p v-if="operation.message" class="operation-msg">{{ operation.message }}</p>
        <div v-if="operation.stages?.length" class="operation-stages"><span v-for="stage in operation.stages" :key="stage" class="op-stage done">{{ stage }}</span></div>
      </div>
    </details>
    <template v-else>
    <div class="operation-head">
      <div>
        <strong class="panel-heading">{{ transfer ? setupOperationLabels[transfer.kind] : operationTitle }}</strong>
      </div>
      <div class="operation-controls">
        <span class="op-state tw:inline-flex tw:items-center tw:gap-s-2">
          <StudioOrbitSpinner v-if="operation.status === 'running'" />{{ opStatusLabel }}
        </span>
        <button v-if="canCancelOperation" class="btn btn-quiet btn-sm" type="button" :disabled="operationCancelling" @click="cancelOperation">
          {{ operationCancelling ? '正在取消…' : '取消' }}
        </button>
        <RouterLink v-if="operation.status === 'failed' && operation.kind === 'voice-start' && activeSection !== 'control-voice'"
          class="btn btn-ghost btn-sm" :to="{ query: route.query, hash: '#control-voice' }">语音设置</RouterLink>
        <RouterLink v-if="failedService && activeSection !== 'control-services'"
          class="btn btn-ghost btn-sm" :to="{ query: route.query, hash: failedService }">检查服务</RouterLink>
        <RouterLink v-if="failedService && activeSection !== 'control-logs'"
          class="btn btn-ghost btn-sm" :to="{ query: route.query, hash: '#control-logs' }">查看日志</RouterLink>
        <button v-if="operationId && operation.status !== 'running' && !opDisconnected" class="btn btn-quiet btn-sm" type="button" :disabled="operationDismissing" @click="dismissOperation">
          {{ operationDismissing ? '关闭中…' : '关闭' }}
        </button>
      </div>
    </div>
    <p v-if="!operationId" class="operation-msg" role="status">没有读到操作编号，暂不能取消或关闭。请在「服务与连接」重新检测。</p>
    <ActionReceiptCard v-if="operation.status === 'running' && operation.stages?.length && !opDisconnected"
      :receipt="{ phase: 'running', title: operationTitle || '操作', progress: opProgress }">
      <template #presentation="{ progress }">
        <div class="meter" role="progressbar" aria-label="操作进度" :aria-valuemin="0" :aria-valuemax="100" :aria-valuenow="progress ?? undefined">
          <span class="meter-fill" :style="{ '--fill': (progress ?? 0) + '%' }"></span>
        </div>
      </template>
    </ActionReceiptCard>
    <p v-if="operation.status === 'running' && operation.stages?.length && !opDisconnected" class="tw:text-label-sm tw:text-secondary">{{ opCompletedStages }} / {{ operation.stages.length }} 步</p>
    <SetupTransferProgress v-if="transfer && operation.status === 'running' && !inSetupPanel"
      :title="operation.stages[operation.stageIndex] || setupOperationLabels[transfer.kind]" :phase="setupTransferPhase(transfer)"
      :received="transfer.downloadedBytes" :total="transfer.totalBytes" :current-file="transfer.currentFile" :message="operation.message">
      <RouterLink class="btn btn-ghost btn-sm" :to="{ query: route.query, hash: transferHash }">查看任务与取消</RouterLink>
    </SetupTransferProgress>
    <div v-else-if="opDisconnected" class="operation-detail" role="status">
      <p class="operation-msg">ComfyUI 未连接，请重启或查看日志。</p>
      <div class="operation-controls">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="status.actionBusy.value || !status.canSubmitService.value" @click="actions.serviceAction('comfy', 'start')">重启</button>
        <RouterLink class="btn btn-quiet btn-sm" :to="{ query: route.query, hash: '#control-logs' }">查看日志</RouterLink>
      </div>
    </div>
    <p v-else-if="operation.status !== 'running'" class="operation-msg">{{ (failedService && operation.error) || operation.message }}</p>
    <div v-else-if="!transfer" class="operation-detail">
      <div class="operation-current-stage">
        <span>{{ operation.stages?.[operation.stageIndex] || '正在处理' }}</span>
        <span v-if="operation.workTotal" class="operation-work-count">（{{ operation.workDone ?? 0 }} / {{ operation.workTotal }}）</span>
      </div>
      <p v-if="operation.message && operation.message !== operation.stages?.[operation.stageIndex]" class="operation-msg">{{ operation.message }}</p>
    </div>
    <RouterLink v-if="transfer && operation.status === 'running' && inSetupPanel" class="btn btn-ghost btn-sm" :to="{ query: route.query, hash: transferHash }">查看任务与取消</RouterLink>
    <div v-if="operation.stages?.length && !opDisconnected" class="operation-stages">
      <span
        v-for="(stage, i) in operation.stages" :key="stage"
        class="op-stage"
        :class="{
          done: operation.status === 'completed' || i < opCompletedStages,
          current: operation.status === 'running' && i === opCompletedStages
        }"
      >{{ stage }}<template v-if="failedService && i === operation.stageIndex"> · 失败</template></span>
    </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import ActionReceiptCard from '@/components/schema-ui/ActionReceiptCard.vue'
import StudioOrbitSpinner from '@/components/ui/StudioOrbitSpinner.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SetupTransferProgress from './SetupTransferProgress.vue'
import { isInferenceSetupOperation, isInterrogateSetupOperation, isVoiceSetupOperation } from '@/api/inferenceSetupApi'
import { setupOperationLabels, setupTransferPhase } from '@/utils/localSetupPreparation'
import { useControlContext } from '@/composables/control/useControlContext'
const props = defineProps<{ activeSection: string }>()
const route = useRoute()
const { status, actions } = useControlContext()
const { operationId, canCancelOperation, operationCancelling, cancelOperation, operationDismissing, dismissOperation } = actions
const { operation, opDisconnected, opStatusLabel, opCompletedStages, opProgress } = status
const staleVoiceFailure = computed(() => {
  const op = operation.value
  if (!op || op.status !== 'failed' || op.kind !== 'voice-start') return false
  if (status.ttsOnline.value || ['off', 'system', 'openai-tts'].includes(status.ttsEngine.value)) return true
  const detail = `${op.error || ''} ${op.message || ''}`
  return status.ttsEngine.value === 'voxcpm2' && /GPT-SoVITS|native_gpt_sovits/i.test(detail)
})
const showOperation = computed(() => !staleVoiceFailure.value && (!opDisconnected.value || status.imageProvider.value === 'comfy'
  || props.activeSection === 'control-services' || route.hash === '#control-comfy'))
const operationTitles: Record<string, string> = {
  'prepare-environment': '准备运行环境',
  'comfy-start': '启动绘图服务',
  'comfy-stop': '停止绘图服务',
  'voice-start': '启动语音服务',
  'voice-stop': '停止语音服务',
  'llama-start': '启动本地聊天服务',
  'llama-stop': '停止本地聊天服务',
  'ollama-unload': '卸载 Ollama 模型',
  'build-web': '构建前端资源',
  'mode-draw': '切换到绘图优先',
  'mode-chat': '切换到聊天与语音优先',
}
const serviceTargets: Record<string, string> = {
  'comfy-start': '#control-service-comfy', 'comfy-stop': '#control-service-comfy',
  'llama-start': '#control-service-llama', 'llama-stop': '#control-service-llama',
  'ollama-unload': '#control-service-ollama',
  'mode-draw': '#control-resources', 'mode-chat': '#control-resources',
}
const failedService = computed(() => {
  const op = operation.value
  return op?.status === 'failed' && !op.cancelled ? serviceTargets[op.kind] : undefined
})
const operationTitle = computed(() => opDisconnected.value
  ? '上次启动绘图服务' : operationTitles[operation.value?.kind ?? ''] ?? operation.value?.label)
const transfer = computed(() => isInferenceSetupOperation(operation.value) || isInterrogateSetupOperation(operation.value) || isVoiceSetupOperation(operation.value) ? operation.value : null)
const transferSection = computed(() => transfer.value?.kind === 'prepare-pixai' ? 'control-interrogate' : transfer.value?.kind === 'prepare-voice-engine' ? 'control-voice' : 'control-setup')
const transferHash = computed(() => transfer.value?.kind === 'prepare-pixai' ? '#control-interrogate' : transfer.value?.kind === 'prepare-voice-engine' ? '#control-voice' : '#control-inference')
const inSetupPanel = computed(() => !!transfer.value && props.activeSection === transferSection.value)
</script>
