<script setup lang="ts">
import { computed, useId, watch } from 'vue'
import GenerationSizePicker from './GenerationSizePicker.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { NativeDrawing } from '@/composables/prompt/useNativeDrawing'
import { useDrawingNavigation } from '@/composables/prompt/promptPanelBindings'
import { useRoute, useRouter } from 'vue-router'
import {
  counterpartModelId, isSdCppModelId, nativeRunnerMode, setNativeRunnerMode,
  stripSdCppLabelSuffix, syncNativeRunnerModeFromModel, type NativeRunnerMode,
} from '@/storage/nativeRunnerMode'

const props = defineProps<{ drawing: NativeDrawing; busy: boolean }>()
const emit = defineEmits<{ sizeTouched: [] }>()
const state = computed(() => props.drawing.session.value)
const navigation = useDrawingNavigation(), route = useRoute(), router = useRouter()
const uid = useId()
const idOf = (field: string) => `${uid}-${field}`

const isMoss = computed(() => props.drawing.mode.value === 'moss')
const hasDualRunnerModes = computed(() => isMoss.value
  && Boolean(state.value?.modelOptions.some(option => isSdCppModelId(option.value)))
  && Boolean(state.value?.modelOptions.some(option => !isSdCppModelId(option.value))))
const visibleModelOptions = computed(() => {
  const options = state.value?.modelOptions ?? []
  const statusList = state.value?.models.value ?? []
  const isAvailable = (id: string) => statusList.find(item => item.id === id)?.available !== false
  const filtered = !hasDualRunnerModes.value
    ? [...options]
    : options
      .filter(option => isSdCppModelId(option.value) === (nativeRunnerMode.value === 'sdcpp'))
      .map(option => ({
        ...option,
        label: nativeRunnerMode.value === 'sdcpp' ? stripSdCppLabelSuffix(option.label) : option.label,
      }))
  return filtered.sort((a, b) => Number(!isAvailable(a.value)) - Number(!isAvailable(b.value)))
})
function reconcileMossRunnerModel(mode: NativeRunnerMode) {
  const currentState = state.value
  if (!hasDualRunnerModes.value || !currentState || props.drawing.locked.value) return
  const candidates = currentState.modelOptions.map(option => ({
    id: option.value,
    available: currentState.models.value.find(item => item.id === option.value)?.available,
  }))
  const next = counterpartModelId(currentState.form.modelId, candidates, mode)
  if (next && next !== currentState.form.modelId) currentState.form.modelId = next
}
function chooseRunnerMode(mode: NativeRunnerMode) {
  if (props.drawing.locked.value || nativeRunnerMode.value === mode) return
  setNativeRunnerMode(mode)
  reconcileMossRunnerModel(mode)
}
watch([hasDualRunnerModes, nativeRunnerMode, () => state.value?.ready.value], ([dual]) => {
  if (!dual || !state.value) return
  syncNativeRunnerModeFromModel(state.value.form.modelId, false)
  reconcileMossRunnerModel(nativeRunnerMode.value)
}, { immediate: true })

interface SegmentOption<T extends string> {
  value: T
  label: string
  sub?: string
  tip: string
  disabled?: boolean
}

const mossSamplerOptions = computed<SegmentOption<'euler' | 'res-multistep' | 'er-sde'>[]>(() => {
  const zeroPython = Boolean(state.value?.selected.value?.zeroPython)
  const options: SegmentOption<'euler' | 'res-multistep' | 'er-sde'>[] = [
    { value: 'euler', label: 'Euler', sub: '标准 50 步', tip: '标准 50 步推荐起步；切换时自动记住各配方已调参数' },
  ]
  if (zeroPython) {
    options.push({
      value: 'res-multistep',
      label: 'RES-2M',
      sub: '甜点 20 步',
      tip: '二阶多步流匹配 20 步（配 Spectrum + 协同加速）：768p 约 4 秒、1536p 约 10.7 秒，画质锐利',
    })
  }
  options.push({
    value: 'er-sde',
    label: 'ER-SDE',
    sub: '预览 25 步',
    tip: '预览 25 步推荐起步；切换时自动记住各配方已调参数',
    disabled: !state.value?.selected.value?.mossErSde,
  })
  return options
})

const mossAccelerationOptions = computed<SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[]>(() => {
  const base: SegmentOption<'off' | 'spectrum' | 'spectrum-adaptive'>[] = [
    { value: 'off', label: '完整', sub: '无预测', tip: '每一步都完整计算，画质完全忠实原始轨迹' },
    { value: 'spectrum', label: 'Spectrum', sub: '提速', tip: '用前几步结果预测后续步骤，显著提速，局部细节可能微调', disabled: !state.value?.selected.value?.mossSpectrum },
  ]
  if (!state.value?.selected.value?.zeroPython) {
    base.push({ value: 'spectrum-adaptive', label: '自适应', sub: '实验', tip: '绘制中抽查局部偏差，偏差较大时自动增加完整计算', disabled: !state.value?.selected.value?.mossAdaptiveSpectrum })
  }
  return base
})

const mossWeightOptions = computed<SegmentOption<'auto' | 'fp16' | 'int8'>[]>(() => {
  const int8Ready = Boolean(state.value?.selected.value?.mossInt8Ready)
  const fp16Ready = Boolean(state.value?.selected.value?.mossFp16Ready)
  return [
    { value: 'auto', label: '自动', sub: int8Ready ? 'INT8' : 'FP16', tip: int8Ready ? '已导入作者 INT8，自动优先使用' : '尚未导入 INT8，自动使用 FP16' },
    { value: 'fp16', label: 'FP16', sub: '原始', tip: '作者 FP16 主模型权重；切换后需重新准备', disabled: !fp16Ready },
    { value: 'int8', label: 'INT8', sub: '省显存', tip: '作者 INT8 主模型权重，显存占用更低；切换后需重新准备', disabled: !int8Ready },
  ]
})

const mossTextOptions = computed<SegmentOption<'auto' | 'bf16' | 'fp8' | 'int8'>[]>(() => {
  const s = state.value?.selected.value
  return [
    { value: 'auto', label: '自动', sub: s?.mossTextInt8Ready ? 'INT8' : 'BF16', tip: '自动选择最省显存的可用文本编码精度' },
    { value: 'bf16', label: 'BF16', sub: '原始', tip: '原始文本编码精度，切换后会重新准备模型', disabled: s?.mossTextBf16Ready === false },
    { value: 'fp8', label: 'FP8', sub: '实验', tip: '降低文本编码器显存占用，可能微调画面细节', disabled: !s?.mossFp8 },
    { value: 'int8', label: 'INT8', sub: '省显存', tip: '使用独立量化文本编码器，切换后会重新准备模型', disabled: !s?.mossTextInt8Ready },
  ]
})

const readinessState = computed<'ready' | 'error' | 'unavailable'>(() => {
  if (state.value?.statusError.value) return 'error'
  return state.value?.selected.value?.available ? 'ready' : 'unavailable'
})

const mossSpeedSummary = computed(() => {
  if (!state.value) return ''
  if (state.value.turbo.value) return 'Turbo · 8 步'
  if (!isMoss.value) return `${state.value.form.steps} 步 · CFG ${state.value.form.cfg}`
  const acc = state.value.form.mossAcceleration === 'off' ? '完整计算' : state.value.form.mossAcceleration === 'spectrum-adaptive' ? '自适应加速' : 'Spectrum'
  return `${acc} · ${state.value.form.steps} 步`
})

function onRadioKeydown<T extends string>(event: KeyboardEvent, options: SegmentOption<T>[], current: T, apply: (value: T) => void) {
  if (props.drawing.locked.value) return
  const enabled = options.filter(option => !option.disabled)
  if (enabled.length < 2) return
  const index = enabled.findIndex(option => option.value === current)
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1 + enabled.length) % enabled.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + enabled.length) % enabled.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = enabled.length - 1
  if (nextIndex < 0) return
  event.preventDefault()
  const next = enabled[nextIndex]
  if (!next) return
  apply(next.value)
  const group = event.currentTarget as HTMLElement | null
  group?.querySelector<HTMLButtonElement>(`button[data-value="${next.value}"]`)?.focus()
}

function setSize(value: string) {
  props.drawing.setSize(value)
  emit('sizeTouched')
}
function editOriginal() {
  if (state.value?.task.value) void router.push({ path: '/prompt-builder', query: { ...route.query, editor: 'qwen', job: state.value.task.value.taskId } })
  else void navigation.editImage(state.value?.sourceUrl.value || '')
}
</script>

<template>
  <div class="native-drawing-controls">
    <template v-if="state">
      <div class="native-field">
        <div class="native-model-header">
          <label :for="idOf('model')">基础模型</label>
          <div v-if="hasDualRunnerModes" class="studio-segments studio-segments--compact native-runner-toggle" role="group" aria-label="模型运行核心">
            <AnimatedSelection />
            <button type="button" :aria-pressed="nativeRunnerMode === 'sdcpp'" :disabled="drawing.locked.value" @click="chooseRunnerMode('sdcpp')">sd.cpp</button>
            <button type="button" :aria-pressed="nativeRunnerMode === 'python'" :disabled="drawing.locked.value" @click="chooseRunnerMode('python')">Python</button>
          </div>
        </div>
        <StudioSelect :id="idOf('model')" v-model="state.form.modelId" label="基础模型" size="sm" :options="visibleModelOptions" :disabled="drawing.locked.value" />
      </div>

      <section class="native-readiness" :data-state="readinessState" aria-label="模型准备状态">
        <div class="native-readiness-head">
          <span class="native-status-pill" :data-state="readinessState">
            <span class="native-status-dot" aria-hidden="true"></span>
            {{ readinessState === 'ready' ? '已就绪' : readinessState === 'error' ? '检查异常' : '未就绪' }}
          </span>
          <span v-if="readinessState === 'ready'" class="native-speed-tag">{{ mossSpeedSummary }}</span>
          <div class="native-readiness-actions">
            <RouterLink v-if="!state.selected.value?.available" class="btn btn-ghost btn-sm" :to="{ path: '/control', query: { engine: 'native', model: state.form.modelId } }">准备模型</RouterLink>
            <StudioTooltip content="重新检查模型状态" anchor>
              <button class="btn btn-quiet btn-icon btn-sm" type="button" aria-label="重新检查模型状态" :disabled="state.checking.value || busy" @click="state.refresh()"><ArchiveIcon name="refresh" /></button>
            </StudioTooltip>
          </div>
        </div>
        <p v-if="state.statusError.value || state.selected.value?.unavailableReason" class="native-readiness-note">{{ state.statusError.value || state.selected.value?.unavailableReason }}</p>
      </section>

      <GenerationSizePicker :engine="drawing.mode.value || ''" :size="drawing.size.value" :anima-sizes="drawing.sizes.value" :busy="drawing.locked.value" @update:size="setSize" />

      <div v-if="isMoss && !state.turbo.value" class="native-moss-quick">
        <div class="native-segment-block">
          <span :id="idOf('sampler-label')" class="native-field-label">采样配方</span>
          <div class="native-segments studio-segments studio-segments--compact" :class="{ 'native-segments--3': mossSamplerOptions.length === 3 }" role="radiogroup" :aria-labelledby="idOf('sampler-label')" @keydown="onRadioKeydown($event, mossSamplerOptions, state.form.mossSampler, v => state?.selectMossSampler(v))">
            <AnimatedSelection target="button[aria-checked='true']" />
            <StudioTooltip v-for="option in mossSamplerOptions" :key="option.value" :content="option.tip" anchor>
              <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossSampler === option.value" :tabindex="state.form.mossSampler === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.selectMossSampler(option.value)">
                <span class="seg-main">{{ option.label }}</span>
                <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
              </button>
            </StudioTooltip>
          </div>
        </div>

        <div class="native-segment-block">
          <span :id="idOf('cache-label')" class="native-field-label">缓存加速</span>
          <div class="native-segments studio-segments studio-segments--compact" :class="{ 'native-segments--3': mossAccelerationOptions.length === 3 }" role="radiogroup" :aria-labelledby="idOf('cache-label')" @keydown="onRadioKeydown($event, mossAccelerationOptions, state.form.mossAcceleration, v => { if (state) state.form.mossAcceleration = v })">
            <AnimatedSelection target="button[aria-checked='true']" />
            <StudioTooltip v-for="option in mossAccelerationOptions" :key="option.value" :content="option.tip" anchor>
              <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossAcceleration === option.value" :tabindex="state.form.mossAcceleration === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossAcceleration = option.value">
                <span class="seg-main">{{ option.label }}</span>
                <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
              </button>
            </StudioTooltip>
          </div>
        </div>
      </div>

      <slot v-if="isMoss" name="style" />

      <section v-if="isMoss && state.result.value" class="native-upscale-card" aria-label="Remacri 结果放大">
        <div class="native-upscale-head">
          <strong>Remacri 放大</strong>
          <span class="native-micro-badge">{{ state.result.value.input.mossUpscaleScale ? `${state.result.value.input.mossUpscaleScale}× 副本` : !state.selected.value?.mossRemacri ? '缺少权重' : '保留原图' }}</span>
        </div>
        <div class="native-buttons">
          <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(1.5)">1.5× 放大</button>
          <button class="btn btn-quiet btn-sm" type="button" :disabled="!state.canUpscale.value" @click="state.upscaleResult(2)">2× 放大</button>
          <button v-if="typeof state.result.value.input.mossUpscaleSourceTaskId === 'string'" class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="router.push({ path: '/prompt-builder', query: { ...route.query, job: state.result.value.input.mossUpscaleSourceTaskId } })">查看原图</button>
        </div>
      </section>

      <div v-if="state.source.value || state.restoredInputMissing.value" class="native-buttons">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="editOriginal">继续编辑原图</button>
        <button class="btn btn-quiet btn-sm" type="button" :disabled="drawing.locked.value" @click="state.removeSource()">转为文生图</button>
      </div>

      <details class="inspector-route">
        <StudioDisclosureSummary>
          <span>高级调整</span>
          <span class="native-summary-meta">{{ state.turbo.value ? '8 步' : `${state.form.steps} 步 · CFG ${state.form.cfg}` }} · {{ state.randomSeed.value ? '随机' : '固定' }}</span>
        </StudioDisclosureSummary>
        <div class="native-advanced" data-disclosure-content>
          <div class="native-pair">
            <div class="native-field"><label :for="idOf('width')">宽度</label><input :id="idOf('width')" v-model.number="state.form.width" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
            <div class="native-field"><label :for="idOf('height')">高度</label><input :id="idOf('height')" v-model.number="state.form.height" class="input input-sm native-num" type="number" min="512" :max="state.maxSize" :step="state.alignment" :disabled="drawing.locked.value" :aria-describedby="idOf('size-help')" @input="emit('sizeTouched')" /></div>
          </div>
          <p :id="idOf('size-help')" class="native-micro-hint">512–{{ state.maxSize }} px · {{ state.alignment }} 倍数</p>

          <template v-if="!state.turbo.value">
            <div class="native-slider-field">
              <label :for="idOf('steps')">采样步数</label>
              <StudioSlider v-model="state.form.steps" :min="1" :max="100" :step="1" compact :show-value="false" aria-label="采样步数滑块" :disabled="drawing.locked.value" />
              <input :id="idOf('steps')" v-model.number="state.form.steps" class="input input-sm native-num" type="number" min="1" max="100" :disabled="drawing.locked.value" />
            </div>

            <div class="native-slider-field">
              <label :for="idOf('cfg')">CFG</label>
              <StudioSlider v-model="state.form.cfg" :min="isMoss ? 0 : 1.1" :max="20" :step="0.1" compact :show-value="false" aria-label="CFG 引导强度滑块" :disabled="drawing.locked.value" />
              <input :id="idOf('cfg')" v-model.number="state.form.cfg" class="input input-sm native-num" type="number" :min="isMoss ? 0 : 1.1" max="20" step="0.1" :disabled="drawing.locked.value" />
            </div>

            <div v-if="isMoss && state.form.mossAcceleration !== 'off'" class="native-slider-field">
              <StudioTooltip content="默认 0.5；0.25 更保守，1.0 更激进，预测越多细节变化越明显" anchor>
                <label :for="idOf('spectrum-flex')">预测强度</label>
              </StudioTooltip>
              <StudioSlider v-model="state.form.mossSpectrumFlexWindow" :min="0" :max="2" :step="0.05" compact :show-value="false" aria-label="Spectrum 加速强度滑块" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
              <input :id="idOf('spectrum-flex')" v-model.number="state.form.mossSpectrumFlexWindow" class="input input-sm native-num" type="number" min="0" max="2" step="0.05" :disabled="drawing.locked.value || !state.selected.value?.mossFlexWindow" />
            </div>

            <template v-if="isMoss && !state.selected.value?.zeroPython">
              <div class="native-segment-block">
                <span :id="idOf('weight-label')" class="native-field-label">主模型权重</span>
                <div class="native-segments native-segments--3 studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('weight-label')" @keydown="onRadioKeydown($event, mossWeightOptions, state.form.mossWeightPrecision, v => { if (state) state.form.mossWeightPrecision = v })">
                  <AnimatedSelection target="button[aria-checked='true']" />
                  <StudioTooltip v-for="option in mossWeightOptions" :key="option.value" :content="option.tip" anchor>
                    <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossWeightPrecision === option.value" :tabindex="state.form.mossWeightPrecision === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossWeightPrecision = option.value">
                      <span class="seg-main">{{ option.label }}</span>
                      <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
                    </button>
                  </StudioTooltip>
                </div>
              </div>

              <div class="native-segment-block">
                <span :id="idOf('text-label')" class="native-field-label">文本编码精度</span>
                <div class="native-segments native-segments--4 studio-segments studio-segments--compact" role="radiogroup" :aria-labelledby="idOf('text-label')" @keydown="onRadioKeydown($event, mossTextOptions, state.form.mossTextPrecision, v => { if (state) state.form.mossTextPrecision = v })">
                  <AnimatedSelection target="button[aria-checked='true']" />
                  <StudioTooltip v-for="option in mossTextOptions" :key="option.value" :content="option.tip" anchor>
                    <button type="button" role="radio" :data-value="option.value" :aria-checked="state.form.mossTextPrecision === option.value" :tabindex="state.form.mossTextPrecision === option.value ? 0 : -1" :disabled="drawing.locked.value || option.disabled" @click="state.form.mossTextPrecision = option.value">
                      <span class="seg-main">{{ option.label }}</span>
                      <small v-if="option.sub" class="seg-sub">{{ option.sub }}</small>
                    </button>
                  </StudioTooltip>
                </div>
              </div>

              <div class="native-switch-row">
                <ToggleSwitch v-model="state.form.mossCompile" :disabled="drawing.locked.value || !state.selected.value?.mossCompile && !state.form.mossCompile" label="编译推理内核">
                  <span>编译推理内核</span>
                </ToggleSwitch>
                <span class="native-micro-badge">首次较慢 · 后续复用</span>
              </div>
            </template>

            <div class="native-field">
              <label :for="idOf('negative')">模型负向描述</label>
              <textarea :id="idOf('negative')" v-model="state.form.negative" class="textarea" rows="3" maxlength="8000" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" autocapitalize="off" />
            </div>
          </template>
          <p v-else class="native-micro-hint">Turbo 固定 8 步 · CFG 1 · 无负向描述</p>

          <div class="native-switch-row">
            <ToggleSwitch v-model="state.randomSeed.value" :disabled="drawing.locked.value" label="每次随机种子">
              <span>每次随机种子</span>
            </ToggleSwitch>
          </div>
          <div v-if="!state.randomSeed.value" class="native-field">
            <label :for="idOf('seed')">固定种子</label>
            <input :id="idOf('seed')" v-model.number="state.form.seed" class="input input-sm native-num native-mono" type="number" min="0" max="2147483647" step="1" :disabled="drawing.locked.value" spellcheck="false" autocorrect="off" />
          </div>
          <div class="native-memory-bar">
            <span class="native-micro-hint">{{ isMoss ? '已按模型与采样配方自动记忆' : '已按当前模型自动记忆' }}</span>
            <button type="button" class="btn btn-quiet btn-sm" :disabled="drawing.locked.value" @click="state.resetModelDefaults()">
              <ArchiveIcon name="refresh" />恢复推荐
            </button>
          </div>
        </div>
      </details>

      <div class="native-feedback" aria-live="polite">
        <p v-if="!state.ready.value">{{ state.initializing.value ? '参数恢复中…' : state.error.value }}</p>
        <button v-if="!state.ready.value && !state.initializing.value" class="btn btn-ghost btn-sm" type="button" @click="drawing.initialize()">恢复参数</button>
        <template v-if="state.draftRecoveryNeeded.value">
          <p role="alert">{{ state.draftRecoveryError.value }}</p>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.recoverDraft()">重试恢复</button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="drawing.locked.value" @click="state.preserveAndSaveDraft()">保存当前参数</button>
        </template>
        <p v-if="state.notice.value">{{ state.notice.value }}</p>
        <p v-if="state.draftFailed.value" role="alert">{{ state.draftStatus.value }}</p>
        <button v-if="state.draftFailed.value" class="btn btn-ghost btn-sm" type="button" @click="state.persistDraft()">重试保存</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.native-drawing-controls,.native-field,.native-advanced,.native-feedback,.native-moss-quick,.native-segment-block { display:grid; gap:var(--s-3); min-width:0; }
.native-drawing-controls { container-type:inline-size; }
.native-field,.native-segment-block { gap:var(--s-2); }
.native-moss-quick { gap:var(--s-2); }
.native-field label,.native-field-label { font-size:var(--fs-label); color:var(--text-secondary); line-height:var(--lh-label); }
.native-model-header { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); min-width:0; }
.native-runner-toggle { flex:none; }
.native-runner-toggle button { padding:2px var(--s-2); font-size:var(--fs-label-xs); line-height:var(--lh-tight); }
.native-readiness { display:grid; gap:var(--s-2); padding-block:var(--s-2); border-block:1px solid var(--border-soft); }
.native-readiness-head { display:flex; align-items:center; gap:var(--s-2); flex-wrap:wrap; min-width:0; }
.native-status-pill { display:inline-flex; align-items:center; gap:var(--s-1); font-size:var(--fs-label-xs); font-weight:500; color:var(--text-secondary); }
.native-status-pill[data-state='ready'] { color:var(--success-text); }
.native-status-pill[data-state='unavailable'] { color:var(--warning-text); }
.native-status-pill[data-state='error'] { color:var(--danger-text); }
.native-status-dot { width:6px; height:6px; border-radius:var(--r-pill); background:currentColor; flex:none; }
.native-speed-tag,.native-micro-badge { display:inline-flex; align-items:center; padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-label); font-variant-numeric:tabular-nums; }
.native-readiness-actions { display:flex; align-items:center; gap:var(--s-1); margin-inline-start:auto; }
.native-readiness-note { margin:0; color:var(--text-secondary); font-size:var(--fs-label-xs); line-height:var(--lh-body); overflow-wrap:anywhere; }
.native-upscale-card { display:grid; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.native-upscale-head { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); font-size:var(--fs-label); color:var(--text-primary); }
.native-drawing-controls p { margin:0; color:var(--text-secondary); font-size:var(--fs-label); line-height:var(--lh-body); overflow-wrap:anywhere; }
.native-micro-hint { margin:0; color:var(--text-muted); font-size:var(--fs-label-xs); line-height:var(--lh-label); font-variant-numeric:tabular-nums; }
.native-buttons { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.native-pair { display:grid; grid-template-columns:1fr 1fr; gap:var(--s-3); }
.native-advanced { padding-top:var(--s-3); }
.native-summary-meta { margin-inline-start:auto; color:var(--text-muted); font-size:var(--fs-label-xs); font-weight:400; font-variant-numeric:tabular-nums; }
.native-summary-meta + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.native-slider-field { display:grid; grid-template-columns:minmax(4.5rem,max-content) minmax(48px,1fr) 4.25rem; align-items:center; gap:var(--s-2); min-width:0; }
.native-slider-field label { font-size:var(--fs-label); color:var(--text-secondary); line-height:var(--lh-label); }
.native-num { width:100%; min-width:0; font-variant-numeric:tabular-nums; }
.native-mono { font-family:var(--font-mono); }
.native-switch-row { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); }
.native-memory-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.native-segment-block .native-segments.studio-segments[role] { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); width:100%; }
.native-segment-block .native-segments--3.studio-segments[role] { grid-template-columns:repeat(3,minmax(0,1fr)); }
.native-segment-block .native-segments--4.studio-segments[role] { grid-template-columns:repeat(4,minmax(0,1fr)); }
.native-segments :deep(.studio-tooltip-anchor[data-anchor]) { display:flex; align-items:stretch; width:100%; min-width:0; }
.native-segments button { display:grid; justify-items:center; align-content:center; gap:1px; width:100%; min-width:0; padding:var(--s-1) var(--s-2); }
.native-segments--3 button { padding-inline:var(--s-1); }
.native-segments button:disabled { color:var(--text-disabled); }
.native-segments button:disabled .seg-sub { color:var(--text-disabled); }
.seg-main { font-size:var(--fs-label-sm); font-weight:500; line-height:var(--lh-tight); }
.seg-sub { font-size:var(--fs-label-xs); color:var(--text-muted); line-height:var(--lh-tight); }
.native-segments button[aria-checked='true'] .seg-sub { color:var(--text-secondary); }
@container (max-width:340px) {
  .native-segment-block .native-segments--4.studio-segments[role] { grid-template-columns:repeat(2,minmax(0,1fr)); }
}
@container (max-width:250px) {
  .native-slider-field { grid-template-columns:minmax(0,1fr) 4.25rem; }
  .native-slider-field .native-num { grid-column:2; grid-row:1; }
  .native-slider-field :deep(.studio-slider) { grid-column:1 / -1; grid-row:2; }
}
</style>
