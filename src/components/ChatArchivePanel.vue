<template>
  <section class="chat-archive-panel room-tool-panel" aria-labelledby="chatArchiveTitle">
    <header class="room-tool-heading">
      <div>
        <h2 id="chatArchiveTitle">{{ chatRoomArchiveText('title') }}</h2>
      </div>
      <button class="btn btn-quiet btn-icon" type="button" :aria-label="chatRoomArchiveText('close')" @click="close"><ArchiveIcon name="close" /></button>
    </header>
    <div class="room-tool-body">
      <p>{{ chatRoomArchiveText('help') }}</p>

      <div class="archive-counts" role="list" :aria-label="chatRoomArchiveText('counts')">
        <span v-for="id in characterIds" :key="id" role="listitem">
          {{ characterName(id) }}：<strong>{{ counts[id] || 0 }}</strong>{{ chatRoomArchiveText('unit') }}</span>
      </div>

      <div v-if="!totalCount" class="archive-empty" role="status"><ArchiveIcon name="book" /><strong>{{ chatRoomArchiveText('empty') }}</strong></div>
      <div class="archive-actions" role="group" :aria-label="chatRoomArchiveText('manage')">
        <button class="btn btn-ghost btn-sm" type="button" :aria-disabled="exporting || undefined" :aria-busy="exporting" @click="exportJson">{{ chatRoomArchiveText('exportJson') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :aria-disabled="exporting || undefined" :aria-busy="exporting" @click="exportMarkdown">{{ chatRoomArchiveText('exportMarkdown') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" @click="pickArchive">{{ chatRoomArchiveText('importAction') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="!storage.archiveCount(activeChar)" :aria-disabled="restoring || undefined" :aria-busy="restoring" @click="restoreCurrent">{{ chatRoomArchiveText('merge') }}</button>
        <button class="btn btn-danger btn-sm" type="button" :disabled="!totalCount" :aria-disabled="clearing || undefined" :aria-busy="clearing" @click="clearArchive">{{ chatRoomArchiveText('clear') }}</button>
        <input ref="fileEl" class="archive-file-input" type="file" accept=".json,application/json" @change="onFile">
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { chatRoomArchiveText } from '@/i18n/chatRoomArchive'

import { downloadBlob } from "@/utils/artworkDownload"
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { getCompanionCharacter } from '@/utils/companionRegistry'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import { confirmAction } from '@/composables/useConfirm'

type ChatStorage = ReturnType<typeof useChatStorage>

const props = defineProps<{
  storage: ChatStorage
  activeChar: string
}>()

const emit = defineEmits<{
  close: []
  notice: [message: string, kind?: 'info' | 'warning' | 'error']
}>()

const fileEl = ref<HTMLInputElement>()
let fileRequest = 0, disposed = false
let context = new AbortController()
type ArchivePicker = { input: HTMLInputElement; owner: AbortController; storage: ChatStorage; revision: string; request: number; release: () => void }
let picker: ArchivePicker | undefined
const exporting = ref(false), restoring = ref(false), clearing = ref(false)
function invalidate() {
  ++fileRequest
  context.abort()
  context = new AbortController()
  exporting.value = false; restoring.value = false; clearing.value = false
}
function close() { invalidate(); emit('close') }
watch(() => [props.storage, props.activeChar, props.storage.branchId(props.activeChar)], invalidate, { flush: 'sync' })
onScopeDispose(() => { disposed = true; invalidate(); picker?.release() })
const characterIds = computed(() => Object.keys(counts.value))

function characterName(id: string) {
  return getCompanionCharacter(id)?.name || id
}

const counts = computed(() => props.storage.archiveCount())
const totalCount = computed(() => Object.values(counts.value).reduce((sum, n) => sum + n, 0))

function download(name: string, content: string, mime: string) {
  downloadBlob(new Blob([content], { type: mime }), name)
}

async function exportArchive(format: 'json' | 'markdown') {
  if (disposed || exporting.value) return
  const owner = context, storage = props.storage, revision = chatResetRevision()
  const current = () => !disposed && !owner.signal.aborted && revision === chatResetRevision()
  exporting.value = true
  try {
    const content = await (format === 'json' ? storage.exportArchiveJson() : storage.exportArchiveMarkdown())
    if (!current()) return
    if (!totalCount.value) { emit('notice', chatRoomArchiveText('emptyNotice'), 'info'); return }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
    download(`aics-chat-archive-${stamp}.${format === 'json' ? 'json' : 'md'}`, content,
      format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8')
    emit('notice', chatRoomArchiveText('exported', { totalCount: totalCount.value }), 'info')
  } catch (error) { if (current()) emit('notice', chatRoomArchiveText('readError', { value: error instanceof Error ? error.message : chatRoomArchiveText('storageUnavailable') }), 'error') }
  finally { if (context === owner) exporting.value = false }
}
const exportJson = () => exportArchive('json')
const exportMarkdown = () => exportArchive('markdown')

function pickArchive() {
  const input = fileEl.value
  if (disposed || !input) return
  // Native change has no request ID; never reuse an unsettled chooser's input.
  if (picker) { emit('notice', chatRoomArchiveText('finishPicker'), 'info'); return }
  try {
    const selected: ArchivePicker = { input, owner: context, storage: props.storage,
      revision: chatResetRevision(), request: ++fileRequest,
      release() {
        input.removeEventListener('cancel', selected.release)
        if (picker === selected) picker = undefined
      },
    }
    picker = selected
    input.value = ''
    input.addEventListener('cancel', selected.release, { once: true })
    input.click()
  } catch {
    picker?.release()
    emit('notice', chatRoomArchiveText('pickerError'), 'error')
  }
}

async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const selected = picker?.input === input ? picker : undefined
  const file = input.files?.[0]
  input.value = ''
  selected?.release()
  if (!file || !selected) return
  const { request, storage, revision, owner } = selected
  const current = () => !disposed && !owner.signal.aborted && input === fileEl.value
    && request === fileRequest && storage === props.storage
  if (!current()) return
  if (revision !== chatResetRevision()) { emit('notice', chatRoomArchiveText('chatCleared'), 'warning'); return }
  if (file.size > 8 * 1024 * 1024) {
    emit('notice', chatRoomArchiveText('tooLarge'), 'error')
    return
  }
  try {
    const text = await file.text()
    if (!current()) return
    if (revision !== chatResetRevision()) { emit('notice', chatRoomArchiveText('chatCleared'), 'warning'); return }
    const added = await storage.importArchiveJson(text, () => current() && revision === chatResetRevision())
    if (!current()) return
    if (revision !== chatResetRevision()) { emit('notice', chatRoomArchiveText('chatCleared'), 'warning'); return }
    emit('notice', added ? chatRoomArchiveText('imported', { added }) : chatRoomArchiveText('noNew'), 'info')
  } catch (error) {
    if (current()) emit('notice', chatRoomArchiveText('readError', { value: error instanceof Error ? error.message : chatRoomArchiveText('fileError') }), 'error')
  }
}

async function restoreCurrent() {
  if (disposed || restoring.value) return
  const owner = context, storage = props.storage, character = props.activeChar
  const current = () => !disposed && !owner.signal.aborted
  restoring.value = true
  try {
    const added = await storage.restoreFromArchive(character, current)
    if (!current()) return
    emit('notice', added
      ? chatRoomArchiveText('merged', { added, value: characterName(character) })
      : chatRoomArchiveText('nothingToMerge'), 'info')
  } catch (error) {
    if (current()) emit('notice', chatRoomArchiveText('restoreError', { value: error instanceof Error ? error.message : chatRoomArchiveText('storageUnavailable') }), 'error')
  } finally { if (context === owner) restoring.value = false }
}

async function clearArchive() {
  if (disposed || clearing.value || !totalCount.value) return
  const owner = context, storage = props.storage, revision = chatResetRevision()
  const current = () => !disposed && !owner.signal.aborted && revision === chatResetRevision()
  clearing.value = true
  try {
    const confirmed = await confirmAction({
      title: chatRoomArchiveText('clearTitle'),
      message: chatRoomArchiveText('clearBody'),
      confirmLabel: chatRoomArchiveText('clear'),
      danger: true,
      signal: owner.signal,
    })
    if (!confirmed || !current()) return
    const cleared = await storage.clearArchive(undefined, current)
    if (!current()) return
    if (cleared) emit('notice', chatRoomArchiveText('cleared'), 'info')
    else emit('notice', chatRoomArchiveText('unconfirmed'), 'error')
  } catch (error) {
    if (current()) emit('notice', chatRoomArchiveText('clearError', { value: error instanceof Error ? error.message : chatRoomArchiveText('storageUnavailable') }), 'error')
  } finally { if (context === owner) clearing.value = false }
}
</script>

<style scoped>
.archive-counts { display:flex; flex-wrap:wrap; gap:var(--s-2); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-label) var(--font-sans); }
.archive-counts > span { min-width:0; max-width:100%; display:inline-flex; flex-wrap:wrap; align-items:center; gap:var(--s-1); padding:var(--s-1) var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-sm); background:var(--bg-base); overflow-wrap:anywhere; }
.archive-counts strong { color:var(--accent); }
.archive-empty { display:flex; align-items:center; gap:var(--s-3); padding:var(--s-4); border:1px dashed var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.archive-empty .archive-icon { flex:none; width:24px; height:24px; }
.archive-empty strong { font-weight:600; }
.archive-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); }
.archive-file-input { display:none; }
</style>
