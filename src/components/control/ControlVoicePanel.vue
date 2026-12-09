<template>
  <div class="control-panel-stack voice-panel">
    <section class="panel-card voice-primary-card" aria-labelledby="voice-mode-heading">
      <header class="voice-summary-head">
        <div class="voice-summary-title">
          <h2 id="voice-mode-heading" class="panel-heading">语音方式</h2>
          <span class="voice-active-chip" role="status">
            <ArchiveIcon :name="currentEngine === 'off' ? 'mute' : 'sound'" />
            {{ currentEngineLabel }}
          </span>
        </div>
        <button class="btn btn-quiet btn-sm" type="button" :disabled="setupLoading || saving" @click="refreshSetup">
          <ArchiveIcon name="refresh" />{{ setupLoading ? '检查中…' : '刷新' }}
        </button>
      </header>

      <p v-if="notice" class="voice-feedback" role="status">{{ notice }}</p>
      <p v-if="localError || setupError" class="voice-error" role="alert">{{ localError || setupError }}</p>

      <fieldset class="voice-mode-fieldset" :disabled="saving">
        <legend class="sr-only">选择语音方案</legend>
        <div class="voice-mode-grid">
          <label v-for="mode in voiceModes" :key="mode.id" class="voice-mode-card" :data-active="activeModeGroup === mode.id">
            <input
              class="sr-only"
              type="radio"
              name="voice-mode-group"
              :value="mode.id"
              :checked="shownSection === mode.id"
              :disabled="saving"
              @change="selectVoiceMode(mode.id)"
            />
            <div class="voice-mode-title">
              <ArchiveIcon :name="mode.icon" />
              <strong>{{ mode.title }}</strong>
              <span class="voice-badge" :data-live="activeModeGroup === mode.id">
                {{ activeModeGroup === mode.id ? '使用中' : mode.tag }}
              </span>
            </div>
            <span class="voice-mode-meta">{{ mode.meta }}</span>
          </label>
        </div>
      </fieldset>

      <!-- Inline quick strip for zero-config modes (system / off) -->
      <div v-if="shownSection === 'system'" class="voice-inline-strip" aria-label="系统朗读试听">
        <span v-if="!speechSupported" class="voice-warn-inline" role="status">未检测到系统语音合成接口，建议改用云端语音接口。</span>
        <div class="voice-action-row">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!speechSupported || systemPreviewBusy === 'nene'" @click="previewSystemCharacter('nene')">
            <ArchiveIcon name="nene" />试听宁宁
          </button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="!speechSupported || systemPreviewBusy === 'natsume'" @click="previewSystemCharacter('natsume')">
            <ArchiveIcon name="natsume" />试听夏目
          </button>
          <button v-if="currentEngine !== 'system'" class="btn btn-primary btn-sm" type="button" :disabled="saving" @click="applyEngine('system')">
            启用系统朗读
          </button>
        </div>
      </div>

      <div v-else-if="shownSection === 'off'" class="voice-inline-strip" aria-label="语音已关闭">
        <span class="voice-muted-inline">当前仅文字回复，不占用显存</span>
        <button class="btn btn-primary btn-sm" type="button" :disabled="saving" @click="applyEngine('system')">开启系统朗读</button>
      </div>
    </section>

    <section v-if="shownSection === 'openai-tts'" class="panel-card voice-detail-card" aria-label="云端语音接口设置">
      <div class="voice-card-head">
        <h3 class="panel-heading">云端接口 · /audio/speech</h3>
        <div class="voice-presets" role="group" aria-label="快速填入常用接口">
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('siliconflow')">硅基流动</button>
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('openai')">OpenAI</button>
          <button class="btn btn-quiet btn-sm" type="button" @click="applyApiPreset('custom')">清空</button>
        </div>
      </div>

      <form class="voice-form" @submit.prevent="saveOpenAiTts">
        <div class="voice-form-grid">
          <div class="voice-field">
            <label :for="ids.baseUrl">Base URL</label>
            <input :id="ids.baseUrl" v-model.trim="apiBaseUrl" class="input input-mono" type="url" placeholder="https://api.siliconflow.cn/v1" spellcheck="false" required />
          </div>
          <div class="voice-field">
            <label :for="ids.model">模型名称</label>
            <input :id="ids.model" v-model.trim="apiModel" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B" spellcheck="false" required />
          </div>
          <div class="voice-field voice-field-span">
            <label :for="ids.apiKey">API Key</label>
            <div class="voice-key-row">
              <input :id="ids.apiKey" v-model.trim="apiKey" class="input input-mono" :type="showApiKey ? 'text' : 'password'"
                :placeholder="hasSavedApiKey && !clearApiKey ? '已安全保存（留空沿用）' : 'Bearer 密钥（本机网关可留空）'"
                autocomplete="off" spellcheck="false" />
              <button class="btn btn-quiet btn-sm" type="button" :aria-pressed="showApiKey" @click="showApiKey = !showApiKey">{{ showApiKey ? '隐藏' : '显示' }}</button>
            </div>
            <label v-if="hasSavedApiKey" class="voice-inline-check">
              <input v-model="clearApiKey" type="checkbox" /><span>清除已保存密钥</span>
            </label>
          </div>
          <div class="voice-field">
            <label :for="ids.voiceNene">绫地宁宁 · Voice ID</label>
            <input :id="ids.voiceNene" v-model.trim="apiVoiceNene" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B:anna" spellcheck="false" />
          </div>
          <div class="voice-field">
            <label :for="ids.voiceNatsume">四季夏目 · Voice ID</label>
            <input :id="ids.voiceNatsume" v-model.trim="apiVoiceNatsume" class="input input-mono" type="text" placeholder="FunAudioLLM/CosyVoice2-0.5B:bella" spellcheck="false" />
          </div>
          <div class="voice-field">
            <label :for="ids.defaultVoice">默认备用音色</label>
            <input :id="ids.defaultVoice" v-model.trim="apiDefaultVoice" class="input input-mono" type="text" placeholder="alloy" spellcheck="false" />
          </div>
          <fieldset class="voice-field voice-fieldset">
            <legend class="voice-legend">音频格式</legend>
            <div class="studio-segments studio-segments--compact voice-format-segments" role="radiogroup" aria-label="音频格式">
              <AnimatedSelection target="[aria-checked='true']" />
              <button
                v-for="fmt in audioFormatOptions"
                :key="fmt.value"
                type="button"
                role="radio"
                :tabindex="apiFormat === fmt.value ? 0 : -1"
                :aria-checked="apiFormat === fmt.value"
                @click="apiFormat = fmt.value"
              >{{ fmt.label }}</button>
            </div>
          </fieldset>
        </div>

        <div class="voice-action-row">
          <button class="btn btn-primary btn-sm" type="submit" :disabled="saving || apiTesting">
            {{ saving ? '保存中…' : '保存并生效' }}
          </button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="saving || apiTesting" @click="testOpenAiTts">
            {{ apiTesting ? '试听中…' : '试听接口' }}
          </button>
        </div>
      </form>

      <div v-if="testAudioUrl" class="voice-preview-player">
        <span class="setup-label">试听回放</span>
        <StudioMediaPlayer kind="audio" :src="testAudioUrl" label="语音接口试听回放" />
      </div>
    </section>

    <section v-else-if="shownSection === 'local'" class="panel-card voice-detail-card" aria-label="本机角色语音设置">
      <div class="voice-card-head">
        <h3 class="panel-heading">本机角色语音</h3>
        <button v-if="currentEngine !== localEngine" class="btn btn-quiet btn-sm" type="button" :disabled="saving" @click="applyEngine(localEngine)">
          直接切到{{ localEngineLabel }}
        </button>
      </div>

      <div class="voice-form-grid">
        <fieldset class="voice-field voice-fieldset voice-field-span">
          <legend class="voice-legend">本机引擎</legend>
          <div class="studio-segments studio-segments--compact voice-engine-segments" role="radiogroup" aria-label="本机引擎类型">
            <AnimatedSelection target="[aria-checked='true']" />
            <button
              v-for="opt in localEngineOptions"
              :key="opt.value"
              type="button"
              role="radio"
              :tabindex="localEngine === opt.value ? 0 : -1"
              :aria-checked="localEngine === opt.value"
              @click="localEngine = opt.value"
            >{{ opt.label }}</button>
          </div>
        </fieldset>

        <div class="voice-field">
          <label :for="ids.targetChar">归属角色</label>
          <StudioSelect
            :id="ids.targetChar"
            v-model="packTargetChar"
            label="目录归属角色"
            :groups="packTargetGroups"
            searchable
            search-placeholder="搜索角色名或角色 ID…"
            empty-text="没有找到匹配的角色"
          />
        </div>

        <div class="voice-field">
          <label :for="ids.packPath">语音包目录（.ckpt / .pth / 参考音频）</label>
          <div class="voice-key-row">
            <input :id="ids.packPath" v-model.trim="packFolderPath" class="input input-mono" type="text" placeholder="选择包含权重与参考音频的目录" spellcheck="false" />
            <button v-if="desktop" class="btn btn-ghost btn-sm" type="button" :disabled="packBusy || saving" @click="pickPackFolder">
              <ArchiveIcon name="folder" />选择
            </button>
          </div>
        </div>
      </div>

      <div class="voice-action-row">
        <button class="btn btn-primary btn-sm" type="button" :disabled="packBusy || saving" @click="scanOrApplyPack(true)">
          {{ packBusy || saving ? '处理中…' : '导入并启用' }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="packBusy || saving" @click="scanOrApplyPack(false)">
          {{ packBusy ? '扫描中…' : '预览目录文件' }}
        </button>
      </div>

      <div v-if="packPreview" class="voice-pack-preview" role="status">
        <strong>已识别 {{ packPreview.detectedFiles.length }} 个文件</strong>
        <ul>
          <li v-for="file in packPreview.detectedFiles" :key="file"><code>{{ file }}</code></li>
        </ul>
        <p v-for="warn in packPreview.warnings" :key="warn" class="voice-warn">{{ warn }}</p>
        <div v-if="packPreview.warnings.length" class="voice-field voice-prompt-override">
          <label :for="ids.packPrompt">参考音频台词（包内无 .txt 时补填）</label>
          <input :id="ids.packPrompt" v-model.trim="packPromptOverride" class="input" type="text" placeholder="填入参考音频对应的原台词" spellcheck="false" />
        </div>
      </div>

      <div v-if="pythonExtensionNeeded && pythonExtension" class="voice-env-guide" role="status">
        <div class="voice-env-guide-copy">
          <strong>{{ pythonExtension.state === 'invalid' ? 'Python 扩展文件不完整或版本不符' : '缺少 Python 扩展（本机语音与翻译脚本）' }}</strong>
          <p>{{ pythonExtension.state === 'invalid' ? '请重新下载并解压对应版本的扩展到下方目录，然后重启绘遇。' : '下载扩展并解压到下方目录，然后重启绘遇。' }}</p>
          <code class="voice-env-path">{{ pythonExtension.directory }}</code>
        </div>
        <a class="btn btn-primary btn-sm" :href="pythonExtension.downloadUrl" target="_blank" rel="noopener noreferrer">下载扩展 {{ pythonExtension.version }}</a>
      </div>

      <div v-if="missingRuntimeItems.length" class="voice-env-guide" role="status">
        <div class="voice-env-guide-copy">
          <strong>当前引擎（{{ localEngineLabel }}）缺少运行环境</strong>
          <p>请确认以下组件位于工作区目录内（若暂不部署本机语音，可切回上方「系统朗读」或「云端接口」）：</p>
          <ul class="voice-env-missing-list">
            <li v-for="item in missingRuntimeItems" :key="item"><code>{{ item }}</code></li>
          </ul>
          <code v-if="setupStatus?.workspacePath" class="voice-env-path">{{ setupStatus.workspacePath }}</code>
        </div>
      </div>

      <details class="voice-diagnostics">
        <StudioDisclosureSummary>
          <span>声线与环境状态</span>
          <span class="voice-summary-meta">{{ readyProfileCount }} / {{ profileEntries.length }} 就绪</span>
        </StudioDisclosureSummary>
        <div class="voice-diag-body" data-disclosure-content>
          <ul v-if="profileEntries.length" class="voice-check-list">
            <li v-for="entry in profileEntries" :key="entry.id" class="voice-profile-row">
              <div class="voice-profile-main">
                <ArchiveIcon :name="entry.ready ? 'success' : entry.configured ? 'warning' : 'info'" />
                <span>
                  <strong>{{ entry.displayName }}</strong>
                  <code class="voice-profile-id">{{ entry.id }}</code>
                  <span v-if="entry.catalogId" class="voice-profile-meta"> · {{ entry.catalogId }}</span>
                </span>
              </div>
              <div class="voice-profile-end">
                <span class="voice-status-tag" :data-ok="entry.ready">{{ entry.ready ? '就绪' : entry.configured ? '缺文件' : '未配置' }}</span>
                <button
                  v-if="!entry.builtin"
                  class="btn btn-quiet btn-sm"
                  type="button"
                  :disabled="removingProfileId === entry.id || saving"
                  @click="removeVoiceProfile(entry.id)"
                >{{ removingProfileId === entry.id ? '移除中…' : '移除' }}</button>
              </div>
            </li>
          </ul>
          <div v-if="envChecks.length" class="voice-env-grid">
            <div v-for="item in envChecks" :key="item.label" class="voice-env-item">
              <span class="voice-env-name">{{ item.label }}</span>
              <span class="voice-status-tag" :data-ok="item.ok">{{ item.ok ? '就绪' : item.optional ? '可选' : '缺失' }}</span>
            </div>
          </div>
        </div>
      </details>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import ArchiveIcon, { type ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioMediaPlayer from '@/components/ui/StudioMediaPlayer.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { useVoiceConfigPanel } from '@/composables/useVoiceConfigPanel'

const {
  setupStatus, setupLoading, setupError, notice, localError, saving,
  currentEngine, currentEngineLabel, activeModeGroup, localEngine, speechSupported, systemPreviewBusy,
  apiBaseUrl, apiKey, showApiKey, clearApiKey, apiModel, apiVoiceNene, apiVoiceNatsume, apiDefaultVoice,
  apiFormat, hasSavedApiKey, apiTesting, testAudioUrl, desktop,
  packFolderPath, packTargetChar, packTargetGroups, packPromptOverride, packBusy, packPreview,
  profileEntries, removingProfileId,
  refreshSetup, applyEngine, previewSystemCharacter, applyApiPreset, saveOpenAiTts, testOpenAiTts,
  pickPackFolder, scanOrApplyPack, removeVoiceProfile,
} = useVoiceConfigPanel()

type VoiceModeId = 'system' | 'openai-tts' | 'local' | 'off'
const voiceModes: readonly { id: VoiceModeId; icon: ArchiveIconName; title: string; tag: string; meta: string }[] = [
  { id: 'system', icon: 'sound', title: '系统朗读', tag: '默认', meta: '本机 · 零显存' },
  { id: 'openai-tts', icon: 'spark', title: '云端接口', tag: 'OpenAI 兼容', meta: '硅基流动 · 零显存' },
  { id: 'local', icon: 'folder', title: '本机语音包', tag: '专属声线', meta: 'GPT-SoVITS · VoxCPM2' },
  { id: 'off', icon: 'mute', title: '关闭语音', tag: '纯文字', meta: '仅文字回复' },
]

const audioFormatOptions = [
  { value: 'mp3', label: 'MP3' },
  { value: 'wav', label: 'WAV' },
  { value: 'opus', label: 'Opus' },
  { value: 'aac', label: 'AAC' },
] as const

const localEngineOptions = [
  { value: 'gpt-sovits-native', label: 'GPT-SoVITS 本机' },
  { value: 'gpt-sovits', label: 'GPT-SoVITS 外部' },
  { value: 'voxcpm2', label: 'VoxCPM2' },
] as const

const localEngineLabel = computed(() =>
  localEngineOptions.find(opt => opt.value === localEngine.value)?.label ?? localEngine.value,
)

const selectedView = ref<VoiceModeId>(activeModeGroup.value)
watch(activeModeGroup, value => { selectedView.value = value }, { immediate: true })
const shownSection = computed(() => selectedView.value)

function selectVoiceMode(id: VoiceModeId) {
  selectedView.value = id
  if (id === 'system' || id === 'off') void applyEngine(id)
}

const readyProfileCount = computed(() => profileEntries.value.filter(entry => entry.ready).length)
const pythonExtension = computed(() => setupStatus.value?.pythonExtension ?? null)
const pythonExtensionNeeded = computed(() => {
  const ext = pythonExtension.value
  if (!ext || ext.state === 'ready') return false
  const checks = setupStatus.value?.checks
  if (!checks) return true
  if (localEngine.value === 'gpt-sovits-native') return !checks.nativeScript || !checks.translationScript
  if (localEngine.value === 'voxcpm2') return !checks.voxcpmScript || !checks.translationScript
  return !checks.voiceScript || !checks.translationScript
})
const missingRuntimeItems = computed(() => {
  const checks = setupStatus.value?.checks
  if (!checks) return []
  const missing: string[] = []
  if (localEngine.value === 'voxcpm2') {
    if (checks.voxcpmEnv === false) missing.push('VoxCPM-env/Scripts/python.exe')
    if (!checks.voxcpmDir) missing.push('VoxCPM/')
    if (checks.voxcpmBaseModel === false) missing.push('Voice/models/pretrained/VoxCPM2/model.safetensors')
  } else {
    if (!checks.gptSovitsEnv) missing.push('GPT-SoVITS-env/python.exe')
    if (!checks.gptSovitsDir) missing.push('GPT-SoVITS/')
    if (!checks.ttsInferConfig) missing.push('Voice/config/tts_infer.yaml')
  }
  return missing
})
const envChecks = computed(() => {
  const checks = setupStatus.value?.checks
  if (!checks) return []
  const items = [
    { label: 'GPT-SoVITS Python', ok: checks.gptSovitsEnv, optional: false },
    { label: 'GPT-SoVITS 目录', ok: checks.gptSovitsDir, optional: false },
    { label: 'tts_infer.yaml', ok: checks.ttsInferConfig, optional: false },
    { label: '本机语音脚本', ok: checks.nativeScript ?? false, optional: localEngine.value !== 'gpt-sovits-native' },
    { label: '翻译脚本', ok: checks.translationScript, optional: false },
    { label: 'VoxCPM 目录', ok: checks.voxcpmDir, optional: localEngine.value !== 'voxcpm2' },
    { label: 'VoxCPM Python', ok: checks.voxcpmEnv ?? false, optional: localEngine.value !== 'voxcpm2' },
    { label: 'VoxCPM2 基座模型', ok: checks.voxcpmBaseModel ?? false, optional: localEngine.value !== 'voxcpm2' },
    { label: 'VoxCPM 脚本', ok: checks.voxcpmScript ?? false, optional: localEngine.value !== 'voxcpm2' },
  ]
  if (pythonExtension.value) {
    items.unshift({ label: 'Python 扩展', ok: pythonExtension.value.state === 'ready', optional: false })
  }
  return items
})

const ids = {
  baseUrl: useId(),
  model: useId(),
  apiKey: useId(),
  voiceNene: useId(),
  voiceNatsume: useId(),
  defaultVoice: useId(),
  targetChar: useId(),
  packPath: useId(),
  packPrompt: useId(),
}
</script>

<style scoped>
.voice-panel { container-type: inline-size; }
.voice-primary-card { display: grid; gap: var(--s-4); }
.voice-summary-head, .voice-card-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3); }
.voice-summary-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.voice-summary-title .panel-heading, .voice-card-head .panel-heading { margin: 0; }
.voice-active-chip {
  display: inline-flex; align-items: center; gap: var(--s-1);
  padding: 2px var(--s-2); border-radius: var(--r-pill);
  border: 1px solid var(--border-strong); background: var(--bg-elevated);
  color: var(--text-primary); font-size: var(--fs-label-xs); font-weight: 500;
}
.voice-active-chip .archive-icon { width: 14px; height: 14px; }
.voice-feedback { margin: 0; color: var(--success-text); font-size: var(--fs-label-sm); }
.voice-error, .voice-warn { margin: 0; color: var(--danger-text); font-size: var(--fs-label-sm); }
.voice-mode-fieldset, .voice-fieldset { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.voice-mode-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--s-2); }
.voice-mode-card {
  display: grid; gap: var(--s-1); padding: var(--s-3);
  border: 1px solid var(--border-soft); border-radius: var(--r-md);
  background: var(--bg-base); cursor: pointer; min-inline-size: 0;
}
.voice-mode-card:has(> input:checked) {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-sm);
}
.voice-mode-card:has(> input:focus-visible) { box-shadow: var(--focus-shadow); }
.voice-mode-card:has(> input:disabled) { color: var(--text-disabled); cursor: not-allowed; }
.voice-mode-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-1); font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-mode-title .archive-icon { width: 16px; height: 16px; color: var(--accent); flex-shrink: 0; }
.voice-mode-meta { color: var(--text-secondary); font-size: var(--fs-label-xs); line-height: var(--lh-tight); }
.voice-badge {
  margin-inline-start: auto; padding: 1px var(--s-2);
  border-radius: var(--r-pill); border: 1px solid var(--border-soft);
  background: var(--bg-surface); color: var(--text-secondary); font-size: var(--fs-label-xs);
}
.voice-badge[data-live='true'] { color: var(--success-text); border-color: var(--border-strong); }
.voice-inline-strip {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  padding-top: var(--s-3); border-top: 1px solid var(--border-soft);
}
.voice-muted-inline { color: var(--text-secondary); font-size: var(--fs-label-sm); }
.voice-warn-inline { color: var(--danger-text); font-size: var(--fs-label-sm); }
.voice-detail-card { display: grid; gap: var(--s-4); }
.voice-presets { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.voice-form { display: grid; gap: var(--s-4); }
.voice-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-4); }
.voice-field { display: grid; gap: var(--s-2); min-inline-size: 0; align-content: start; }
.voice-field-span { grid-column: 1 / -1; }
.voice-field label, .voice-legend { padding: 0; font-size: var(--fs-label-xs); font-weight: 600; color: var(--text-secondary); }
.voice-panel .voice-format-segments.studio-segments[role] { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.voice-panel .voice-engine-segments.studio-segments[role] { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.voice-key-row { display: flex; gap: var(--s-2); align-items: center; }
.voice-key-row .input { flex: 1; min-inline-size: 0; }
.voice-inline-check { display: inline-flex; align-items: center; gap: var(--s-2); color: var(--text-secondary); font-size: var(--fs-label-xs); }
.voice-action-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
.voice-preview-player { display: grid; gap: var(--s-2); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-base); }
.voice-preview-player audio { width: 100%; }
.voice-pack-preview { padding: var(--s-3); border-radius: var(--r-md); background: var(--bg-base); border: 1px solid var(--border-soft); font-size: var(--fs-label-sm); }
.voice-pack-preview ul, .voice-check-list { margin: var(--s-2) 0 0; padding: 0; list-style: none; display: grid; gap: var(--s-2); }
.voice-check-list li { display: flex; align-items: center; gap: var(--s-2); color: var(--text-secondary); font-size: var(--fs-label-sm); }
.voice-check-list .archive-icon { width: 16px; height: 16px; flex-shrink: 0; }
.voice-diagnostics { border-top: 1px solid var(--border-soft); padding-top: var(--s-2); }
.voice-summary-meta {
  margin-inline-start: auto;
  font-size: var(--fs-label-xs); font-weight: 400; color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.voice-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.voice-diag-body { display: grid; gap: var(--s-3); padding-top: var(--s-3); }
.voice-prompt-override { margin-top: var(--s-3); }
.voice-profile-row { justify-content: space-between; gap: var(--s-3); }
.voice-profile-main { display: flex; align-items: center; gap: var(--s-2); min-inline-size: 0; }
.voice-profile-end { display: flex; align-items: center; gap: var(--s-2); flex-shrink: 0; }
.voice-profile-id { margin-left: var(--s-1); padding: 1px var(--s-2); border-radius: var(--r-sm); background: var(--bg-elevated); font-size: var(--fs-label-xs); }
.voice-profile-meta { color: var(--text-tertiary); font-size: var(--fs-label-xs); }
.voice-env-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--s-2); }
.voice-env-item {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-2);
  padding: var(--s-2) var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-soft); background: var(--bg-elevated);
  font-size: var(--fs-label-xs); min-inline-size: 0;
}
.voice-env-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.voice-status-tag { font-size: var(--fs-label-xs); color: var(--text-secondary); flex-shrink: 0; }
.voice-status-tag[data-ok='true'] { color: var(--success-text); }
.voice-env-guide {
  display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: var(--s-3);
  padding: var(--s-3) var(--s-4); border-radius: var(--r-md);
  border: 1px solid var(--border-strong); background: var(--bg-base);
}
.voice-env-guide-copy { display: grid; gap: var(--s-1); min-inline-size: 0; flex: 1; }
.voice-env-guide-copy strong { font-size: var(--fs-label-sm); color: var(--text-primary); }
.voice-env-guide-copy p { margin: 0; font-size: var(--fs-label-xs); color: var(--text-secondary); line-height: 1.6; }
.voice-env-path {
  display: inline-block; max-width: 100%; overflow-x: auto;
  padding: 2px var(--s-2); border-radius: var(--r-sm);
  background: var(--bg-elevated); font-size: var(--fs-label-xs);
}
.voice-env-missing-list {
  margin: var(--s-1) 0; padding-left: var(--s-4);
  display: grid; gap: 2px; font-size: var(--fs-label-xs); color: var(--text-secondary);
}
@media (hover: hover) and (pointer: fine) {
  .voice-mode-card:hover:not(:has(> input:disabled)) { border-color: var(--border-strong); }
}
@container (max-width: 720px) {
  .voice-mode-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 560px) {
  .voice-form-grid, .voice-env-grid,
  .voice-panel .voice-engine-segments.studio-segments[role] { grid-template-columns: minmax(0, 1fr); }
  .voice-mode-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
