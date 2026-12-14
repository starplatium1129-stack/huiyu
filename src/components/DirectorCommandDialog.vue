<template>
  <StudioDialog v-model:open="visible" title="导演指令" :subtitle="plan ? '确认后才会启动任务。' : '一句话串起绘图、分镜和配音。'"
    size="md" :closedby="busy ? 'none' : 'closerequest'" :show-close="!busy" dialog-class="director-command-dialog" @close="close">
    <form v-if="!plan" class="director-command" @submit.prevent="preview">
      <label for="director-instruction">你想创作什么？</label>
      <textarea id="director-instruction" ref="input" v-model="instruction" rows="3" maxlength="1600" :disabled="preparing" autofocus
        placeholder="用学院制服的宁宁画一张雨夜樱花 CG" class="director-instruction" />
      <div class="director-examples" aria-label="指令示例">
        <button v-for="example in examples" :key="example" type="button" class="btn btn-ghost btn-sm"
          :disabled="preparing" @click="instruction = example">{{ example }}</button>
      </div>
      <p v-if="error" role="alert" class="director-error">{{ error }}</p>
      <div class="director-actions"><button type="submit" class="btn btn-primary" :disabled="preparing || !instruction.trim()">
        {{ preparing ? '正在读取目录…' : '预览计划' }}
      </button></div>
    </form>
    <div v-else class="director-command">
      <p class="director-prompt">{{ plan.instruction }}</p>
      <fieldset v-if="!started" class="director-plan">
        <legend>确认创作计划</legend>
        <label>角色
          <StudioSelect label="角色" :model-value="plan.characterId ?? ''" :options="characterOptions" searchable
            @update:model-value="changeCharacter(String($event))" />
        </label>
        <label>服装
          <StudioSelect label="服装" :model-value="plan.outfitId ?? ''" :options="outfitOptions"
            @update:model-value="plan.outfitId = String($event) || null" />
        </label>
        <label>场景
          <StudioSelect label="场景" :model-value="plan.sceneId ?? ''" :options="sceneOptions" searchable
            @update:model-value="plan.sceneId = String($event) || null" />
        </label>
        <label v-if="plan.actions.includes('draw')">绘图引擎
          <StudioSelect label="绘图引擎" v-model="plan.engine" :options="directorEngines" />
          <small>LoRA：{{ plan.engine === 'anima' ? plan.loraId || '不加载' : '不使用 Anima 角色 LoRA' }}</small>
        </label>
        <label v-if="plan.actions.includes('video')">分镜模型
          <StudioSelect label="分镜模型" v-model="videoId" :options="videoOptions" :disabled="loadingVideo || !videoChoices.length"
            :placeholder="loadingVideo ? '检查模型中…' : videoChoices.length ? '请重新选择分镜模型' : '没有准备好的分镜模型'" />
          <small v-if="!loadingVideo && videoChoices.length && !videoId">之前的模型不支持当前输入，请重新选择。</small>
        </label>
        <label v-if="plan.actions.includes('voice')">配音音色
          <StudioSelect label="配音音色" :model-value="voiceId" :options="directorVoices" placeholder="请选择配音音色"
            @update:model-value="manualVoiceId = String($event)" />
          <small v-if="!voiceId">没有匹配到唯一音色，请手动选择。</small>
        </label>
        <label v-if="plan.actions.includes('video')">镜头数
          <StudioSelect label="镜头数" v-model="plan.shots" :options="shotOptions" />
        </label>
      </fieldset>
      <label v-if="!started && plan.actions.includes('voice')">配音台词
        <textarea v-model="plan.speech" rows="2" maxlength="1000" class="director-instruction" />
      </label>
      <p v-if="!started && selectedVideo" class="director-note">
        分镜长度：{{ plan.shots }} 镜 × {{ selectedVideo.duration }} 秒。任务将按下列顺序开始。
      </p>
      <ol class="director-steps" aria-label="执行步骤">
        <li v-for="action in plan.actions" :key="action">
          <span><strong>{{ actionNames[action] }}</strong> {{ statusText(steps[action]) }}</span>
          <button v-if="!started && plan.actions.length > 1" type="button" class="btn btn-quiet btn-sm"
            :aria-label="'移除' + actionNames[action]" @click="removeAction(action)">移除</button>
          <a v-if="action === 'voice' && completedVoice" :href="completedVoice.url" :download="completedVoice.name"
            class="btn btn-quiet btn-sm">下载配音</a>
          <a v-else-if="action !== 'voice' && steps[action]?.output?.resultUrl" :href="resultLink(steps[action]?.output?.resultUrl)" target="_blank"
            rel="noopener" class="btn btn-quiet btn-sm">{{ steps[action]?.output?.label || '打开结果' }}</a>
        </li>
      </ol>
      <StudioMediaPlayer v-if="completedVoice" kind="audio" :src="completedVoice.url" label="合成配音" :transcript="plan.speech" />
      <p v-if="completedVoice" class="director-note">关闭窗口或开始新指令前，请先下载需要保留的配音。</p>
      <p v-if="message" role="status" aria-live="polite" class="director-note">{{ message }}</p>
      <p v-if="error || videoError" role="alert" class="director-error">{{ error || videoError }}</p>
      <div class="director-actions" v-if="!started">
        <button type="button" class="btn btn-ghost" @click="editInstruction">返回修改</button>
        <button type="button" class="btn btn-ghost" @click="visible = false">取消</button>
        <button type="button" class="btn btn-primary" :disabled="outfitLoading || loadingVideo || needsVoice || plan.actions.includes('video') && !videoId"
          @click="execute">确认执行</button>
      </div>
      <div class="director-actions" v-else>
        <button v-if="busy" type="button" class="btn btn-ghost" :disabled="stopping" @click="stop">{{ stopping ? '正在中止…' : '中止执行' }}</button>
        <button v-if="hasVisualStep" type="button" class="btn btn-ghost" :disabled="busy" @click="monitor">打开任务中心</button>
        <RouterLink v-if="!busy && succeeded && hasVisualStep" to="/gallery" class="btn btn-primary" @click="visible = false">我的作品</RouterLink>
        <button v-if="!busy" type="button" class="btn btn-ghost" @click="editInstruction">新指令</button>
      </div>
    </div>
  </StudioDialog>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { useTaskCenter, useTrackedTask, type TaskStatus } from '@/composables/useTaskCenter'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { readChatPreferences } from '@/storage/chatPreferences'
import { buildDirectorExecutors, directorEngines, directorVoices, directorVideoChoices, loadDirectorDirectory, loadDirectorOutfits } from '@/composables/directorCommandRuntime'
import { parseDirectorIntent, validateDirectorPlan, type DirectorAction, type DirectorDirectory, type DirectorPlan } from '@/application/director/commandPlan'
import { executeDirectorPlan, type DirectorStepUpdate } from '@/application/director/commandExecution'

const StudioMediaPlayer = defineAsyncComponent(() => import('@/components/ui/StudioMediaPlayer.vue'))
const props = defineProps<{ request: number; trigger?: HTMLElement | null }>()
const route = useRoute()
const tasks = useTaskCenter()
const input = ref<HTMLTextAreaElement | null>(null)
const visible = ref(false), preparing = ref(false), started = ref(false), busy = ref(false), stopping = ref(false), succeeded = ref(false)
const instruction = ref(''), error = ref(''), message = ref('')
const trackedStatus = ref<TaskStatus>('idle')
const directory = shallowRef<DirectorDirectory>({ characters: [], outfits: [], scenes: [] })
const plan = ref<DirectorPlan | null>(null)
const steps = ref<Partial<Record<DirectorAction, DirectorStepUpdate>>>({})
const videoChoices = shallowRef<Awaited<ReturnType<typeof directorVideoChoices>>>([])
const manualVoiceId = ref('')
const voiceId = computed(() => {
  if (manualVoiceId.value || plan.value?.requiresVoiceChoice) return manualVoiceId.value
  return directorVoices.find(choice => choice.value === plan.value?.characterId)?.value ?? ''
})
const needsVoice = computed(() => plan.value?.actions.includes('voice') && !voiceId.value)
const videoId = ref(''), loadingVideo = ref(false), videoError = ref(''), outfitLoading = ref(false)
const hasVisualStep = computed(() => plan.value?.actions.some(action => action !== 'voice'))
const voiceFile = shallowRef<{ url: string; name: string }>()
const completedVoice = computed(() => {
  const step = steps.value.voice
  return step?.status === 'succeeded' && step.output?.resultUrl === voiceFile.value?.url ? voiceFile.value : undefined
})
let preparation: AbortController | undefined
let outfits: AbortController | undefined
let videoStatus: AbortController | undefined
let run: AbortController | undefined
let returnTarget: HTMLElement | null = null
const examples = [
  '用学院制服的宁宁画一张雨夜樱花 CG',
  '把当前角色做成 3 镜头分镜短片',
  '用 Krea 2 绘制一张窗边日常插画',
  '让四季夏目配音：「画室还亮着灯，慢慢来吧。」',
] as const
const actionNames = { draw: '绘制画面', video: '生成并拼接分镜', voice: '合成配音' }
const shotOptions = Array.from({ length: 8 }, (_, index) => ({ value: index + 1, label: `${index + 1} 镜` }))
const optionsFor = (rows: readonly { id: string; label: string }[]) =>
  [{ value: '', label: '未指定' }, ...rows.map(row => ({ value: row.id, label: row.label }))]
const characterOptions = computed(() => optionsFor(directory.value.characters))
const sceneOptions = computed(() => optionsFor(directory.value.scenes))
const outfitOptions = computed(() => optionsFor(directory.value.outfits.filter(row => !row.characterId || row.characterId === plan.value?.characterId)))
useTrackedTask(() => ({
  title: hasVisualStep.value ? '导演指令' : '导演指令 · 配音', kind: plan.value?.actions.includes('video') ? 'video' : 'image',
  status: trackedStatus.value, message: error.value || message.value, route: route.path,
  ...(succeeded.value && hasVisualStep.value ? { resultRoute: '/gallery' } : {}),
}), { cancel: stop }, () => !hasRuntimeTasks())
const videoOptions = computed(() => videoChoices.value.map(item => ({ value: item.model.id, label: item.model.label })))
const selectedVideo = computed(() => videoChoices.value.find(item => item.model.id === videoId.value))

const audioExtensions: Readonly<Record<string, string>> = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/flac': 'flac', 'audio/webm': 'webm',
}
function clearVoice() {
  if (voiceFile.value) URL.revokeObjectURL(voiceFile.value.url)
  voiceFile.value = undefined
}
function registerVoice(blob: Blob) {
  const mime = blob.type.split(';')[0].trim().toLowerCase()
  if (!mime.startsWith('audio/')) throw new Error('配音服务没有返回音频，请检查语音配置。')
  clearVoice()
  const url = URL.createObjectURL(blob)
  voiceFile.value = { url, name: `huiyu-${voiceId.value}-${Date.now()}.${audioExtensions[mime] ?? 'bin'}` }
  return url
}
function messageOf(value: unknown) { return value instanceof Error ? value.message : String(value) }
function resultLink(url: string | undefined) {
  if (!url) return undefined
  if (!/^\/api\/(?:tasks\/v1|anima|creative|qwen|moss|video)\//.test(url) || url.startsWith('//')) return undefined
  const resolved = resolveRuntimeUrl(url)
  return resolved || undefined
}
function statusText(step: DirectorStepUpdate | undefined) {
  if (!step) return '待执行'
  if (step.status === 'succeeded') return '已完成'
  if (step.status === 'failed') return '失败'
  if (step.status === 'cancelled') return '已中止'
  return step.progress === null ? '进行中' : `${Math.round(step.progress * 100)}%`
}
function editInstruction() {
  if (busy.value) return
  preparation?.abort(); outfits?.abort(); videoStatus?.abort()
  clearVoice()
  trackedStatus.value = 'idle'; succeeded.value = false; manualVoiceId.value = ''
  plan.value = null; started.value = false; steps.value = {}; message.value = ''; error.value = ''; videoError.value = ''
  void nextTick(() => { if (visible.value) input.value?.focus() })
}
function close() {
  if (busy.value) return
  editInstruction()
  const target = returnTarget
  returnTarget = null
  if (target?.isConnected) void nextTick(() => target.focus({ preventScroll: true }))
}
function currentCharacter() {
  if (typeof route.query.character === 'string') return route.query.character
  try { return readChatPreferences()?.active || undefined } catch { return undefined }
}
async function preview() {
  if (preparing.value || !isLocalStudioHost()) return
  error.value = ''; preparing.value = true
  const request = new AbortController()
  const source = instruction.value
  preparation = request
  try {
    let data = await loadDirectorDirectory(currentCharacter(), request.signal)
    let parsed = parseDirectorIntent(source, data)
    if (parsed.characterId) {
      const extras = await loadDirectorOutfits(parsed.characterId, request.signal)
      data = { ...data, outfits: [...data.outfits, ...extras] }
      parsed = parseDirectorIntent(source, data)
    }
    request.signal.throwIfAborted()
    directory.value = data; plan.value = parsed
  } catch (cause) {
    if (preparation === request && !request.signal.aborted) error.value = messageOf(cause)
  } finally {
    if (preparation === request) { preparation = undefined; preparing.value = false }
  }
}
async function changeCharacter(id: string) {
  if (!plan.value) return
  outfits?.abort()
  const current = plan.value
  const baseline = directory.value.outfits.filter(row => !row.characterId)
  directory.value = { ...directory.value, outfits: baseline }
  current.characterId = id || null
  current.loraId = directory.value.characters.find(item => item.id === id)?.loraId ?? null
  current.outfitId = baseline.some(item => item.id === current.outfitId) ? current.outfitId : null
  if (!id) { outfitLoading.value = false; return }
  const request = new AbortController()
  outfits = request; outfitLoading.value = true; error.value = ''
  try {
    const extras = await loadDirectorOutfits(id, request.signal)
    if (plan.value === current && !request.signal.aborted) directory.value = { ...directory.value, outfits: [...baseline, ...extras] }
  } catch (cause) {
    if (!request.signal.aborted) error.value = messageOf(cause)
  } finally {
    if (outfits === request) { outfits = undefined; outfitLoading.value = false }
  }
}
// Only adding/removing the input image changes model compatibility.
const videoMode = computed(() => {
  const actions = plan.value?.actions
  if (!actions?.includes('video')) return null
  return actions.includes('draw') ? 'image' : 'text'
})
watch(videoMode, async mode => {
  const previous = videoId.value
  videoStatus?.abort(); videoChoices.value = []; videoId.value = ''; loadingVideo.value = false; videoError.value = ''
  if (!mode) return
  const request = new AbortController()
  videoStatus = request; loadingVideo.value = true
  try {
    const choices = await directorVideoChoices(mode === 'image', request.signal)
    request.signal.throwIfAborted()
    videoChoices.value = choices
    const selected = previous ? choices.find(choice => choice.model.id === previous) : choices[0]
    videoId.value = selected?.model.id ?? ''
    if (!choices.length) videoError.value = '没有已准备且支持此分镜输入的模型。可移除此步骤，或先到控制面板准备。'
  } catch (cause) {
    if (!request.signal.aborted) videoError.value = messageOf(cause)
  } finally {
    if (videoStatus === request) { videoStatus = undefined; loadingVideo.value = false }
  }
})
function removeAction(action: DirectorAction) {
  if (!started.value && plan.value && plan.value.actions.length > 1) plan.value.actions = plan.value.actions.filter(item => item !== action)
}
async function execute() {
  if (!plan.value || started.value || busy.value || loadingVideo.value || outfitLoading.value || !isLocalStudioHost()) return
  error.value = ''; message.value = ''; succeeded.value = false
  const current = { ...plan.value, actions: [...plan.value.actions] }
  const video = selectedVideo.value
  try {
    validateDirectorPlan(current, directory.value)
    if (needsVoice.value) throw new Error('请先选择配音音色。')
    if (current.actions.includes('video') && !video) throw new Error('请先选择已准备的分镜模型。')
  } catch (cause) { error.value = messageOf(cause); return }
  const request = new AbortController()
  run = request; started.value = true; busy.value = true; stopping.value = false; trackedStatus.value = 'running'
  try {
    const executors = buildDirectorExecutors({ directory: directory.value, video, voiceId: voiceId.value, registerBlob: registerVoice })
    await executeDirectorPlan(current, executors, request.signal, update => {
      if (run !== request) return
      steps.value = { ...steps.value, [update.action]: update }
      message.value = update.message || `${actionNames[update.action]}：${statusText(update)}`
    })
    succeeded.value = true
    message.value = completedVoice.value ? '已完成所有步骤。配音不会自动存入作品册。' : '已完成所有步骤。原结果可直接打开。'
    trackedStatus.value = 'succeeded'
  } catch (cause) {
    if (!request.signal.aborted) error.value = messageOf(cause)
    trackedStatus.value = request.signal.aborted ? 'cancelled' : 'failed'
  } finally {
    if (run === request) { run = undefined; busy.value = false; stopping.value = false }
  }
}
function stop() {
  if (run) { stopping.value = true; run.abort() }
}
function monitor() { visible.value = false; void nextTick(() => tasks.openRuntimeTasks()) }
watch(() => props.request, () => {
  if (!props.request || busy.value) return
  returnTarget = props.trigger ?? null
  visible.value = true
}, { immediate: true })
onScopeDispose(() => { preparation?.abort(); outfits?.abort(); videoStatus?.abort(); run?.abort(); clearVoice() })
</script>

<style scoped>
.director-command { display: grid; gap: var(--s-3); }
.director-command label { display: grid; gap: var(--s-1); }
.director-command fieldset { min-inline-size: 0; border: 1px solid var(--border-soft); padding: var(--s-3); }
.director-command legend { padding-inline: var(--s-2); }
.director-instruction { box-sizing: border-box; inline-size: 100%; resize: vertical; color: var(--text-primary); background: var(--bg-surface); border: 1px solid var(--border-strong); border-radius: var(--r-md); padding: var(--s-2); font: inherit; }
.director-instruction:focus-visible { outline: 2px solid var(--focus-color); outline-offset: 2px; }
.director-examples, .director-actions { display: flex; gap: var(--s-2); flex-wrap: wrap; }
.director-actions { justify-content: flex-end; }
.director-plan { display: grid; gap: var(--s-3); grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); }
.director-prompt, .director-note, .director-error { margin: 0; overflow-wrap: anywhere; }
.director-prompt, .director-note { color: var(--text-secondary); }
.director-error { color: var(--danger-text); }
.director-steps { margin: 0; padding-inline-start: var(--s-5); }
.director-steps li + li { margin-block-start: var(--s-1); }
.director-steps a, .director-steps button { margin-inline-start: var(--s-2); }
</style>
