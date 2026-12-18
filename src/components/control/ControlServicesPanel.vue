<template>
<div class="control-panel-stack">
      <section id="control-service-status" class="control-overview" aria-label="连接状态" tabindex="-1" :aria-busy="serviceChecking || (!statusLoaded && !statusError)">
        <div class="overview-heading"><div><h2>{{ overviewFeedback.title }}</h2><p>{{ overviewFeedback.note }}</p></div><button class="btn btn-ghost btn-sm" type="button" :disabled="!canRecheckStatus" :aria-busy="serviceChecking" @click="recheckStatus"><ArchiveIcon name="refresh" />{{ serviceChecking ? '检测中…' : '重新检测' }}</button></div>
        <p v-if="requestedService" class="service-context">{{ requestedEngineLabel }}需要 ComfyUI。</p>
        <RouterLink v-if="route.query.engine === 'video'" class="btn btn-quiet btn-sm" :to="videoReturnLocation(route.query)">返回故事短片</RouterLink>
        <div class="status-wall service-rows">
          <article v-for="service in serviceCards" :key="service.key" :id="`control-service-${service.key}`" class="status-tile service-row" tabindex="-1" :aria-label="service.name"
            :class="{ 'service-required': requestedService === service.key }" :data-state="!statusUsable ? 'checking' : service.online ? 'on' : 'off'">
            <div class="service-row-copy"><h3 class="status-tile-head service-row-name"><ArchiveIcon :name="service.icon" />{{ service.name }}</h3><p class="status-tile-detail">{{ service.detail }}</p></div>
            <strong>{{ serviceState(service.key, service.online) }}</strong>
            <div class="service-row-actions">
              <button v-if="startingService === service.key && canCancelOperation" :key="operation?.id" class="btn btn-ghost btn-sm" type="button" :disabled="operationCancelling" @click="cancelOperation">{{ operationCancelling ? '正在取消…' : '取消启动' }}</button>
              <template v-if="service.key === 'llama'">
                <RouterLink :to="{ query: route.query, hash: '#setup-chat-options' }" class="btn btn-ghost btn-sm">准备模型</RouterLink>
                <button v-if="llamaManaged" class="btn btn-danger btn-sm" type="button" :disabled="!canReleaseLlama" @click="releaseLlama">释放显存</button>
              </template>
              <template v-else-if="service.key === 'voice' && (irodoriMode || virtualVoiceMode || (!['gpt-sovits-native', 'voxcpm2'].includes(ttsEngine) && !scripts.voiceStart))">
                <RouterLink to="/control?section=control-voice" class="btn btn-ghost btn-sm">语音配置</RouterLink>
              </template>
              <template v-else-if="service.key !== 'ollama' && startingService !== service.key">
                <RouterLink v-if="service.key === 'voice' && !service.online" to="/control?section=control-voice" class="btn btn-quiet btn-sm">环境与配置</RouterLink>
                <StudioTooltip v-if="!service.online" anchor content="启动服务">
                  <button class="btn btn-sm" :class="requestedService === service.key ? 'btn-primary' : 'btn-ghost'" type="button"
                    :disabled="!canSubmitService || service.online || recovering(service.key) || confirmingStart(service.key)" @click="serviceAction(service.key, 'start')">启动</button>
                </StudioTooltip>
                <StudioTooltip v-else-if="service.key !== 'comfy' || canStopComfy" anchor content="停止服务">
                  <button class="btn btn-danger btn-sm" type="button" :disabled="!canSubmitService || !service.online"
                    @click="confirmServiceAction(service.key, 'stop')">停止</button>
                </StudioTooltip>
              </template>
              <button v-else-if="service.key === 'ollama' && ollamaModels.length" class="btn btn-danger btn-sm" type="button" :disabled="!canSubmitService"
                @click="serviceAction('ollama', 'unload')">释放显存</button>
            </div>
          </article>
        </div>
      </section>

      <GpuQueueStatus v-if="desktop && active" />
      <CompanionQqPanel v-if="desktop" :active="active" />
      <CompanionWeChatPanel v-if="desktop" :active="active" />

      <section id="control-resources" class="panel-card resource-panel" tabindex="-1" aria-label="显存与运行偏好">
        <div class="panel-kicker">常用操作</div>
        <h2 class="panel-heading">显存与运行偏好</h2>
        <div class="mode-grid">
          <button class="mode-card" type="button" :disabled="!canSubmitService" @click="switchMode('draw')">
            <span class="mode-title"><ArchiveIcon name="spark" /> 绘图优先<ArchiveIcon class="mode-arrow" name="chevron-down" /></span>
            <span class="mode-desc">{{ imageProvider === 'remote' ? '连接远程原生绘图' : imageProvider === 'native' ? '释放聊天与语音显存' : '释放显存，启动 ComfyUI' }}</span>
          </button>
          <button class="mode-card" type="button" :disabled="!canSubmitService" @click="switchMode('chat')">
            <span class="mode-title"><ArchiveIcon name="coffee" /> 聊天与语音优先<ArchiveIcon class="mode-arrow" name="chevron-down" /></span>
            <span class="mode-desc">释放绘图显存，启动语音</span>
          </button>
        </div>

        <template v-if="ttsEngine === 'voxcpm2' || (localScriptVoiceMode && scripts.voiceStart)">
          <ToggleSwitch :model-value="autoStartVoice" :disabled="!canSaveAutoStartVoice" :aria-busy="savingAutoStartVoice"
            class="autostart-row" @change="saveAutoStartVoice">
            <span>语音自动启动偏好<span class="autostart-hint">{{ savingAutoStartVoice ? '正在保存…' : '显存不足建议关闭' }}</span></span>
          </ToggleSwitch>
          <p v-if="autoStartVoiceIssue" class="field-help" role="alert">{{ autoStartVoiceIssue }}</p>
          <p v-else-if="pendingAutoStartVoice !== null" class="field-help" role="status">
            {{ serviceChecking ? '保存结果尚未确认，正在核对设置…' : '保存结果尚未确认，暂时显示上次设置。请重新检测。' }}
          </p>
        </template>
        <p v-if="localScriptVoiceMode && !scripts.voiceStart" class="script-hint">
          未检测到快捷启停脚本（服务仍可手动运行后连接）：
          <span>语音启动脚本 </span>
          <span v-if="!scripts.voiceStop">语音停止脚本 </span>
        </p>
      </section>

      <details id="control-connection-settings" class="panel-card service-config-panel">
        <StudioDisclosureSummary>
          <span>服务地址与声线</span>
          <span class="voice-count">{{ activeVoiceEngine }}<template v-if="!irodoriMode"> · {{ voiceConfiguredCount }} 套声线</template></span>
        </StudioDisclosureSummary>
        <div data-disclosure-content>
        <div class="tw:flex tw:items-center tw:justify-between tw:flex-wrap tw:gap-s-2 tw:mb-s-3">
          <span class="field-help">语音引擎：{{ activeVoiceEngine }}</span>
          <RouterLink class="btn btn-ghost btn-sm" to="/control?section=control-voice"><ArchiveIcon name="sound" />语音与朗读</RouterLink>
        </div>
        <label class="field-label" for="comfy-host">ComfyUI 地址（本机 HTTP，原生绘图无需修改）</label>
        <div class="field-row tw:flex tw:gap-s-2">
          <StudioTooltip :content="comfyHost">
            <input id="comfy-host" v-model="comfyHost" class="input input-mono" type="text" placeholder="http://127.0.0.1:8188" spellcheck="false" @keydown.enter="saveConfig" />
          </StudioTooltip>
        </div>

        <template v-if="localScriptVoiceMode">
        <label class="field-label" for="tts-host">本地语音服务地址（GPT-SoVITS）</label>
        <div class="field-row tw:flex tw:gap-s-2">
          <StudioTooltip :content="ttsHost">
            <input id="tts-host" v-model="ttsHost" class="input input-mono" type="text" placeholder="http://127.0.0.1:9880" spellcheck="false" @keydown.enter="saveConfig" />
          </StudioTooltip>
        </div>
        </template>

        <details v-if="!irodoriMode" class="voice-config">
          <StudioDisclosureSummary><ArchiveIcon name="sound" /> 角色声线配置 <span class="voice-count">{{ voiceConfiguredCount }} 套已配置</span></StudioDisclosureSummary>
          <div data-disclosure-content>
          <button v-if="ttsEngine === 'gpt-sovits-native' || ttsEngine === 'voxcpm2'" class="btn btn-quiet btn-sm voice-import" type="button" :disabled="readingVoices || opBusy" @click="readExistingVoices">{{ readingVoices ? '读取中…' : '读取已有声线' }}</button>
          <div class="voice-grid">
            <div class="voice-card tw:grid tw:gap-s-2 tw:min-w-0" data-character="nene">
              <div class="voice-card-title"><ArchiveIcon name="nene" /><span>绫地宁宁</span><small>魔女之夜 · 专属声线</small></div>
              <SchemaFormRenderer v-model="voiceNeneFields" :schema="neneVoiceSchema" :context="{ engine: ttsEngine }"
                group-class="voice-weights-details" group-content-class="voice-weights-body" />
            </div>
            <div class="voice-card tw:grid tw:gap-s-2 tw:min-w-0" data-character="natsume">
              <div class="voice-card-title"><ArchiveIcon name="natsume" /><span>四季夏目</span><small>琥珀夕照 · 专属声线</small></div>
              <SchemaFormRenderer v-model="voiceNatsumeFields" :schema="natsumeVoiceSchema" :context="{ engine: ttsEngine }"
                group-class="voice-weights-details" group-content-class="voice-weights-body" />
            </div>
          </div>
          </div>
        </details>
        <div class="config-save-row" :aria-busy="savingConfig">
          <p v-if="configIssue" class="field-help" role="alert">{{ configIssue }}</p>
          <p v-else-if="configNotice" class="field-help" role="status">{{ configNotice }}</p>
          <StudioLiquidButton :label="irodoriMode ? '保存连接设置' : '保存连接与声线'" :busy="savingConfig" :complete="configSaved" :disabled="opBusy || !statusLoaded" @click="saveConfig" />
        </div>
        </div>
      </details>
</div>
</template>

<script setup lang="ts">
import { computed, type Ref } from 'vue'
import { IRODORI_ENGINE } from '@/application/voice/enginePolicy'
import SchemaFormRenderer from '@/components/schema-ui/SchemaFormRenderer.vue'
import { voiceProfileFieldSchema } from './voiceProfileFields'
import type { UiFormValues } from '../../../types/uiSchema'
import GpuQueueStatus from './GpuQueueStatus.vue'
import CompanionQqPanel from './CompanionQqPanel.vue'
import CompanionWeChatPanel from './CompanionWeChatPanel.vue'
import { isDesktopHost } from '@/platform/initializePlatform'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
defineProps<{ active: boolean }>()
const desktop = isDesktopHost()
import { useRoute } from 'vue-router'
import { videoReturnLocation } from '@/utils/localSetupPreparation'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { useControlContext } from '@/composables/control/useControlContext'
const { status, actions } = useControlContext()
const route = useRoute()
const statusUsable = computed(() => status.statusLoaded.value && !status.statusError.value)
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioLiquidButton from '@/components/ui/StudioLiquidButton.vue'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { confirmAction } from '@/composables/useConfirm'
import type { ControlService, ControlServiceAction } from '@/api/controlApi'
const { comfyOnline, ttsOnline, ollamaOnline, comfyManaged, ollamaModels, canSubmitService,
  selfHealing, serviceChecking, statusLoaded, statusError, scripts, comfyHost, ttsHost, ttsEngine, activeVoiceEngine,
  llamaOnline, llamaManaged, llamaLabel, voiceNeneLora, voiceNatsumeLora, voiceNeneGpt, voiceNeneSovits, voiceNatsumeGpt, voiceNatsumeSovits, voiceNeneRef, voiceNenePrompt,
  voiceNatsumeRef, voiceNatsumePrompt, autoStartVoice, savingAutoStartVoice, overviewFeedback, imageProvider,
  pendingAutoStartVoice, autoStartVoiceIssue, canSaveAutoStartVoice,
  opBusy, operation, ollamaMeta, voiceConfiguredCount, canRecheckStatus, recheckStatus } = status
const canReleaseLlama = computed(() => canSubmitService.value && llamaManaged.value)
const neneVoiceSchema = voiceProfileFieldSchema('nene')
const natsumeVoiceSchema = voiceProfileFieldSchema('natsume')
function voiceFields(fields: Record<'reference' | 'prompt' | 'lora' | 'gpt' | 'sovits', Ref<string>>) {
  const bindings = Object.entries(fields)
  return computed<UiFormValues>({
    get: () => Object.fromEntries(bindings.map(([key, field]) => [key, field.value])),
    set: values => {
      for (const [key, field] of bindings) {
        const value = values[key]
        if (typeof value === 'string' && value !== field.value) field.value = value
      }
    },
  })
}
const voiceNeneFields = voiceFields({ reference: voiceNeneRef, prompt: voiceNenePrompt,
  lora: voiceNeneLora, gpt: voiceNeneGpt, sovits: voiceNeneSovits })
const voiceNatsumeFields = voiceFields({ reference: voiceNatsumeRef, prompt: voiceNatsumePrompt,
  lora: voiceNatsumeLora, gpt: voiceNatsumeGpt, sovits: voiceNatsumeSovits })
const irodoriMode = computed(() => ttsEngine.value === IRODORI_ENGINE)
const virtualVoiceMode = computed(() => ['system', 'openai-tts', 'off'].includes(ttsEngine.value))
const localScriptVoiceMode = computed(() => ttsEngine.value === 'gpt-sovits')
const { serviceAction, switchMode, saveAutoStartVoice, saveConfig, savingConfig, configSaved, configIssue, configNotice, canCancelOperation, operationCancelling, cancelOperation, readExistingVoices, readingVoices } = actions
const startingService = computed(() => operation.value?.status === 'running' && operation.value.kind.endsWith('-start') ? operation.value.kind.slice(0, -6) : '')
function releaseLlama() {
  if (canReleaseLlama.value) void serviceAction('llama', 'stop')
}
function recovering(key: ControlService) {
  const service = selfHealing.value?.services?.[key === 'voice' ? 'tts' : key]
  return Boolean(service?.managed && service.restarting)
}

function confirmingStart(key: ControlService) {
  return key === 'comfy' && operation.value?.kind === 'comfy-start' && operation.value.status === 'completed'
    && !comfyOnline.value && !status.opDisconnected.value
}

function serviceState(key: ControlService, online: boolean) {
  if (startingService.value === key) return operationCancelling.value ? '取消中…' : '启动中…'
  if (!statusUsable.value) return statusError.value ? '状态待确认' : '检测中…'
  if (confirmingStart(key)) return '确认连接中…'
  if (key === 'voice' && virtualVoiceMode.value) {
    if (ttsEngine.value === 'off') return '已关闭'
    if (ttsEngine.value === 'openai-tts') return online ? '已配置' : '待配置'
    return online ? '可用' : '待检查'
  }
  if (online) return '已连接'
  if (recovering(key)) return '自动恢复中'
  if (key === 'llama') return llamaManaged.value ? '暂不可用' : '按需加载'
  if (key === 'comfy') return '未连接'
  if (key === 'voice' && localScriptVoiceMode.value && !scripts.value.voiceStart) return '待配置'
  return key === 'ollama' ? '未连接' : '未启动或未连接'
}
// The runtime launches ComfyUI directly and can only stop its own process.
const canStopComfy = computed(() => statusUsable.value && comfyOnline.value && comfyManaged.value)
const comfyDetail = computed(() => {
  const usage = imageProvider.value === 'comfy' ? 'Anima · Krea 2 · 视频' : '兼容引擎 · 视频'
  if (!statusUsable.value || !comfyOnline.value) return usage
  return usage + (comfyManaged.value ? ' · 受控' : ' · 手动接入，请在原启动窗口停止')
})
const SERVICE_STOP_LABELS: Record<string, string> = {
  comfy: 'ComfyUI 绘图服务',
  voice: '角色语音服务',
}

async function confirmServiceAction(service: ControlService, action: ControlServiceAction): Promise<void> {
  if (action !== 'stop') { serviceAction(service, action); return }
  const owner = runtimeResourceIdentity()
  const label = SERVICE_STOP_LABELS[service] || service
  const confirmed = await confirmAction({
    title: `停止${label}？`,
    message: '正在进行的任务将会中断。',
    confirmLabel: '停止服务',
    danger: true,
  })
  if (!confirmed) return
  if (service === 'comfy' && (!canStopComfy.value || owner !== runtimeResourceIdentity())) {
    recheckStatus()
    return
  }
  serviceAction(service, action)
}

const requestedService = computed(() => route.query.engine === 'video' || imageProvider.value === 'comfy' && ['anima', 'krea2'].includes(String(route.query.engine)) ? 'comfy' : '')
const requestedEngineLabel = computed(() => ({ anima: 'Anima 绘图', krea2: 'Krea 2 绘图', video: '故事短片' } as Record<string, string>)[String(route.query.engine)] || '当前创作')
const serviceCards = computed<Array<{ key: ControlService; name: string; icon: ArchiveIconName; online: boolean; detail: string }>>(() => [
  { key: 'llama', name: 'llama.cpp 本地聊天', icon: 'chat', online: llamaOnline.value, detail: llamaLabel.value || '按需加载' },
  { key: 'comfy', name: 'ComfyUI', icon: 'model', online: comfyOnline.value, detail: comfyDetail.value },
  {
    key: 'voice',
    name: `${activeVoiceEngine.value} 语音`,
    icon: 'sound',
    online: ttsOnline.value,
    detail: ttsEngine.value === 'system'
      ? '开箱即用 · 无需启动本地服务'
      : ttsEngine.value === 'openai-tts'
        ? (ttsOnline.value ? '云端接口已配置' : '待填写接口地址与模型')
        : ttsEngine.value === 'off'
          ? '已关闭语音朗读'
          : irodoriMode.value ? (ttsOnline.value ? 'Irodori 日语本机已连接' : '请在语音配置核对 Irodori 本机状态')
            : `${voiceConfiguredCount.value} / 2 声线已配置`,
  },
  { key: 'ollama', name: 'Ollama 本地对话', icon: 'chat', online: ollamaOnline.value, detail: ollamaOnline.value ? ollamaMeta.value : '按需加载' },
])
</script>
