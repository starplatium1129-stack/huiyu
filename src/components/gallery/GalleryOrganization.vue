<template>
  <section v-if="active || canUndo || busy || message || error" ref="region" class="gallery-organization" aria-label="整理所选作品" tabindex="-1">
    <div class="organization-actions">
      <button v-if="active" class="btn btn-ghost btn-sm" type="button" :disabled="!ids.length || busy" :aria-expanded="opened" @click="opened = !opened"><ArchiveIcon name="book" />整理画册与标签</button>
      <button v-if="active" class="btn btn-ghost btn-sm" type="button" :disabled="!ids.length || busy || !!pendingProject" @click="opened = true; albumChoice = 'new'"><ArchiveIcon name="book" />新建画册</button>
      <button v-if="canUndo" class="btn btn-ghost btn-sm" type="button" :disabled="busy" @click="fromRegion(undo)"><ArchiveIcon name="refresh" />撤销本次整理</button>
      <button v-if="busy && !stopping" class="btn btn-ghost btn-sm" type="button" @click="fromRegion(stop)">停止后续整理</button>
      <p v-if="message" role="status">{{ message }}</p>
      <p v-else-if="active && opened && edited && hasChange && !tagError && !busy" role="status">当前更改尚未应用</p>
    </div>
    <p v-if="error" ref="saveError" class="organization-error" role="alert">{{ error }}</p>
    <form v-if="active && opened" v-content-motion:up="opened" class="organization-form" :class="{ 'is-creating': albumChoice === 'new' }" @submit.prevent="submit">
      <div class="organization-field"><span>画册归属</span><StudioSelect v-model="albumChoice" label="整理到画册" :disabled="busy || !!pendingProject" :options="albumOptions" /></div>
      <label v-if="albumChoice === 'new'" class="organization-field"><span>画册名称</span><input v-model="albumTitle" class="input" placeholder="例如：秋日手记" :maxlength="ARTWORK_PROJECT_TITLE_LIMIT" :disabled="busy || !!pendingProject" autocomplete="off" required /></label>
      <label class="organization-field"><span>添加整理标签</span>
        <input v-model="addText" class="input" placeholder="例如：壁纸、春日系列" :disabled="busy" autocomplete="off"
          :aria-invalid="tagError?.field === 'add' || undefined" :aria-describedby="tagError?.field === 'add' ? tagErrorId : undefined" />
      </label>
      <label class="organization-field"><span>移除整理标签</span>
        <input v-model="removeText" class="input" placeholder="标签用逗号分隔" :disabled="busy" autocomplete="off"
          :aria-invalid="tagError?.field === 'remove' || undefined" :aria-describedby="tagError?.field === 'remove' ? tagErrorId : undefined" />
      </label>
      <button class="btn btn-primary" type="submit" :disabled="busy || !ids.length || !hasChange || overLimit || !!tagError">{{ busy ? '正在保存…' : albumChoice === 'new' ? `创建画册并加入 ${ids.length} 幅作品` : `整理 ${ids.length} 幅作品` }}</button>
      <p v-if="tagError" ref="inputError" :id="tagErrorId" class="organization-error organization-note" role="alert">{{ tagError.message }}</p>
      <p v-if="overLimit" class="organization-error organization-note" role="alert">一次最多整理 {{ ARTWORK_ORGANIZATION_SELECTION_LIMIT.toLocaleString('zh-CN') }} 幅作品，请分批选择以保留完整撤销记录。</p>
      <p class="organization-note">加入新手动画册会移出原手动画册。</p>
    </form>
  </section>
</template>
<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, useId, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { captureGallerySource, type GalleryProject } from '@/composables/gallery/galleryStorage'
import type { ArtworkProjectRecord } from '@/application/artwork/artworkRepository'
import {
  ARTWORK_ORGANIZATION_BATCH_SIZE, ARTWORK_ORGANIZATION_SELECTION_LIMIT, collectionTags, normalizeArtworkOrganization,
  type ArtworkOrganizationChange, type ArtworkOrganizationId, type ArtworkOrganizationReceipt, type ArtworkOrganizationRequest,
} from '@/application/artwork/organization'
import { ARTWORK_PROJECT_TITLE_LIMIT, normalizeNewArtworkProject, type ArtworkProjectDraft } from '@/application/artwork/projects'
const props = defineProps<{ active: boolean; ids: ArtworkOrganizationId[]; projects: GalleryProject[] }>()
const emit = defineEmits<{ changed: [changes: ArtworkOrganizationChange[]]; reconcile: [] }>()
const region = ref<HTMLElement | null>(null)
function fromRegion(action: () => unknown) { region.value?.focus({ preventScroll: true }); return action() }
const opened = ref(false), albumChoice = ref('keep'), albumTitle = ref(''), addText = ref(''), removeText = ref('')
const busy = ref(false), stopping = ref(false), message = ref(''), error = ref('')
const receipts = shallowRef<ArtworkOrganizationReceipt[]>([])
const canUndo = ref(false)
const pendingProject = shallowRef<ArtworkProjectDraft | null>(null)
const createdProject = shallowRef<ArtworkProjectRecord | null>(null)
const tagsFromInput = (text: string) => collectionTags(text.split(/[,，;；\n]/))
const tagErrorId = useId()
const tags = computed(() => ({ add: tagsFromInput(addText.value), remove: tagsFromInput(removeText.value) }))
const firstId = computed(() => props.ids[0])
const tagError = computed(() => {
  // Creating an album and assigning works are separate writes. Validate the
  // shared tag payload against a real selected ID before either can start.
  const id = firstId.value
  if (id === undefined) return null
  for (const field of ['add', 'remove'] as const) {
    const values = tags.value[field]
    if (!values.length) continue
    try { normalizeArtworkOrganization({ ids: [id], collectionTags: { [field]: values } }) }
    catch (failure) {
      const label = field === 'add' ? '添加标签' : '移除标签'
      return { field, message: label + '：' + (failure instanceof Error ? failure.message : '请检查整理标签') }
    }
  }
  return null
})
const inputError = ref<HTMLElement | null>(null), saveError = ref<HTMLElement | null>(null)
// The selection dock scrolls independently on short screens. Reveal the
// warning once, without taking focus or following every subsequent keystroke.
watch([() => tagError.value?.field, error], ([field, failure]) => {
  if (!region.value?.contains(document.activeElement)) return
  const warning = field ? inputError.value : failure ? saveError.value : null
  warning?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
}, { flush: 'post' })
const edited = ref(false)
watch([albumChoice, albumTitle, addText, removeText], () => {
  if (busy.value) return
  message.value = ''
  edited.value = true
}, { flush: 'sync' })
const stop = () => { stopping.value = true }
onScopeDispose(stop)
async function apply(input: Omit<ArtworkOrganizationRequest, 'ids'>, newProjectTitle?: string) {
  if (busy.value) return
  const ids = props.ids.slice()
  if (!ids.length) return
  if (ids.length > ARTWORK_ORGANIZATION_SELECTION_LIMIT) { error.value = `一次最多整理 ${ARTWORK_ORGANIZATION_SELECTION_LIMIT.toLocaleString('zh-CN')} 幅作品，请分批选择以保留完整撤销记录`; return }
  busy.value = true; stopping.value = false; error.value = ''; message.value = ''
  const source = captureGallerySource()
  let reconcile = newProjectTitle !== undefined
  let handled = 0, created = false
  try {
    const organizationInput = structuredClone(input)
    if (newProjectTitle !== undefined) {
      const draft = pendingProject.value ?? normalizeNewArtworkProject({ id: `album-${crypto.randomUUID()}`, title: newProjectTitle })
      pendingProject.value = { id: draft.id, title: draft.title }
      message.value = '正在新建画册…'
      const project = await source.repository.createProject(pendingProject.value)
      if (!source.isCurrent()) return
      created = true
      createdProject.value = project
      pendingProject.value = null
      albumChoice.value = `album:${project.id}`
      message.value = '画册已创建，正在整理作品…'
      organizationInput.projectId = project.id
    }
    for (let start = 0; start < ids.length && !stopping.value; start += ARTWORK_ORGANIZATION_BATCH_SIZE) {
      if (!source.isCurrent()) return
      const receipt = await source.repository.organizeArtworks({ ...organizationInput, ids: ids.slice(start, start + ARTWORK_ORGANIZATION_BATCH_SIZE) })
      if (!source.isCurrent()) return
      if (receipt.changes.length) {
        // Only confirmed changes replace the previous action's undo authority.
        receipts.value = [...(handled ? receipts.value : []), receipt]
        handled += receipt.changes.length
        canUndo.value = true
        emit('changed', receipt.changes)
        reconcile ||= Boolean(source.repository.readGalleryPage)
      }
      message.value = `已整理 ${handled} 幅作品`
    }
    if (stopping.value && !handled) message.value = created ? '画册已创建，已停止加入作品' : '已停止整理，没有修改作品'
    else message.value = stopping.value ? `已停止后续整理；已完成 ${handled} 幅，可撤销` : handled ? `已整理 ${handled} 幅作品，可撤销本次整理` : '所选作品已使用这些画册与标签'
  } catch (failure) {
    reconcile = true
    if (!handled) message.value = ''
    const reason = failure instanceof Error ? failure.message : '作品整理未确认'
    const progress = pendingProject.value ? '；请重试本次创建' : handled ? `；已完成 ${handled} 幅，可先撤销` : ''
    error.value = (created ? '画册已创建，作品整理未确认：' : '') + reason + progress
  } finally {
    if (reconcile && source.isCurrent()) emit('reconcile')
    source.release()
    busy.value = false
  }
}
async function undo() {
  if (busy.value || !canUndo.value) return
  busy.value = true; error.value = ''; message.value = ''
  const source = captureGallerySource()
  let reconcile = false
  let restored = 0, skipped = 0
  const remaining = [...receipts.value]
  try {
    while (remaining.length) {
      if (!source.isCurrent()) return
      const receipt = remaining.at(-1)!
      const result = await source.repository.undoArtworkOrganization(receipt)
      if (!source.isCurrent()) return
      restored += result.restored; skipped += result.skipped
      remaining.pop(); receipts.value = [...remaining]
      if (result.restored === receipt.changes.length) {
        emit('changed', receipt.changes.toReversed().map(({ id, before, after }) => ({ id, before: after, after: before })))
      }
      // A partial undo only returns counts; it cannot identify the restored artworks.
      reconcile ||= result.restored !== receipt.changes.length || Boolean(source.repository.readGalleryPage)
    }
    canUndo.value = false
    message.value = `已撤销 ${restored} 幅作品的整理${skipped ? `；${skipped} 幅已有新修改或已移出作品册，保持现状` : ''}`
  } catch (failure) {
    reconcile = true
    error.value = failure instanceof Error ? failure.message : '撤销尚未确认，可重试本次撤销'
  } finally {
    if (reconcile && source.isCurrent()) emit('reconcile')
    source.release()
    busy.value = false
  }
}
const availableProjects = computed(() => {
  const project = createdProject.value
  return !project || props.projects.some(value => value.id === String(project.id)) ? props.projects
    : [...props.projects, { id: String(project.id), recordId: project.id, title: String(project.title), history_ids: [] }]
})
const albumOptions = computed(() => [{ value: 'keep', label: '保留当前画册' }, { value: 'new', label: '新建画册…' }, { value: 'remove', label: '移出所有画册' },
  ...availableProjects.value.filter(project => !project.smartRule).map(project => ({ value: `album:${project.id}`, label: project.title }))])
const hasChange = computed(() => albumChoice.value === 'new' ? !!albumTitle.value.trim()
  : albumChoice.value !== 'keep' || !!tags.value.add.length || !!tags.value.remove.length)
const overLimit = computed(() => props.ids.length > ARTWORK_ORGANIZATION_SELECTION_LIMIT)
async function submit() {
  if (busy.value || !props.ids.length || !hasChange.value || overLimit.value || tagError.value) return
  const { add, remove } = tags.value
  const input: Omit<ArtworkOrganizationRequest, 'ids'> = {}
  if (albumChoice.value === 'remove') input.projectId = null
  else if (albumChoice.value !== 'keep' && albumChoice.value !== 'new') {
    const project = availableProjects.value.find(value => `album:${value.id}` === albumChoice.value)
    if (!project) { error.value = '画册已不存在，请重新选择'; return }
    input.projectId = project.recordId ?? project.id
  }
  if (add.length || remove.length) input.collectionTags = { add, remove }
  edited.value = false
  await fromRegion(() => apply(input, albumChoice.value === 'new' ? albumTitle.value : undefined))
}
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.gallery-organization { @apply tw:w-full tw:min-w-0 tw:rounded-md; border:1px solid var(--border-soft); padding:var(--s-3); margin-bottom:var(--s-3); background:var(--bg-surface); }
.gallery-organization:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.organization-actions { @apply tw:flex tw:items-center tw:flex-wrap tw:gap-s-2; }
.organization-actions p,.organization-note { @apply tw:m-0 tw:text-secondary tw:text-label-sm; }
.organization-form { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)) auto; align-items:end; gap:var(--s-3); margin-top:var(--s-3); }
.organization-form.is-creating { grid-template-columns:repeat(2,minmax(0,1fr)); }
.organization-form.is-creating > button { grid-column:1 / -1; justify-self:start; max-width:100%; white-space:normal; }
.organization-field { @apply tw:grid tw:gap-s-1 tw:min-w-0 tw:text-primary tw:text-label-sm; }
.organization-note { grid-column:1 / -1; line-height:var(--lh-body); }
.organization-error { @apply tw:text-warning-text tw:text-label-sm; margin:var(--s-2) 0 0; }
@media (max-width:1200px) { .organization-form { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@media (forced-colors:active) { .gallery-organization:focus-visible { outline:2px solid Highlight; outline-offset:2px; box-shadow:none; } }
</style>
