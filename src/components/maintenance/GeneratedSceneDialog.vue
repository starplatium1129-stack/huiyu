<template>
  <Teleport to="body">
    <FluidTransition appear>
    <div class="overlay" @click.self="close">
      <section ref="dialog" class="modal-card modal-card-wide generated-scene-dialog" role="dialog" aria-modal="true" aria-labelledby="generated-scene-title" :aria-busy="saving || loading">
        <header class="modal-head">
          <h2 id="generated-scene-title">{{ savedId ? '场景已加入你的场景库' : '把这张图保存为场景' }}</h2>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="saving" aria-label="关闭保存场景窗口" @click="close"><ArchiveIcon name="close" /></button>
        </header>
        <div class="generated-scene-body">
        <div class="generated-scene-layout">
          <img class="generated-scene-preview" :src="source.previewUrl" alt="将要保存为场景的成片" />
          <div v-content-motion:fade="savedId || false" class="generated-scene-fields">
            <p class="generated-scene-note">保留这张成片的生成记录。以后选择场景时仍会按当前规则编译，画面可能有所不同。</p>
            <p class="generated-scene-note">角色：{{ characterName }}<span v-if="source.recipe.outfitId"> · 服装：{{ outfitName }}</span> · {{ engineName }}</p>
            <template v-if="!savedId">
              <label class="form-group"><span class="field-label">场景名称</span><input v-model="title" class="input" maxlength="120" :disabled="saving || !!pendingId" placeholder="例如：窗边的午后" /></label>
              <label class="form-group"><span class="field-label">画面说明</span><textarea v-model="story" class="input" rows="3" :disabled="saving || !!pendingId" placeholder="用自己的话说说这张图的场景，不需要写代码或日文。" /></label>
              <div class="form-group"><StudioSelect v-model="rating" label="确认画面分级" :disabled="saving || !!pendingId" :options="ratingOptions" /></div>
              <div v-if="popular" class="form-group"><StudioSelect v-model="composition" label="画面构图" :disabled="saving || !!pendingId" :options="compositionOptions" /></div>
              <label class="generated-scene-check"><input v-model="attachImage" type="checkbox" :disabled="saving || !!pendingId" />同时把这张图保存为场景样张</label>
            </template>
            <p v-else class="generated-scene-success" role="status">「{{ title }}」已保存。可在内容维护中继续编辑，也可回到创作页选择它。</p>
          </div>
        </div>
        <details class="generated-scene-details">
          <StudioDisclosureSummary>高级：查看这张图的生成记录</StudioDisclosureSummary><div data-disclosure-content>
          <p class="generated-scene-note">来源提示词只读保留，不需要手动填写。</p>
          <label class="form-group"><span class="field-label">实际正向提示词</span><textarea class="input" :value="source.recipe.prompt" rows="4" readonly spellcheck="false" autocorrect="off" autocapitalize="off" /></label>
          <label class="form-group"><span class="field-label">实际负向提示词</span><textarea class="input" :value="source.recipe.negative" rows="2" readonly spellcheck="false" autocorrect="off" autocapitalize="off" /></label>
          <p class="generated-scene-note">尺寸 {{ source.recipe.size || '未记录' }} · Seed {{ source.recipe.seed ?? '未记录' }} · Steps {{ source.recipe.steps ?? '未记录' }} · CFG {{ source.recipe.cfg ?? '未记录' }}</p></div>
        </details>
        <p v-if="loading" class="generated-scene-note" role="status">正在读取场景库…</p>
        <p v-if="error" class="generated-scene-error" role="alert">{{ error }}</p>
        <p v-if="pendingId && !saving" class="generated-scene-note" role="status">保存结果待核对，原编号：{{ pendingId }}。本窗口保留原提交内容，只核对，不重新提交。</p>
        <p v-if="imageError" class="generated-scene-error" role="alert">{{ imageError }}</p>
        <div v-if="preview && !savedId && !pendingId" class="generated-scene-review" role="status">检查完成：新增 1 个{{ popular ? '角色场景' : '场景' }}，不会修改已有场景。保存后可在内容维护中找到。结构检查不代表已验证再次出图效果。</div>
        </div>
        <footer class="modal-actions">
          <button v-if="!baseline && !loading && !savedId" class="btn btn-ghost" type="button" @click="load">重新读取</button>
          <button v-if="imageError" class="btn btn-ghost" type="button" :disabled="saving" @click="saveImage">重新提交样张</button>
          <button v-if="savedId" class="btn btn-primary" type="button" :disabled="saving" @click="openMaintenance">去内容维护</button>
          <button v-else-if="pendingId" class="btn btn-primary" type="button" :disabled="saving" @click="reconcile">{{ saving ? '正在处理…' : '核对原保存结果' }}</button>
          <button v-else-if="preview" class="btn btn-primary" type="button" :disabled="saving" @click="save">{{ saving ? '正在保存…' : '确认保存场景' }}</button>
          <button v-else class="btn btn-primary" type="button" :disabled="!canReview" @click="review">{{ previewing ? '正在检查…' : '检查并继续' }}</button>
          <button class="btn btn-ghost" type="button" :disabled="saving" @click="close">{{ savedId ? '完成' : pendingId ? '关闭' : '取消' }}</button>
        </footer>
      </section>
    </div>
    </FluidTransition>
  </Teleport>
</template>

<script lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { catalogApi, type CatalogChange, type CatalogReceipt } from '@/api/catalogApi'
import { maintenanceApi } from '@/api/maintenanceApi'
import { ApiClientError } from '@/api/client'
import type { SceneDraft, SceneRating } from '@/types/api'
import type { SceneBlueprint, BlueprintCompositionIntent } from '@/types/scene'
import type { GeneratedSceneCapture } from '@/composables/prompt/usePromptResultActions'
import { buildGeneratedSceneDraft } from '@/utils/popularContent'
import { useSceneStore } from '@/stores/sceneStore'
import { blobThumbDataUrl } from '@/utils/imageThumb'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { catalogShowcaseId } from '@/utils/showcaseManifest'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

function useGeneratedSceneSave(source: GeneratedSceneCapture) {
  const store = useSceneStore()
  const sourceIdentity = runtimeResourceIdentity()
  function requireOriginalSource() {
    if (runtimeResourceIdentity() !== sourceIdentity) throw new Error('运行时连接已变化，不能在新连接核对原保存或保存样张。请记下原编号，在原内容库中确认。')
  }
  const title = ref(source.recipe.sceneTitle || ''), story = ref(source.recipe.story || '')
  const rating = ref<SceneRating | ''>(''), composition = ref<BlueprintCompositionIntent>('single'), compositionEdited = ref(false)
  let applyingComposition = false, initializedComposition = false
  watch(composition, () => { if (!applyingComposition) compositionEdited.value = true }, { flush: 'sync' })
  const attachImage = ref(true), loading = ref(false), saving = ref(false), previewing = ref(false)
  const error = ref(''), imageError = ref(''), savedId = ref('')
  const baseline = shallowRef<{ scene?: SceneDraft; blueprint?: SceneBlueprint } | null>(null)
  const preview = shallowRef<CatalogReceipt | null>(null)
  const pending = shallowRef<{ payload: CatalogChange[]; attachImage: boolean } | null>(null)
  const pendingId = computed(() => pending.value?.payload[0].id || '')
  let prepared: CatalogChange[] | null = null, recordId = '', alive = true
  const abort = new AbortController()
  onBeforeUnmount(() => { alive = false; abort.abort() })
  const popular = Boolean(source.recipe.characterId && source.recipe.subject === 'popular')
  const canReview = computed(() => !!baseline.value && !!title.value.trim() && !!story.value.trim()
    && !!rating.value && !loading.value && !saving.value && !previewing.value && !savedId.value && !pending.value)
  watch([title, story, rating, composition], () => { preview.value = null; prepared = null })
  async function load() {
    if (loading.value || saving.value || previewing.value || savedId.value || pending.value) return
    loading.value = true; error.value = ''; preview.value = null; prepared = null
    try {
      requireOriginalSource()
      if (!isLocalStudioHost()) throw new Error('请在本机工作室保存场景')
      const stats = await catalogApi.stats(abort.signal)
      requireOriginalSource()
      const originId = popular ? source.recipe.blueprintId : source.recipe.scene
      const context: { scene?: SceneDraft; blueprint?: SceneBlueprint } = {}
      if (originId) {
        try {
          const origin = (await catalogApi.record(popular ? 'blueprint' : 'scene', originId, undefined, abort.signal)).record.data
          if (popular) context.blueprint = origin as unknown as SceneBlueprint
          else context.scene = origin as SceneDraft
        } catch (cause) { if (!(cause instanceof ApiClientError && cause.status === 404)) throw cause }
      }
      if (!alive) return
      requireOriginalSource()
      baseline.value = context
      if (!recordId) recordId = popular ? source.recipe.characterId + '_saved_' + crypto.randomUUID().replaceAll('-', '') : stats.nextSceneId
      if (!initializedComposition) {
        applyingComposition = true
        if (!compositionEdited.value && context.blueprint?.compositionIntent) composition.value = context.blueprint.compositionIntent
        applyingComposition = false; initializedComposition = true
      }
    } catch (cause) { if (alive) error.value = cause instanceof Error ? cause.message : '读取场景来源失败' }
    finally { loading.value = false }
  }
  onMounted(load)
  async function review() {
    if (!canReview.value || !baseline.value || !rating.value) return
    previewing.value = true; error.value = ''
    try {
      requireOriginalSource()
      const result = buildGeneratedSceneDraft({ recipe: source.recipe, ...baseline.value }, { id: recordId, title: title.value.trim(), story: story.value.trim(), rating: rating.value, compositionIntent: composition.value })
      const payload: CatalogChange[] = [{ kind: result.kind, id: recordId, expectedRevision: 0, data: result.draft as unknown as Record<string, unknown> }]
      const key = JSON.stringify([title.value, story.value, rating.value, composition.value])
      const impact = await catalogApi.changes(payload, true, abort.signal)
      if (!alive || key !== JSON.stringify([title.value, story.value, rating.value, composition.value])) return
      requireOriginalSource()
      prepared = payload; preview.value = impact
    } catch (cause) { if (alive) error.value = cause instanceof Error ? cause.message : '场景检查失败' }
    finally { previewing.value = false }
  }
  let imageSubmissionAttempted = false
  async function saveImage() {
    if (!savedId.value || saving.value) return
    saving.value = true; imageError.value = ''
    try {
      requireOriginalSource()
      const image = await blobThumbDataUrl(source.image, 4096, 0.94), thumbnail = await blobThumbDataUrl(source.image, 560, 0.84)
      if (!alive) return
      requireOriginalSource()
      if (!image || !thumbnail) throw new Error('图片转换失败')
      const id = catalogShowcaseId({ kind: popular ? 'blueprint' : 'scene', id: savedId.value, characterId: source.recipe.characterId || '' })
      imageSubmissionAttempted = true
      await maintenanceApi.saveShowcase({ id, image, thumbnail }, { signal: abort.signal })
    } catch (cause) {
      if (alive) imageError.value = imageSubmissionAttempted
        ? '场景已保存，样张提交尚未获得成功确认：' + (cause instanceof Error ? cause.message : '请核对结果')
          + '。样张可能已生效，请回到原来源核对；重新提交会再次写入同一场景的样张，不会撤销此前提交。'
        : '场景已保存，本次尚未提交样张：' + (cause instanceof Error ? cause.message : '请重试')
    }
    finally { saving.value = false }
  }
  async function reconcilePending() {
    const operation = pending.value
    if (!operation) return
    const target = operation.payload[0]
    try {
      requireOriginalSource()
      const actual = (await catalogApi.record(target.kind, target.id, undefined, abort.signal)).record.data
      if (!alive) return
      requireOriginalSource()
      if (JSON.stringify(actual) === JSON.stringify(target.data)) {
        savedId.value = target.id; pending.value = null; store.invalidate()
      } else {
        error.value = '原编号已有不同内容，不能认领为本次保存。请在原内容库核对；不会重新提交。'
      }
    } catch (cause) {
      if (!alive) return
      error.value = runtimeResourceIdentity() !== sourceIdentity
        ? '运行时连接已变化，不能在新连接核对原保存。请记下原编号，在原内容库中确认。'
        : cause instanceof ApiClientError && cause.status === 404
          ? '暂未查到原编号，但原保存仍可能完成。请稍后核对；不会重新提交。'
          : '暂时无法确认保存结果。恢复连接后核对原编号；不会重新提交。'
    }
  }
  async function reconcile() {
    if (!pending.value || saving.value || savedId.value) return
    const operation = pending.value
    saving.value = true; error.value = ''
    try { await reconcilePending() } finally { saving.value = false }
    if (alive && savedId.value && operation.attachImage) await saveImage()
  }
  async function save() {
    if (!prepared || !preview.value || saving.value || savedId.value || pending.value) return
    try { requireOriginalSource() } catch (cause) {
      error.value = cause instanceof Error ? cause.message : '运行时连接已变化'
      return
    }
    // Keep the submitted wire payload independent of later form invalidation.
    const operation = { payload: JSON.parse(JSON.stringify(prepared)) as CatalogChange[], attachImage: attachImage.value }
    pending.value = operation
    saving.value = true; error.value = ''
    try {
      await catalogApi.changes(operation.payload, false, abort.signal)
      if (!alive) return
      requireOriginalSource()
      savedId.value = operation.payload[0].id; pending.value = null; store.invalidate()
    } catch (cause) {
      // These explicit catalog errors are returned before transaction.commit().
      // A timeout, lost response or a later GET 404 does not prove rejection.
      const rejected = cause instanceof ApiClientError && cause.kind === 'http'
        && ((cause.status === 400 && cause.code === 'INVALID_REQUEST')
          || (cause.status === 409 && cause.code === 'CATALOG_CONFLICT'))
      if (alive && rejected) {
        pending.value = null; prepared = null; preview.value = null
        error.value = '保存被拒绝：' + cause.message + '。可修改后重新检查。'
      } else if (alive) await reconcilePending()
    } finally { saving.value = false }
    if (alive && savedId.value && operation.attachImage) await saveImage()
  }
  return { title, story, rating, composition, compositionEdited, attachImage, popular, loading, saving, previewing, error, imageError, savedId, baseline, preview, pendingId, canReview, load, review, save, reconcile, saveImage }
}
</script>

<script setup lang="ts">
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { confirmAction } from '@/composables/useConfirm'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
const props = defineProps<{ source: GeneratedSceneCapture }>()
const emit = defineEmits<{ close: [] }>()
const { title, story, rating, composition, compositionEdited, attachImage, popular, loading, saving, previewing, error,
  imageError, savedId, baseline, preview, pendingId, canReview, load, review, save, reconcile, saveImage } = useGeneratedSceneSave(props.source)
const dialog = ref<HTMLElement | null>(null)
const router = useRouter(), store = useSceneStore()
const original = JSON.stringify([title.value, story.value, rating.value])
const dirty = () => !savedId.value && (JSON.stringify([title.value, story.value, rating.value]) !== original
  || compositionEdited.value || !attachImage.value)
const releaseMaintenance = registerMaintenanceParticipant(() => {
  if (saving.value || pendingId.value || dirty()) throw new Error('UNSAVED_SCENE_FORM')
})
onBeforeUnmount(releaseMaintenance)
async function canClose() {
  if (saving.value) return false
  const unresolvedId = pendingId.value
  if (unresolvedId) {
    const accepted = await confirmAction({ title: '关闭尚未确认的保存？', message: `原编号：${unresolvedId}。关闭不会撤销可能已经完成的保存，并会丢失本窗口的核对信息。请记下编号，到原内容库确认；重新打开再保存可能产生重复场景。`, confirmLabel: '仍然关闭' })
    return accepted && !saving.value && pendingId.value === unresolvedId
  }
  const accepted = !dirty() || await confirmAction({ title: '放弃这次新增场景？', message: '已填写的信息尚未保存，原来的成片不受影响。', confirmLabel: '放弃新增' })
  return accepted && !saving.value && !pendingId.value
}
async function close() {
  if (await canClose()) emit('close')
}
onBeforeRouteLeave(canClose)
useFocusTrap(dialog, () => true, { onEscape: () => { void close() } })
async function openMaintenance() { const id = savedId.value; emit('close'); await router.push({ path: '/scene-manager', query: { created: id } }) }
const characterName = computed(() => store.popularCharacters.find(item => item.id === props.source.recipe.characterId)?.displayName
  || ({ nene: '绫地宁宁', natsume: '四季夏目', triad: '宁宁与夏目' }[props.source.recipe.character || ''] || props.source.recipe.characterId || '原角色'))
const outfitName = computed(() => store.popularCharacters.find(item => item.id === props.source.recipe.characterId)?.outfits
  .find(item => item.id === props.source.recipe.outfitId)?.name || props.source.recipe.outfitId)
const engineName = ({ anima: 'Anima', krea2: 'Krea 2', sd: 'SD' }[props.source.recipe.engine || 'sd'])
const ratingOptions = [{ value: '', label: '请选择画面分级' }, { value: 'All', label: '全年龄' }, { value: 'R15', label: 'R15' }, { value: 'R18', label: 'R18' }]
const compositionOptions = [{ value: 'single', label: '单人画面' }, { value: 'group', label: '多人同框' }, { value: 'triptych', label: '三格叙事' }]
</script>

<style scoped>
.overlay { inset:var(--desktop-chrome-height,0px) 0 0; }
.generated-scene-dialog { display:flex; flex-direction:column; max-height:min(84dvh,720px,calc(100dvh - var(--desktop-chrome-height,0px) - 2 * var(--s-4))); min-width:0; padding:0; overflow:hidden; }
.generated-scene-dialog > .modal-head { flex:none; margin:0; padding:var(--s-4) var(--s-5); border-bottom:1px solid var(--border-soft); }
.modal-head h2 { min-width:0; overflow-wrap:anywhere; }
.modal-head > button { flex:none; }
.generated-scene-body { min-height:0; padding:var(--s-5); overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; scroll-padding-block:var(--s-3); }
.generated-scene-dialog > .modal-actions { flex:none; margin:0; padding:var(--s-3) var(--s-5); border-top:1px solid var(--border-soft); }
.generated-scene-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); gap: var(--s-5); }
.generated-scene-preview { width: 100%; max-height: 360px; object-fit: contain; border-radius: var(--radius-md); background: var(--bg-deep); }
.generated-scene-fields { display: grid; gap: var(--s-3); min-width: 0; }
.generated-scene-note { color: var(--text-secondary); font-size: var(--fs-body-sm); line-height: 1.7; margin: 0; }
.generated-scene-check { display: flex; gap: var(--s-2); align-items: center; color: var(--text-primary); }
.generated-scene-details { margin-top: var(--s-4); }
.generated-scene-details summary { cursor: pointer; padding-block: var(--s-2); color: var(--text-secondary); }
.generated-scene-details .form-group { margin-block: var(--s-3); }
.generated-scene-review { padding: var(--s-3); margin-top: var(--s-3); background: var(--bg-surface); border: 1px solid var(--border-soft); border-radius: var(--radius-md); color: var(--text-primary); }
.generated-scene-error { color: var(--danger-text); }
.generated-scene-success { color: var(--success-text); line-height: 1.7; }
@media (max-width: 640px) { .generated-scene-layout { grid-template-columns: minmax(0, 1fr); } .generated-scene-preview { max-height: 180px; } }
</style>
