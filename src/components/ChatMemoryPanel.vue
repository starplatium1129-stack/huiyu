<template>
  <section class="chat-memory-panel room-tool-panel" aria-labelledby="chatMemoryTitle">
    <header class="room-tool-heading">
      <div>
        <h2 id="chatMemoryTitle">{{ chatRoomMemoryText('title', { characterName }) }}</h2>
      </div>
      <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomMemoryText('close')" @click="close"><ArchiveIcon name="close" /></button>
    </header>
    <div class="room-tool-body">
      <section v-if="characterId" class="story-summary-card" aria-labelledby="storySummaryHeading">
        <div class="story-summary-head">
          <h3 id="storySummaryHeading">{{ chatRoomMemoryText('recap') }}</h3>
          <span v-if="summaryState.updatedAt" class="story-summary-time">{{ chatRoomMemoryText('updated', { value: new Date(summaryState.updatedAt).toLocaleString(uiLocale) }) }}</span>
        </div>
        <ToggleSwitch :model-value="summaryState.autoEnabled" :disabled="summaryBusy" :label="chatRoomMemoryText('auto')" @update:model-value="toggleAutoSummary">{{ chatRoomMemoryText('auto') }}</ToggleSwitch>
        <label class="sr-only" for="story-summary-editor">{{ chatRoomMemoryText('editRecap') }}</label>
        <textarea
          id="story-summary-editor"
          v-model="summaryDraft"
          class="textarea story-summary-textarea"
          maxlength="3000"
          rows="4"
          :placeholder="chatRoomMemoryText('recapHint')"
        />
        <div class="story-summary-actions">
          <span class="story-summary-count">{{ summaryDraft.length }} / 3000</span>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            :disabled="summaryBusy || !canGenerateSummary"
            @click="generateSummaryNow"
          >
            {{ summaryGenerating ? chatRoomMemoryText('generating') : summaryDraft.trim() ? chatRoomMemoryText('update') : chatRoomMemoryText('generate') }}
          </button>
          <button type="button" class="btn btn-ghost btn-sm" :disabled="summaryBusy" @click="submitSummary('manual', { text: summaryDraft })">{{ chatRoomMemoryText('saveRecap') }}</button>
          <button v-if="summaryDraft.trim() || summaryState.text" type="button" class="btn btn-quiet btn-sm" :disabled="summaryBusy" @click="submitSummary('clear', null)">{{ chatRoomMemoryText('clear') }}</button>
        </div>
        <p v-if="summaryMessage || rawSummaryError || autoSummaryError" class="story-summary-status" role="status">{{ (summaryMessage && chatRoomMemoryText(summaryMessage)) || rawSummaryError || chatRoomMemoryText('lastError', { autoSummaryError: autoSummaryError ?? '' }) }}</p>
      </section>

      <div v-if="items.length" class="memory-search-bar">
        <label class="sr-only" for="memory-recall-query">{{ chatRoomMemoryText('test') }}</label>
        <input id="memory-recall-query" v-model="query" class="input" :placeholder="`${chatRoomMemoryText('test')} · ${chatRoomMemoryText('query')}`" maxlength="1200" />
        <span v-if="query.trim()" class="memory-match-count" role="status">{{ recalled.length ? chatRoomMemoryText('matchCount', { length: recalled.length }) : chatRoomMemoryText('noMatches') }}</span>
      </div>
      <div v-if="!items.length" class="memory-empty">{{ chatRoomMemoryText('empty') }}</div>
      <div v-else class="memory-list">
        <article v-for="{ item, row } in editableItems" :key="item.id" class="memory-item">
          <input v-model="row.topic" @input="markEdited(item.id, 'topicDirty')" class="input" maxlength="40" :aria-label="chatRoomMemoryText('topic', { value: item.topic || chatRoomMemoryText('uncategorized') })" :placeholder="chatRoomMemoryText('topicHint')" />
          <textarea v-model="row.text" @input="markEdited(item.id, 'textDirty')" class="textarea" maxlength="240" rows="2" :aria-label="chatRoomMemoryText('edit', { text: item.text })"></textarea>
          <small>{{ new Date(item.updatedAt).toLocaleString(uiLocale) }} · {{ item.sourceMid ? chatRoomMemoryText('pinnedSource') : chatRoomMemoryText('manualSource') }}{{ recalled.includes(item.id) ? chatRoomMemoryText('recalled') : '' }}</small>
          <div>
            <span>{{ row.text.length }} / 240</span>
            <button type="button" class="btn btn-ghost btn-sm" :aria-disabled="row.saving || row.deleting || undefined" :aria-busy="row.saving" @click="save(item.id)">{{ row.saving ? chatRoomMemoryText('saving') : chatRoomMemoryText('save') }}</button>
            <button type="button" class="btn btn-quiet btn-sm" :aria-disabled="row.saving || row.deleting || undefined" :aria-busy="row.deleting" @click="requestDelete(item.id)">{{ chatRoomMemoryText('deleteAction') }}</button>
          </div>
          <p v-if="row.message" role="status">{{ chatRoomMemoryText(row.message) }}</p>
        </article>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { uiLocale } from '@/i18n/runtime'
import { chatRoomMemoryText, type ChatRoomMemoryMessageKey } from '@/i18n/chatRoomMemory'

import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import { storySummaryBatch } from '@/utils/chatStorySummaryBatch'
import { confirmAction } from '@/composables/useConfirm'
import type { ChatProvider } from '@/composables/chat/chatStorageState'
import type { ChatMemoryItem } from '@/utils/chatMemory'
import { normalizeChatMemoryText } from '@/utils/chatMemoryCore'
import { selectChatFacts } from '@/utils/chatMemoryCore'
import {
  getStorySummary,
  requestStorySummary,
  queueStorySummary,
  subscribeStorySummary,
} from '@/utils/chatStorySummary'

export interface SummaryContext {
  provider: ChatProvider
  model: string
  hostConfig: boolean
  api?: { baseUrl: string; model: string; apiKey: string }
  chatgptClientId?: string
  strataProfile?: string
  userName: string
  messages: ReadonlyArray<{ mid: string; role: 'user' | 'assistant'; content: string }>
}

const props = defineProps<{
  items: ChatMemoryItem[]
  characterName: string
  characterId?: string
  branchId?: string
  summaryContext?: SummaryContext
  autoSummaryError?: string
  saveMemory: (id: string, text: string, topic: string) => Promise<boolean>
  deleteMemory: (id: string) => Promise<boolean>
}>()
const emit = defineEmits<{
  close: []
}>()

const branch = computed(() => props.branchId || 'main')
const summaryState = ref(props.characterId ? getStorySummary(props.characterId, branch.value) : {
  text: '',
  summarizedThroughMid: '',
  autoEnabled: true,
  updatedAt: 0,
})
const summaryDraft = ref(summaryState.value.text)
const summaryGenerating = ref(false)
const summaryMessage = ref<ChatRoomMemoryMessageKey | ''>('')
const rawSummaryError = ref('')
const successMessage = {
  manual: 'savedRecap',
  clear: 'clearedRecap',
  generated: 'updatedRecap',
  toggle: 'savedToggle',
} as const
type SummaryAction = keyof typeof successMessage
const summarySaving = ref(false)
const summaryBusy = computed(() => summaryGenerating.value || summarySaving.value)
let summaryAbort: AbortController | null = null
let summaryDraftRevision = 0

const canGenerateSummary = computed(() => Boolean(
  props.summaryContext
  && props.summaryContext.provider !== 'muse'
  && props.summaryContext.messages.some(m => typeof m.content === 'string' && m.content.trim()),
))

watch(summaryDraft, () => {
  summaryDraftRevision++
  if (!summarySaving.value) { summaryMessage.value = ''; rawSummaryError.value = '' }
}, { flush: 'sync' })
watch([() => props.characterId, branch], ([charId, activeBranch]) => {
  summaryDraftRevision++
  summaryAbort?.abort()
  summaryAbort = null
  summaryGenerating.value = false
  summarySaving.value = false
  const next = charId ? getStorySummary(charId, activeBranch) : {
    text: '', summarizedThroughMid: '', autoEnabled: true, updatedAt: 0,
  }
  summaryState.value = next
  summaryDraft.value = next.text
  summaryMessage.value = ''; rawSummaryError.value = ''
}, { flush: 'sync' })

const unsubscribeSummary = subscribeStorySummary(() => {
  if (!props.characterId || summarySaving.value) return
  const previous = summaryState.value, next = getStorySummary(props.characterId, branch.value)
  if (next.text === previous.text && next.autoEnabled === previous.autoEnabled
    && next.summarizedThroughMid === previous.summarizedThroughMid && next.updatedAt === previous.updatedAt) return
  if (summaryDraft.value === previous.text) summaryDraft.value = next.text
  summaryMessage.value = ''; rawSummaryError.value = ''
  summaryState.value = next
  if (summaryAbort) { summaryAbort.abort(); summaryAbort = null; summaryGenerating.value = false }
})
onScopeDispose(unsubscribeSummary)

function toggleAutoSummary(enabled: boolean) {
  summaryAbort?.abort()
  summaryAbort = null
  summaryGenerating.value = false
  void submitSummary('toggle', { autoEnabled: enabled })
}

async function submitSummary(kind: SummaryAction, patch: Parameters<typeof queueStorySummary>[2]) {
  if (!props.characterId || disposed || summaryBusy.value) return
  const targetCharId = props.characterId, targetBranch = branch.value
  const revision = summaryDraftRevision
  summarySaving.value = true
  summaryMessage.value = 'savingStatus'
  rawSummaryError.value = ''
  try {
    const write = queueStorySummary(targetCharId, targetBranch, patch)
    await write.receipt.confirm()
    if (disposed || props.characterId !== targetCharId || branch.value !== targetBranch) return
    const next = getStorySummary(targetCharId, targetBranch)
    summaryState.value = next
    if (kind !== 'toggle' && revision === summaryDraftRevision) summaryDraft.value = next.text
    summaryMessage.value = successMessage[kind]
  } catch {
    if (!disposed && props.characterId === targetCharId && branch.value === targetBranch) {
      summaryState.value = getStorySummary(targetCharId, targetBranch)
      summaryMessage.value = 'notSaved'
    }
  } finally {
    if (!disposed) summarySaving.value = false
  }
}

async function generateSummaryNow() {
  const targetCharId = props.characterId, targetBranch = branch.value, context = props.summaryContext
  if (!targetCharId || !context || disposed || summaryBusy.value) return
  const saved = getStorySummary(targetCharId, targetBranch)
  const draft = summaryDraft.value.trim()
  const cursor = draft === saved.text ? saved.summarizedThroughMid : ''
  let batch = storySummaryBatch(context.messages, cursor)
  if (!batch.throughMid && cursor) {
    const recent = context.messages.filter(m => typeof m.content === 'string' && m.content.trim()).slice(-8)
    batch = { messages: storySummaryBatch(recent, '').messages, throughMid: cursor }
  }
  if (!batch.messages.length) {
    summaryMessage.value = 'noMessages'
    return
  }
  const requestRevision = summaryDraftRevision
  summaryAbort?.abort()
  const controller = new AbortController()
  const isCurrent = () => !controller.signal.aborted && !disposed && props.characterId === targetCharId
    && branch.value === targetBranch && summaryDraftRevision === requestRevision
  summaryAbort = controller
  summaryGenerating.value = true
  summaryMessage.value = ''; rawSummaryError.value = ''
  try {
    const generated = await requestStorySummary({
      ...context,
      characterName: props.characterName,
      existingSummary: draft,
      reconcileConflict: Boolean(saved.needsReconcile),
      messages: batch.messages,
      signal: controller.signal,
    })
    if (!isCurrent()) return
    summaryGenerating.value = false
    summaryDraft.value = generated
    await submitSummary('generated', { text: generated, summarizedThroughMid: batch.throughMid, coverageVerified: true })
  } catch (error) {
    if (isCurrent()) {
      if (error instanceof Error) rawSummaryError.value = error.message
      else summaryMessage.value = 'generateError'
    }
  } finally {
    if (summaryAbort === controller) {
      summaryAbort = null
      summaryGenerating.value = false
    }
  }
}

interface MemoryDraft {
  text: string
  topic: string
  textDirty: boolean
  topicDirty: boolean
  saving: boolean
  deleting: boolean
  message: ChatRoomMemoryMessageKey | ''
}
const rows = reactive(new Map<string, MemoryDraft>())
const editableItems = computed(() => props.items.map(item => ({ item, row: rows.get(item.id)! })))
const query = ref('')
const recalled = computed(() => selectChatFacts({ version: 1, byCharacter: { selected: props.items } }, 'selected', query.value).map(result => result.item.id))
let disposed = false
let confirmation: AbortController | null = null
function cancelDelete() { confirmation?.abort(); confirmation = null }
function close() { disposed = true; cancelDelete(); summaryAbort?.abort(); emit('close') }
onScopeDispose(() => { disposed = true; cancelDelete(); summaryAbort?.abort() })
watch(() => props.items, cancelDelete, { deep: true, flush: 'sync' })

watch(() => props.items, items => {
  const ids = new Set(items.map(item => item.id))
  for (const id of rows.keys()) if (!ids.has(id)) rows.delete(id)
  for (const item of items) {
    const row = rows.get(item.id)
    if (!row) {
      rows.set(item.id, { text: item.text, topic: item.topic || '', textDirty: false, topicDirty: false, saving: false, deleting: false, message: '' })
      continue
    }
    if (!row.textDirty) row.text = item.text
    if (!row.topicDirty) row.topic = item.topic || ''
  }
}, { deep: true, immediate: true, flush: 'sync' })

function markEdited(id: string, field: 'textDirty' | 'topicDirty') {
  const row = rows.get(id)
  if (!row) return
  row[field] = true
  row.message = ''
}
function ownsRow(id: string, row: MemoryDraft) { return !disposed && rows.get(id) === row }

async function save(id: string) {
  const row = rows.get(id)
  if (!row || disposed || row.saving || row.deleting) return
  const text = normalizeChatMemoryText(row.text)
  if (!text) { row.message = 'emptyMemory'; return }
  const topic = normalizeChatMemoryText(row.topic).slice(0, 40)
  row.text = text; row.topic = topic
  row.saving = true; row.message = ''
  row.textDirty = true; row.topicDirty = true
  try {
    const saved = await props.saveMemory(id, text, topic)
    if (!ownsRow(id, row)) return
    if (!saved) { row.message = 'saveUnconfirmed'; return }
    if (row.text === text) row.textDirty = false
    if (row.topic === topic) row.topicDirty = false
    row.message = row.textDirty || row.topicDirty ? 'memoryNewEdits' : 'savedMemory'
  } catch {
    if (ownsRow(id, row)) row.message = 'saveUnconfirmed'
  } finally {
    if (ownsRow(id, row)) row.saving = false
  }
}

async function requestDelete(id: string) {
  const fact = props.items.find(item => item.id === id)
  const row = rows.get(id)
  if (!fact || !row || disposed || row.saving || row.deleting || confirmation) return
  const controller = new AbortController()
  confirmation = controller
  row.deleting = true
  try {
    const confirmed = await confirmAction({
      title: chatRoomMemoryText('confirmDelete'),
      message: fact.text,
      confirmLabel: chatRoomMemoryText('deleteMemory'),
      danger: true,
      signal: controller.signal,
    })
    if (confirmation === controller) confirmation = null
    if (!confirmed || controller.signal.aborted || !ownsRow(id, row) || row.saving) return
    row.message = ''
    const deleted = await props.deleteMemory(id)
    if (!deleted && ownsRow(id, row)) row.message = 'deleteUnconfirmed'
  } catch {
    if (ownsRow(id, row)) row.message = 'deleteUnconfirmed'
  } finally {
    if (confirmation === controller) confirmation = null
    if (ownsRow(id, row)) row.deleting = false
  }
}
</script>

<style scoped>
.memory-search-bar { display:flex; align-items:center; gap:var(--s-2); min-width:0; }
.memory-search-bar .input { flex:1 1 auto; min-width:0; }
.memory-match-count { flex:none; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-sans); white-space:nowrap; }
.memory-empty { padding:var(--s-4); border:1px dashed var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); text-align:center; }
.memory-list { min-width:0; display:grid; gap:var(--s-3); }
.memory-item { min-width:0; display:grid; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.memory-item > div { display:flex; align-items:center; flex-wrap:wrap; justify-content:flex-end; gap:var(--s-2); }
.memory-item > div span { margin-right:auto; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
</style>
<style scoped>
.story-summary-card { display:grid; gap:var(--s-2); margin-bottom:var(--s-4); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.story-summary-head { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:var(--s-2); }
.story-summary-head h3 { margin:0; font:600 var(--fs-body-sm)/1.3 var(--font-sans); color:var(--text-primary); }
.story-summary-time { color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-sans); }
.story-summary-desc { margin:0; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); }
@supports (field-sizing:content) {
  .story-summary-textarea { field-sizing:content; resize:none; min-block-size:4lh; max-block-size:14lh; }
}
.story-summary-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:var(--s-2); }
.story-summary-count { margin-right:auto; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-mono); }
.story-summary-status { margin:0; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); }
</style>
