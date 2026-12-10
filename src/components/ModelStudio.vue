<template>
  <div class="model-studio-content">
      <div class="model-studio-scroll">
        <div class="model-studio-grid">
          <section class="model-preview-panel" aria-label="模型预览">
            <div class="model-preview-frame" :class="{ 'is-ready': studio.ready.value }" :aria-busy="studio.previewLoading.value">
              <div :id="hostId" class="model-preview-host" :aria-hidden="!studio.ready.value"></div>
              <div v-if="!studio.ready.value" class="model-preview-feedback" role="status">
                <ArchiveIcon name="model" />
                <strong>{{ studio.previewLoading.value ? '正在载入模型…' : studio.previewFailed.value ? '预览暂未载入' : '等待角色入画' }}</strong>
                <span>{{ studio.previewLoading.value ? '正在读取模型与贴图，可随时取消加载。' : studio.previewFailed.value ? '请检查下方提示，修正后重新加载。' : studio.busy.value ? '正在读取模型资料…' : '选择模型并加载预览，校准口型与眨眼。' }}</span>
              </div>
            </div>
            <div class="model-actions" aria-label="预览操作" role="group">
              <button class="btn" :class="previewOpen ? 'btn-ghost' : 'btn-primary'" type="button" :disabled="previewDisabled" @click="togglePreview">{{ previewLabel }}</button>
              <button v-if="studio.ready.value" class="btn btn-ghost" type="button" @click="resetPreview">停止测试并复位</button>
            </div>
            <p role="status" class="model-status">{{ studio.message.value }}</p>
            <p v-if="studio.saved.value && studio.dirty.value">有未保存的校准修改；保存草稿可保留进度，保存配置后才会应用。</p>
          </section>
          <section class="model-config-panel" aria-label="模型配置">
            <section class="model-card-section" aria-labelledby="model-select-heading">
              <div class="model-card-header">
                <h3 id="model-select-heading" class="model-card-title">模型来源</h3>
                <span class="model-card-subtitle">Cubism 3 · 本机</span>
              </div>
              <div v-if="existing.length" class="model-actions" role="group" aria-label="选择模型来源">
                <button v-for="option in sourceOptions" :key="option.id" class="btn btn-ghost model-mode" type="button"
                  :aria-pressed="source === option.id" :disabled="studio.busy.value" @click="source = option.id">{{ option.label }}</button>
              </div>
              <label v-if="source === 'existing'">已导入角色
                <StudioSelect v-model="selected" placeholder="选择本机角色" label="已导入角色"
                  :disabled="studio.busy.value"
                  :options="existing.map(character => ({ value: character.id, label: character.name }))"
                  @update:model-value="(value) => studio.openExisting(String(value))" />
              </label>
              <template v-else>
                <label>导入新模型文件夹<input type="file" webkitdirectory multiple aria-label="模型文件夹" :disabled="studio.busy.value" @change="chooseFolder" /></label>
                <p>请选择包含模型、贴图及相关资源的完整文件夹。最多 512 个文件、总计 256 MiB；浏览器预览资源不超过 96 MiB。</p>
              </template>
            </section>
            <details v-if="studio.inspection.value" open>
              <StudioDisclosureSummary>文件检查 · {{ studio.inspection.value.valid ? '通过' : '需要修正' }}</StudioDisclosureSummary><div data-disclosure-content>
              <p>{{ studio.inspection.value.entries.length }} 个文件 · {{ (studio.inspection.value.totalBytes / 1048576).toFixed(1) }} MiB</p>
              <ul><li v-for="(issue, index) in studio.inspection.value.issues" :key="index">{{ issue.message }} {{ issue.path || '' }}</li></ul>
              <p v-if="studio.inspection.value.candidates.parameters.length">发现 {{ studio.inspection.value.candidates.parameters.length }} 个声明或名称候选；实际范围以预览读取为准。</p>
            </div></details>
            <section v-if="!studio.saved.value && studio.inspection.value?.valid" class="model-card-section" aria-labelledby="model-identity-heading">
              <div class="model-card-header">
                <h3 id="model-identity-heading" class="model-card-title">角色与来源</h3>
                <span class="model-card-subtitle">身份档案与署名记录</span>
              </div>
              <label>角色 ID<input class="input" v-model.trim="studio.identity.id" maxlength="80" placeholder="my_character" :disabled="studio.busy.value" /></label>
              <label>角色名称<input class="input" v-model.trim="studio.identity.name" maxlength="80" :disabled="studio.busy.value" /></label>
              <label>独立角色设定<textarea class="input" v-model="studio.identity.persona" rows="3" maxlength="8000" :disabled="studio.busy.value" /></label>
              <label>作者或来源<input class="input" v-model.trim="studio.identity.author" maxlength="500" :disabled="studio.busy.value" /></label>
              <label>许可与使用范围<textarea class="input" v-model="studio.identity.terms" rows="2" maxlength="2000" placeholder="记录来源及获准的使用、修改、展示或分发范围" :disabled="studio.busy.value" /></label>
            </section>
            <section v-if="studio.ready.value" class="model-card-section" aria-labelledby="model-tools-heading">
              <div class="model-card-header"><h3 id="model-tools-heading" class="model-card-title">预览与校准</h3></div>
              <div class="model-actions model-tool-modes" role="group" aria-label="选择预览工具">
                <button v-for="option in toolOptions" :key="option.id" type="button" class="btn btn-ghost model-mode"
                  :aria-pressed="tool === option.id" @click="selectTool(option.id)">{{ option.label }}</button>
              </div>
              <div v-if="tool === 'mouth'">
              <ModelCalibrationFields title="口型" :binding="studio.mouth" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.mouth, value, select)" />
              <div class="model-slider-field">
                <div class="model-slider-head"><span>模拟语音电平</span><span class="model-slider-val">{{ Math.round(studio.level.value * 100) }}%</span></div>
                <StudioSlider v-model="studio.level.value" :min="0" :max="1" :step="0.02" compact :disabled="!studio.ready.value" aria-label="模拟语音电平" @update:model-value="() => studio.test('mouth')" />
              </div>
              </div>
              <div v-else-if="tool === 'blink'">
              <ModelCalibrationFields title="左眼" :binding="studio.leftEye" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.leftEye, value, select)" />
              <ModelCalibrationFields title="右眼" :binding="studio.rightEye" :parameters="studio.parameters.value" :disabled="studio.busy.value" @update="(value, select) => updateBinding(studio.rightEye, value, select)" />
              <div class="model-slider-field">
                <div class="model-slider-head"><span>眨眼开合</span><span class="model-slider-val">{{ Math.round(studio.blinkLevel.value * 100) }}%</span></div>
                <StudioSlider v-model="studio.blinkLevel.value" :min="0" :max="1" :step="0.02" compact :disabled="!studio.ready.value" aria-label="眨眼开合" @update:model-value="() => studio.test('blink')" />
              </div>
              </div>
              <div v-else-if="tool === 'motion'">
              <div class="model-expression-grid" role="group" aria-label="表情与动作预设">
                <button
                  v-for="name in studio.expressions.value"
                  :key="name"
                  type="button"
                  class="model-expression-card"
                  :aria-pressed="activePreset === `exp:${name}`"
                  @click="playExpression(name)"
                >
                  <span class="model-expression-icon"><ArchiveIcon name="spark" /></span>
                  <span class="model-expression-copy">
                    <strong>{{ name }}</strong>
                    <small>表情预设</small>
                  </span>
                </button>
                <button
                  v-for="motion in studio.motions.value"
                  :key="`${motion.group}-${motion.index}`"
                  type="button"
                  class="model-expression-card"
                  :aria-pressed="activePreset === `mot:${motion.group}-${motion.index}`"
                  @click="playMotion(motion.group, motion.index)"
                >
                  <span class="model-expression-icon"><ArchiveIcon name="wand" /></span>
                  <span class="model-expression-copy">
                    <strong>{{ motion.group }} {{ motion.index + 1 }}</strong>
                    <small>动作片段</small>
                  </span>
                </button>
              </div>
              <p v-if="!studio.expressions.value.length && !studio.motions.value.length">该模型未声明可测试的作者动作或表情。</p>
              </div>
              <div v-else>
              <div class="model-slider-field">
                <div class="model-slider-head"><span>视线左右</span><span class="model-slider-val">{{ studio.focusX.value.toFixed(2) }}</span></div>
                <StudioSlider v-model="studio.focusX.value" :min="-1" :max="1" :step="0.05" compact aria-label="视线左右" @update:model-value="() => studio.test('focus')" />
              </div>
              <div class="model-slider-field">
                <div class="model-slider-head"><span>视线上下</span><span class="model-slider-val">{{ studio.focusY.value.toFixed(2) }}</span></div>
                <StudioSlider v-model="studio.focusY.value" :min="-1" :max="1" :step="0.05" compact aria-label="视线上下" @update:model-value="() => studio.test('focus')" />
              </div>
              </div>
            </section>
            <details v-if="studio.fingerprint.value">
              <StudioDisclosureSummary>草稿、配置与诊断</StudioDisclosureSummary><div data-disclosure-content>
              <div class="model-actions">
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.draftSaving.value" @click="studio.saveDraft">{{ studio.draftSaving.value ? '正在保存草稿…' : '保存校准草稿' }}</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.restoreDraft">恢复草稿</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.undo">撤销未保存修改</button>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value" @click="studio.exportProfile">导出配置</button>
              </div>
              <label>载入口型与眨眼配置<input type="file" accept="application/json,.json" :disabled="studio.busy.value" @change="chooseProfile" /></label>
              <p>配置绑定当前模型指纹，不能跨模型复用；草稿不包含模型文件。</p>
              <code v-if="studio.fingerprint.value">{{ studio.fingerprint.value }}</code>
              <div class="model-parameter-list"><p v-for="parameter in studio.parameters.value" :key="parameter.id">{{ parameter.id }}：{{ parameter.min }} ～ {{ parameter.max }}，默认 {{ parameter.default }}</p></div>
              <button v-if="studio.saved.value" class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.saved.value.disabled || studio.saved.value.canRollback === false" @click="studio.rollback">恢复上一份已保存配置</button>
              <template v-if="studio.saved.value">
                <p>停用会在重新载入页面后移出角色列表；模型文件、聊天和角色记忆均保留。</p>
                <button class="btn btn-ghost" type="button" :disabled="studio.busy.value || studio.saved.value.disabled" @click="studio.deactivate">{{ studio.saved.value.disabled ? '模型已停用' : '停用此模型，保留文件与记忆' }}</button>
              </template>
            </div></details>
          </section>
        </div>
      </div>
      <footer class="model-studio-footer">
        <button class="btn btn-primary" type="button" :disabled="studio.busy.value || !studio.ready.value || studio.needsReload.value || Boolean(studio.saved.value) && !studio.dirty.value" @click="studio.save">{{ studio.saved.value ? '保存校准配置' : '保存并加入角色列表' }}</button>
      </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useModelStudio } from '@/composables/useModelStudio'
import type { CalibrationBinding } from '@/live2d/modelInspector'
import { listCompanionUiCharacters } from '@/utils/companionRegistry'
import ModelCalibrationFields from './ModelCalibrationFields.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
const hostId = `model-preview-${crypto.randomUUID()}`
const studio = useModelStudio(hostId)
const selected = ref('')
const activePreset = ref('')
const existing = listCompanionUiCharacters().filter(character => character.tags?.includes('local-import'))
const sourceOptions = [{ id: 'new', label: '导入文件夹' }, { id: 'existing', label: '已导入角色' }] as const
const source = ref<(typeof sourceOptions)[number]['id']>(existing.length ? 'existing' : 'new')
const toolOptions = [
  { id: 'mouth', label: '口型' }, { id: 'blink', label: '眨眼' },
  { id: 'motion', label: '表情与动作' }, { id: 'focus', label: '视线' },
] as const
type PreviewTool = (typeof toolOptions)[number]['id']
const tool = ref<PreviewTool>('mouth')
const previewOpen = computed(() => studio.ready.value || studio.previewLoading.value)
const previewDisabled = computed(() => previewOpen.value
  ? studio.busy.value && !studio.previewLoading.value
  : studio.busy.value || !!studio.saved.value?.disabled || (!studio.inspection.value?.valid && !studio.saved.value))
const previewLabel = computed(() => studio.previewLoading.value ? '取消加载'
  : studio.ready.value ? '释放预览' : studio.previewFailed.value ? '重新加载预览' : '加载预览')
function playExpression(name: string) {
  activePreset.value = `exp:${name}`
  studio.play('expression', name)
}
function playMotion(group: string, index: number) {
  activePreset.value = `mot:${group}-${index}`
  studio.play('motion', group, index)
}
function resetPreview() {
  activePreset.value = ''
  studio.stopTest()
}
function selectTool(mode: PreviewTool) {
  if (tool.value === mode) return
  resetPreview()
  tool.value = mode
}
function togglePreview() {
  activePreset.value = ''
  if (previewOpen.value) studio.releasePreview()
  else void studio.preview()
}
function updateBinding(target: CalibrationBinding, value: CalibrationBinding, select: boolean) {
  studio.stopTest(); Object.assign(target, value)
  if (select) studio.selectBinding(target)
}
function chooseFolder(event: Event) {
  selected.value = ''
  const input = event.target as HTMLInputElement
  if (input.files?.length) void studio.selectFiles(Array.from(input.files))
  input.value = ''
}
function chooseProfile(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.[0]) void studio.importProfile(input.files[0])
  input.value = ''
}
</script>

<style>
@reference "../assets/css/tailwind.css";
.model-studio { @apply tw:box-border; width: min(1080px, calc(100vw - 24px)); max-width: none; max-height: calc(100dvh - 24px); @apply tw:m-auto tw:p-0 tw:text-primary; background: var(--bg-elevated); border: 1px solid var(--border-soft); @apply tw:rounded-lg; box-shadow: var(--shadow-lg); }
.model-studio[open] { @apply tw:flex tw:flex-col; }
.model-studio::backdrop { background: var(--art-backdrop); }
.model-studio-heading, .model-studio-footer { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-3 tw:p-s-4; flex: 0 0 auto; }
.model-studio-footer { justify-content:flex-end; }
.model-studio-heading { border-bottom: 1px solid var(--border-soft); }
.model-studio-heading h2 { @apply tw:m-0 tw:text-title-sm; font-family: var(--font-serif); }
.model-studio-heading small { @apply tw:text-secondary; }
.model-studio-heading svg { @apply tw:w-[20px] tw:h-[20px]; }
.model-studio-scroll { @apply tw:overflow-auto; overscroll-behavior: contain; @apply tw:min-h-0 tw:p-s-4; }
.model-studio-grid { @apply tw:grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); @apply tw:gap-s-5; }
.model-studio label { @apply tw:grid tw:gap-s-2; margin: var(--s-2) 0; @apply tw:text-primary tw:text-body; }
.model-studio input[type=file] { width:100%; }
.model-studio :disabled { @apply tw:text-disabled; opacity: 1; @apply tw:cursor-not-allowed; }
.model-card-section { min-width: 0; margin: 0 0 var(--s-4); padding: var(--s-4); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-surface); box-shadow: inset 0 1px 0 var(--glass-highlight); }
.model-card-header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--s-2); margin-bottom: var(--s-3); padding-bottom: var(--s-2); border-bottom: 1px solid color-mix(in srgb, var(--border-soft) 70%, transparent); }
.model-card-title { margin: 0; font: 500 var(--fs-title-sm)/var(--lh-tight) var(--font-serif); color: var(--text-primary); }
.model-card-subtitle { color: var(--text-muted); font: 400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
.model-slider-field { display: grid; gap: var(--s-1); margin: var(--s-3) 0; }
.model-slider-head { display: flex; align-items: center; justify-content: space-between; gap: var(--s-2); font-size: var(--fs-label-sm); color: var(--text-secondary); }
.model-slider-val { color: var(--text-primary); font: 500 var(--fs-mono-xs)/1 var(--font-mono); font-variant-numeric: tabular-nums; }
.model-expression-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); gap: var(--s-2); margin: var(--s-2) 0 var(--s-3); }
.model-expression-card { display: flex; align-items: center; gap: var(--s-2); padding: var(--s-2) var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-md); background: var(--bg-surface); color: var(--text-primary); text-align: left; cursor: pointer; }
.model-expression-card:hover { border-color: var(--border-strong); background: var(--bg-elevated); }
.model-expression-card[aria-pressed='true'] { border-color: var(--border-strong); background: var(--bg-elevated); box-shadow: var(--shadow-sm); }
.model-expression-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: var(--r-sm); background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated)); color: var(--accent); flex-shrink: 0; }
.model-studio .model-mode[aria-pressed='true'] { border-color:var(--border-strong); background:var(--bg-elevated); color:var(--text-primary); }
.model-tool-modes { margin-bottom:var(--s-3); }
.model-expression-icon .archive-icon { width: 15px; height: 15px; }
.model-expression-copy { display: grid; min-width: 0; }
.model-expression-copy strong { font-size: var(--fs-label-sm); font-weight: 600; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.model-expression-copy small { font-size: var(--fs-label-xs); color: var(--text-muted); }
.model-studio p, .model-studio li { @apply tw:text-secondary tw:leading-body tw:text-body; overflow-wrap: anywhere; }
.model-studio details { padding: var(--s-3) 0; border-bottom: 1px solid var(--border-soft); }
.model-studio summary { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); min-height:var(--control-height-sm); padding:var(--s-2); margin-inline:calc(-1 * var(--s-2)); border-radius:var(--r-sm); @apply tw:cursor-pointer tw:text-body tw:text-primary; }
.model-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
.model-actions .btn { @apply tw:whitespace-normal; overflow-wrap: anywhere; }
.model-endpoints { @apply tw:grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); @apply tw:gap-s-3; }
.model-preview-panel, .model-config-panel { @apply tw:min-w-0; }
.model-preview-frame { @apply tw:relative tw:h-[480px] tw:overflow-hidden tw:rounded-md; isolation:isolate; border:1px solid var(--border-soft); background:var(--bg-surface); }
.model-preview-host { position:absolute; inset:0; overflow:hidden; opacity:0; transition:opacity var(--motion-surface) var(--ease-out); }
.model-preview-frame.is-ready .model-preview-host { opacity:1; }
.model-preview-host canvas { @apply tw:max-w-full; }
.model-preview-feedback { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:safe center; gap:var(--s-3); padding:var(--s-5); overflow:auto; overscroll-behavior:contain; text-align:center; color:var(--text-secondary); }
.model-preview-feedback::before { content:''; position:absolute; inset:var(--s-3); border:1px dashed var(--border-soft); border-radius:var(--r-sm); pointer-events:none; }
.model-preview-feedback > * { flex-shrink:0; }
.model-preview-feedback > .archive-icon { width:56px; height:56px; color:var(--accent); --icon-stroke:var(--icon-stroke-xl); }
.model-preview-feedback strong { color:var(--text-primary); font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-serif); }
.model-preview-feedback span { max-width:28ch; font-size:var(--fs-body-sm); line-height:var(--lh-body); }
.model-preview-panel > .model-actions { margin-top:var(--s-3); }
.model-status { @apply tw:p-s-3; background: var(--bg-surface); @apply tw:rounded-md; }
.model-studio code { @apply tw:block; overflow-wrap: anywhere; @apply tw:text-secondary; }
.model-parameter-list { @apply tw:max-h-[220px] tw:overflow-auto; }
.model-studio-footer { border-top: 1px solid var(--border-soft); }
.model-studio-footer .btn { @apply tw:shrink-0; }
.model-studio :focus-visible { outline: none; box-shadow: var(--focus-shadow); }
/* Calibrating a long form must not scroll the model out of its neighboring viewport. */
@media (min-width:721px) {
  .model-studio-scroll { display:flex; flex:1; overflow:hidden; }
  .model-studio-grid { flex:1; min-height:0; grid-template-rows:minmax(0,1fr); }
  .model-preview-panel, .model-config-panel { min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; padding:var(--s-1); scroll-padding-block:var(--s-2); }
}
@media (max-width: 720px) {
  .model-studio-grid { grid-template-columns: minmax(0, 1fr); }
  .model-preview-frame { height:clamp(140px, 28dvh, 300px); }
  /* Keep the live model in sight when scrolling the calibration pane. */
  .model-preview-panel:has(.model-preview-frame.is-ready) { position:sticky; top:0; z-index:1; align-self:start; background:var(--bg-elevated); }
  .model-studio-footer { @apply tw:flex-wrap; }
  .model-studio-footer .btn { @apply tw:w-full; }
}
/* A short desktop keeps the preview actions near the frame instead of below 480px of canvas. */
@media (min-width:721px) and (max-height:680px) { .model-preview-frame { height:clamp(180px,calc(100dvh - var(--desktop-chrome-height,0px) - 270px),320px); } }
:root:is([data-motion='reduce'],[data-motion='reduced'],[data-reduced-motion='true']) .model-preview-host { transition:none; }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .model-preview-host { transition:none; } }
</style>
