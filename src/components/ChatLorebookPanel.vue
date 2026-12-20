<template>
  <section class="chat-lorebook-panel room-tool-panel" aria-labelledby="chatLorebookTitle">
    <header class="room-tool-heading">
      <div>
        <span class="clb-kicker">WORLD INFO & LOREBOOKS</span>
        <h2 id="chatLorebookTitle">{{ chatRoomLorebookText('title') }}</h2>
      </div>
      <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomLorebookText('close')" @click="emit('close')">
        <ArchiveIcon name="close" />
      </button>
    </header>

    <div class="room-tool-body clb-body">
      <section class="clb-global-bar" :aria-label="chatRoomLorebookText('scan')">
        <StudioSlider
          v-model="store.budget"
          class="clb-budget-slider"
          compact
          :label="chatRoomLorebookText('budget')"
          :unit="chatRoomLorebookText('unit')"
          :min="500"
          :max="16000"
          :step="500"
          @change="persist"
        />
        <ToggleSwitch v-model="store.recursive" :label="chatRoomLorebookText('recursive')" @update:model-value="persist">{{ chatRoomLorebookText('recursiveHint') }}</ToggleSwitch>
        <div class="clb-global-actions">
          <input ref="importInputRef" type="file" accept=".json,application/json" multiple hidden @change="onImportJson" />
          <button type="button" class="btn btn-primary btn-sm" @click="addBook">{{ chatRoomLorebookText('newBook') }}</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="importInputRef?.click()">{{ chatRoomLorebookText('importTavern') }}</button>
        </div>
      </section>

      <div v-if="!store.books.length" class="clb-empty">{{ chatRoomLorebookText('empty') }}</div>

      <template v-else>
        <div class="clb-book-tabs" role="group" :aria-label="chatRoomLorebookText('choose')">
          <button
            v-for="book in store.books"
            :key="book.id"
            type="button"
            class="clb-book-tab"
            :class="{ 'is-selected': book.id === selectedBookId, 'is-disabled': !book.enabled }"
            :aria-pressed="book.id === selectedBookId"
            @click="selectedBookId = book.id"
          >
            <strong>{{ book.name }}</strong>
            <span>{{ chatRoomLorebookText('entries', { value: book.scope === 'global' ? chatRoomLorebookText('global') : chatRoomLorebookText('characters', { length: book.characterIds.length }), length: book.entries.length }) }}</span>
          </button>
        </div>

        <section v-if="activeBook" class="clb-book-editor" :aria-label="chatRoomLorebookText('editBook')">
          <div class="clb-book-head">
            <input v-model="activeBook.name" class="input" maxlength="64" :aria-label="chatRoomLorebookText('name')" :placeholder="chatRoomLorebookText('name')" @input="scheduleSave" />
            <ToggleSwitch v-model="activeBook.enabled" :label="chatRoomLorebookText('enableBook')" @update:model-value="persist">{{ chatRoomLorebookText('enable') }}</ToggleSwitch>
            <button type="button" class="btn btn-ghost btn-sm" @click="exportBook(activeBook)">{{ chatRoomLorebookText('exportJson') }}</button>
            <button type="button" class="btn btn-quiet btn-sm" @click="removeBook(activeBook)">{{ chatRoomLorebookText('deleteAction') }}</button>
          </div>

          <input v-model="activeBook.description" class="input" maxlength="200" :aria-label="chatRoomLorebookText('description')" :placeholder="chatRoomLorebookText('optionalDescription')" @input="scheduleSave" />

          <div class="clb-scope-box">
            <div class="clb-scope-radios">
              <label>
                <input v-model="activeBook.scope" type="radio" value="global" @change="persist" />
                <span>{{ chatRoomLorebookText('globalHint') }}</span>
              </label>
              <label>
                <input v-model="activeBook.scope" type="radio" value="characters" @change="persist" />
                <span>{{ chatRoomLorebookText('specific') }}</span>
              </label>
            </div>
            <div v-if="activeBook.scope === 'characters'" class="clb-char-bindings">
              <button type="button" class="btn btn-ghost btn-sm" @click="toggleCharacterBinding(activeBook, characterId)">
                {{ activeBook.characterIds.includes(characterId) ? chatRoomLorebookText('unbind', { characterName }) : chatRoomLorebookText('bind', { characterName }) }}
              </button>
              <div class="clb-char-chips">
                <button
                  v-for="char in availableCharacters"
                  :key="char.id"
                  type="button"
                  class="clb-char-chip"
                  :class="{ 'is-bound': activeBook.characterIds.includes(char.id) }"
                  @click="toggleCharacterBinding(activeBook, char.id)"
                >
                  {{ char.name }}
                </button>
              </div>
            </div>
          </div>

          <div class="clb-entries-bar">
            <strong>{{ chatRoomLorebookText('entryList', { length: activeBook.entries.length }) }}</strong>
            <button ref="addEntryButton" type="button" class="btn btn-primary btn-sm" @click="addEntry(activeBook)">{{ chatRoomLorebookText('addEntry') }}</button>
          </div>

          <div :key="activeBook.id" ref="entryList" class="clb-entries-list">
            <details v-for="(entry, idx) in activeBook.entries" :key="entry.id" class="clb-entry-card" :open="idx === 0"
              @toggle="revealEntry($event, entry.id)">
              <summary class="clb-entry-summary" aria-keyshortcuts="ArrowUp ArrowDown Home End"
                @click="revealedEntries.add(entry.id)" @keydown.exact="navigateEntry($event, idx)">
                <span class="clb-dot" :class="{ 'is-on': entry.enabled }" aria-hidden="true" />
                <strong>{{ entry.comment || (entry.keys.length ? entry.keys.join(', ') : entry.constant ? chatRoomLorebookText('constantEntry') : chatRoomLorebookText('untitled')) }}</strong>
                <small>{{ chatRoomLorebookText('positionWeight', { value: positionLabel(entry.position, entry.depth), insertionOrder: entry.insertionOrder }) }}</small>
              </summary>
              <div v-if="idx === 0 || revealedEntries.has(entry.id)" class="clb-entry-body">
                <div class="clb-entry-row">
                  <input v-model="entry.comment" class="input" maxlength="64" :aria-label="chatRoomLorebookText('entryTitle')" :placeholder="chatRoomLorebookText('entryTitleHint')" @input="scheduleSave" />
                  <ToggleSwitch v-model="entry.enabled" :label="chatRoomLorebookText('enableEntry')" @update:model-value="persist">{{ chatRoomLorebookText('enable') }}</ToggleSwitch>
                  <button type="button" class="btn btn-quiet btn-sm" @click="removeEntry(activeBook, idx)">{{ chatRoomLorebookText('deleteAction') }}</button>
                </div>

                <label class="clb-field">
                  <span>{{ chatRoomLorebookText('keywords') }}</span>
                  <ChatLoreKeywordsInput v-model="entry.keys" :placeholder="chatRoomLorebookText('keywordExample')" @update:model-value="scheduleSave" />
                </label>

                <label v-if="entry.selective" class="clb-field">
                  <span>{{ chatRoomLorebookText('secondary') }}</span>
                  <ChatLoreKeywordsInput v-model="entry.secondaryKeys" :placeholder="chatRoomLorebookText('secondaryHint')" @update:model-value="scheduleSave" />
                </label>

                <div class="clb-flags-grid">
                  <label><input v-model="entry.constant" type="checkbox" @change="persist" />{{ chatRoomLorebookText('constant') }}</label>
                  <label><input v-model="entry.selective" type="checkbox" @change="persist" />{{ chatRoomLorebookText('selective') }}</label>
                  <label><input v-model="entry.useRegex" type="checkbox" @change="persist" />{{ chatRoomLorebookText('regex') }}</label>
                  <label><input v-model="entry.caseSensitive" type="checkbox" @change="persist" />{{ chatRoomLorebookText('caseSensitive') }}</label>
                  <label><input v-model="entry.wholeWords" type="checkbox" @change="persist" />{{ chatRoomLorebookText('wholeWords') }}</label>
                </div>

                <div class="clb-pos-grid">
                  <div class="clb-field">
                    <span>{{ chatRoomLorebookText('position') }}</span>
                    <StudioSelect :model-value="entry.position" :label="chatRoomLorebookText('position')" :options="positionOptions"
                      @update:model-value="entry.position = $event as LorebookPosition; persist()" />
                  </div>
                  <label v-if="entry.position === 'at_depth'" class="clb-field">
                    <span>{{ chatRoomLorebookText('depth') }}</span>
                    <input v-model.number="entry.depth" type="number" class="input" min="0" max="16" @change="persist" />
                  </label>
                  <label class="clb-field">
                    <span>{{ chatRoomLorebookText('weight') }}</span>
                    <input v-model.number="entry.insertionOrder" type="number" class="input" min="-9999" max="9999" @change="persist" />
                  </label>
                </div>

                <label class="clb-field">
                  <span>{{ chatRoomLorebookText('entryBody') }}</span>
                  <textarea
                    v-model="entry.content"
                    class="textarea clb-autosize"
                    rows="3"
                    maxlength="4000"
                    :placeholder="chatRoomLorebookText('entryHint')"
                    @input="scheduleSave"
                  />
                </label>
              </div>
              <!-- Keep native find-in-page useful before the editor is mounted. -->
              <span v-else class="sr-only" aria-hidden="true">{{ entry.keys.join(', ') }} {{ entry.selective ? entry.secondaryKeys.join(', ') : '' }} {{ entry.content }}</span>
            </details>
          </div>
        </section>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { chatRoomLorebookText } from '@/i18n/chatRoomLorebook'

import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import ChatLoreKeywordsInput from '@/components/ChatLoreKeywordsInput.vue'
import { confirmAction } from '@/composables/useConfirm'
import { useChatRoomDismissGuard } from '@/composables/chat/chatWindowHelpers'
import { listCompanionUiCharacters } from '@/utils/companionRegistry'
import { downloadBlob } from '@/utils/artworkDownload'
import { subscribeProfileKey } from '@/platform/web/profileStorage'
import { CHAT_LOREBOOKS_KEY } from '@/utils/storageKeys'
import {
  createNumberedLorebook,
  createBlankLoreEntry,
  exportTavernLorebookJson,
  importTavernLorebookJson,
  loadLorebookStore,
  saveLorebookStore,
  type Lorebook,
  type LorebookPosition,
} from '@/utils/chatLorebooks'

const props = defineProps<{
  characterId: string
  characterName: string
}>()

const emit = defineEmits<{
  close: []
  notice: [message: string, kind?: 'info' | 'warning' | 'error']
}>()

const store = reactive(loadLorebookStore())
const selectedBookId = ref(store.books[0]?.id || '')
const importInputRef = ref<HTMLInputElement>()
const positionOptions = computed(() => [
  { value: 'before_char', label: chatRoomLorebookText('beforeCharacter') },
  { value: 'after_char', label: chatRoomLorebookText('afterCharacter') },
  { value: 'at_depth', label: chatRoomLorebookText('historyDepth') },
])

const activeBook = computed(() => store.books.find(book => book.id === selectedBookId.value) || store.books[0] || null)
const availableCharacters = computed(() => listCompanionUiCharacters().map(char => ({ id: char.id, name: char.name })))
const entryList = ref<HTMLElement>()
const addEntryButton = ref<HTMLButtonElement>()

// Keep visited editors alive for uncommitted keyword formatting, but only within the current book.
const revealedEntries = reactive(new Set<string>())
watch(() => activeBook.value?.id, () => revealedEntries.clear())
// Summary clicks (including Enter/Space) mount the editor before the next Tab.
// The later native toggle also covers find-in-page and programmatic openings.
function revealEntry(event: Event, id: string) {
  const card = event.currentTarget as HTMLDetailsElement
  if (card.isConnected && card.open) revealedEntries.add(id)
}

function navigateEntry(event: KeyboardEvent, index: number) {
  const cards = entryList.value?.children
  if (!cards || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  let destination: number
  switch (event.key) {
    case 'ArrowUp': destination = index - 1; break
    case 'ArrowDown': destination = index + 1; break
    case 'Home': destination = 0; break
    case 'End': destination = cards.length - 1; break
    default: return
  }
  const summary = cards[destination]?.querySelector('summary')
  if (!summary) return
  event.preventDefault()
  summary.focus({ preventScroll: true })
  summary.scrollIntoView({ block: 'nearest', behavior: 'instant' })
}

let saveTimer: number | undefined
let pendingEdits = false

function save(normalizeDraft: boolean) {
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  try {
    const saved = saveLorebookStore(store)
    pendingEdits = false
    if (normalizeDraft) Object.assign(store, saved)
    if (!store.books.some(b => b.id === selectedBookId.value)) selectedBookId.value = store.books[0]?.id || ''
    return true
  } catch {
    pendingEdits = true
    emit('notice', chatRoomLorebookText('saveFailed'), 'warning')
    return false
  }
}

function persist() {
  save(true)
}

function scheduleSave() {
  pendingEdits = true
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => { save(false) }, 350)
}

function flushEdits() {
  return !pendingEdits || save(false)
}

useChatRoomDismissGuard(flushEdits)
const unsubscribe = subscribeProfileKey(CHAT_LOREBOOKS_KEY, () => {
  if (pendingEdits) return
  Object.assign(store, loadLorebookStore())
  if (!store.books.some(book => book.id === selectedBookId.value)) selectedBookId.value = store.books[0]?.id || ''
})
onBeforeUnmount(() => { unsubscribe(); flushEdits() })

function positionLabel(pos: LorebookPosition, depth: number): string {
  if (pos === 'before_char') return chatRoomLorebookText('before')
  if (pos === 'at_depth') return chatRoomLorebookText('depthLabel', { depth })
  return chatRoomLorebookText('after')
}

function addBook() {
  const book = createNumberedLorebook(store.books.length + 1)
  store.books.push(book)
  selectedBookId.value = book.id
  persist()
}

function toggleCharacterBinding(book: Lorebook, id: string) {
  const index = book.characterIds.indexOf(id)
  if (index >= 0) book.characterIds.splice(index, 1)
  else book.characterIds.push(id)
  persist()
}

async function addEntry(book: Lorebook) {
  if (book.entries.length >= 200) {
    emit('notice', chatRoomLorebookText('limit'), 'warning')
    return
  }
  const order = (book.entries.at(-1)?.insertionOrder ?? 90) + 10
  const entry = createBlankLoreEntry(order)
  book.entries.push(entry)
  revealedEntries.add(entry.id)
  persist()
  await nextTick()
  const card = entryList.value?.lastElementChild
  if (!(card instanceof HTMLDetailsElement) || activeBook.value?.entries.at(-1)?.id !== entry.id) return
  card.open = true
  const title = card.querySelector<HTMLInputElement>('.clb-entry-row input')
  title?.focus()
  title?.select()
}

async function removeEntry(book: Lorebook, index: number) {
  const [removed] = book.entries.splice(index, 1)
  if (removed) revealedEntries.delete(removed.id)
  persist()
  await nextTick()
  if (activeBook.value?.id !== book.id) return
  const next = entryList.value?.children[Math.min(index, book.entries.length - 1)]
  const target = next?.querySelector('summary') ?? addEntryButton.value
  target?.focus()
}

async function removeBook(book: Lorebook) {
  const ok = await confirmAction({
    title: chatRoomLorebookText('deleteTitle', { name: book.name }),
    message: chatRoomLorebookText('deleteBody', { length: book.entries.length }),
    confirmLabel: chatRoomLorebookText('deleteBook'),
    danger: true,
  })
  if (!ok) return
  const index = store.books.findIndex(item => item.id === book.id)
  if (index >= 0) store.books.splice(index, 1)
  persist()
  emit('notice', chatRoomLorebookText('deleted', { name: book.name }), 'info')
}

async function onImportJson(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length) return
  let imported = 0
  for (const file of files) {
    try {
      const parsed = JSON.parse(await file.text())
      const book = importTavernLorebookJson(parsed, file.name)
      store.books.push(book)
      selectedBookId.value = book.id
      imported += 1
    } catch (error) {
      emit('notice', chatRoomLorebookText('importFailed', { name: file.name, value: error instanceof Error ? error.message : chatRoomLorebookText('invalidFormat') }), 'warning')
    }
  }
  if (imported) {
    persist()
    emit('notice', chatRoomLorebookText('imported', { imported }), 'info')
  }
}

function exportBook(book: Lorebook) {
  flushEdits()
  const json = JSON.stringify(exportTavernLorebookJson(book), null, 2)
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
  downloadBlob(blob, `${book.name.replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || 'lorebook'}.json`)
}
</script>

<style scoped>
.clb-kicker { display:block; color:var(--text-secondary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-mono); letter-spacing:0.08em; }
.clb-body { display:grid; gap:var(--s-3); align-content:start; }
.clb-global-bar { display:grid; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.clb-budget-slider { min-width:0; }
.clb-global-actions { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.clb-empty { padding:var(--s-5); border:1px dashed var(--border-soft); border-radius:var(--r-lg); text-align:center; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.clb-book-tabs { display:flex; flex-wrap:wrap; gap:var(--s-2); }
.clb-book-tab { display:grid; gap:2px; text-align:left; padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); cursor:pointer; color:var(--text-primary); }
.clb-book-tab.is-selected { border-color:var(--accent); background:color-mix(in srgb, var(--accent) 10%, var(--bg-base)); }
.clb-book-tab.is-disabled { color:var(--text-disabled); }
.clb-book-tab strong { font:600 var(--fs-label)/1.3 var(--font-sans); }
.clb-book-tab span { color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-sans); }
.clb-book-editor { display:grid; gap:var(--s-3); }
.clb-book-head { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.clb-book-head .input { flex:1 1 180px; }
.clb-scope-box { display:grid; gap:var(--s-2); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.clb-scope-radios { display:flex; flex-wrap:wrap; gap:var(--s-3); font:500 var(--fs-label)/1.4 var(--font-sans); }
.clb-scope-radios label { display:flex; align-items:center; gap:var(--s-1); cursor:pointer; }
.clb-char-bindings { display:grid; gap:var(--s-2); justify-items:start; }
.clb-char-chips { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.clb-char-chip { padding:3px 10px; border:1px solid var(--border-soft); border-radius:999px; background:var(--bg-surface); color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); cursor:pointer; }
.clb-char-chip.is-bound { border-color:var(--accent); color:var(--text-primary); background:var(--bg-elevated); }
.clb-entries-bar { display:flex; align-items:center; justify-content:space-between; gap:var(--s-2); }
.clb-entries-list { display:grid; gap:var(--s-2); }
.clb-entry-card { border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); padding:var(--s-2) var(--s-3); }
.clb-entry-summary { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); cursor:pointer; }
.clb-entry-summary strong, .clb-book-tab strong { min-width:0; overflow-wrap:anywhere; }
.clb-entry-summary small { margin-left:auto; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-mono); }
.clb-dot { width:8px; height:8px; border-radius:50%; background:var(--text-disabled); flex:none; }
.clb-dot.is-on { background:var(--accent); }
.clb-entry-body { display:grid; gap:var(--s-2); margin-top:var(--s-3); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.clb-entry-row { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.clb-entry-row .input { flex:1 1 160px; }
.clb-field { display:grid; gap:4px; }
.clb-field > span { color:var(--text-secondary); font:600 var(--fs-label-xs)/1.3 var(--font-sans); }
.clb-flags-grid { display:flex; flex-wrap:wrap; gap:var(--s-2) var(--s-3); font:400 var(--fs-label-xs)/1.4 var(--font-sans); color:var(--text-secondary); }
.clb-flags-grid label { display:flex; align-items:center; gap:4px; cursor:pointer; }
.clb-pos-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:var(--s-2); }
@supports (field-sizing:content) {
  .clb-autosize { field-sizing:content; resize:none; min-block-size:2.5lh; max-block-size:12lh; }
}
</style>
