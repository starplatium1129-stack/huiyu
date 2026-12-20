<template>
  <section class="chat-user-profile room-tool-panel" aria-labelledby="chatUserProfileTitle">
    <header class="room-tool-heading">
      <div>
        <span>USER PERSONAS</span>
        <h2 id="chatUserProfileTitle">{{ chatRoomPersonasText('title') }}</h2>
      </div>
      <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomPersonasText('close')" @click="close"><ArchiveIcon name="close" /></button>
    </header>
    <div class="room-tool-body">
      <div class="persona-switcher" role="region" :aria-label="chatRoomPersonasText('switcher')">
        <div class="persona-chips" role="tablist" :aria-label="chatRoomPersonasText('saved')">
          <button
            v-for="persona in store.personas"
            :key="persona.id"
            type="button"
            role="tab"
            class="persona-chip"
            :class="{
              'is-selected': persona.id === editingPersonaId,
              'is-active': persona.id === store.activeId,
              'is-bound': characterId && store.characterBindings[characterId] === persona.id,
            }"
            :aria-selected="persona.id === editingPersonaId"
            @click="selectPersona(persona.id)"
          >
            <span>{{ persona.label }}</span>
            <small v-if="characterId && store.characterBindings[characterId] === persona.id">{{ chatRoomPersonasText('exclusive') }}</small>
            <small v-else-if="persona.id === store.activeId">{{ chatRoomPersonasText('active') }}</small>
          </button>
        </div>
        <div class="persona-chip-actions">
          <button type="button" class="btn btn-ghost btn-sm" @click="addPersona">{{ chatRoomPersonasText('newPersona') }}</button>
          <button type="button" class="btn btn-ghost btn-sm" @click="duplicatePersona">{{ chatRoomPersonasText('copy') }}</button>
          <button v-if="store.personas.length > 1" type="button" class="btn btn-quiet btn-sm" @click="removeSelectedPersona">{{ chatRoomPersonasText('deleteAction') }}</button>
        </div>
      </div>

      <div v-if="characterId" class="persona-binding-bar">
        <span>
          <template v-if="boundPersonaName">{{ chatRoomPersonasText('bound', { value: characterName || characterId || '' }) }}<strong>{{ boundPersonaName }}</strong>
          </template>
          <template v-else>{{ chatRoomPersonasText('globalPersona', { value: characterName || characterId || '' }) }}</template>
        </span>
        <button
          v-if="store.characterBindings[characterId] !== editingPersonaId"
          type="button"
          class="btn btn-ghost btn-sm"
          @click="bindCurrentToCharacter"
        >{{ chatRoomPersonasText('bind', { value: characterName || chatRoomPersonasText('thisCharacter') }) }}</button>
        <button
          v-else
          type="button"
          class="btn btn-quiet btn-sm"
          @click="unbindCharacter"
        >{{ chatRoomPersonasText('unbind') }}</button>
      </div>

      <div class="profile-grid">
        <label>
          <span>{{ chatRoomPersonasText('name') }}</span>
          <input v-model="draft.label" class="input" maxlength="32" :placeholder="chatRoomPersonasText('nameHint')" />
        </label>
        <label>
          <span>{{ chatRoomPersonasText('callName') }}</span>
          <input v-model="draft.callName" class="input" maxlength="40" :placeholder="chatRoomPersonasText('callNameHint')" />
        </label>
        <label>
          <span>{{ chatRoomPersonasText('relationship') }}</span>
          <StudioSelect
            v-model="draft.relationship"
            :label="chatRoomPersonasText('relationship')"
            :options="CHAT_RELATIONSHIPS.map(option => ({ value: option.id, label: chatRoomPersonasText(option.id) }))"
          />
        </label>
        <label class="profile-note">
          <span>{{ chatRoomPersonasText('background') }}</span>
          <textarea
            v-model="draft.note"
            class="textarea profile-note-textarea"
            maxlength="500"
            rows="3"
            :placeholder="chatRoomPersonasText('backgroundHint')"
            @focus="revealProfileField"
          ></textarea>
          <small>{{ draft.note.length }} / 500</small>
        </label>
      </div>
    </div>
    <footer class="profile-actions">
      <p v-if="saveMessage" role="status">{{ saveMessage }}</p>
      <button type="button" class="btn btn-ghost" @click="reset">{{ chatRoomPersonasText('clear') }}</button>
      <button type="button" class="btn btn-primary" :aria-disabled="saving || undefined" :aria-busy="saving" @click="save">{{ saving ? chatRoomPersonasText('saving') : chatRoomPersonasText('save') }}</button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { deferredChatText, useChatUiFeedback } from '@/composables/chat/chatUiFeedback'
import { chatRoomPersonasText } from '@/i18n/chatRoomPersonas'

import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import {
  CHAT_RELATIONSHIPS,
  EMPTY_CHAT_USER_PROFILE,
  normalizeChatUserProfile,
  type ChatUserProfile,
} from '@/storage/chatPreferences'
import {
  createNumberedPersona, copyPersona, personaRecordLabel,
  loadUserPersonaStore,
  saveUserPersonaStore,
  toChatUserProfile,
  type UserPersona,
} from '@/utils/chatUserPersonas'

const feedbackText = deferredChatText(chatRoomPersonasText)

const props = defineProps<{
  profile: ChatUserProfile
  saveProfile: (profile: ChatUserProfile) => Promise<boolean>
  characterId?: string
  characterName?: string
  onPersonaChanged?: () => void
}>()
const emit = defineEmits<{
  close: []
}>()

const store = reactive(loadUserPersonaStore())
const initialId = (props.characterId && store.characterBindings[props.characterId]) || store.activeId
const editingPersonaId = ref(store.personas.some(p => p.id === initialId) ? initialId : store.personas[0]!.id)

function currentEditingPersona(): UserPersona {
  return store.personas.find(p => p.id === editingPersonaId.value) || store.personas[0]!
}

const draft = reactive<UserPersona>({ ...currentEditingPersona() })
const boundPersonaName = computed(() => {
  if (!props.characterId) return ''
  const id = store.characterBindings[props.characterId]
  return id ? store.personas.find(p => p.id === id)?.label || '' : ''
})

let baseline = { ...draft }
let submittedDraft: UserPersona | null = null
const saving = ref(false)
const saveMessage = useChatUiFeedback()
let disposed = false
onBeforeUnmount(() => { disposed = true })

function loadDraftFromSelected() {
  const target = currentEditingPersona()
  Object.assign(draft, target)
  baseline = { ...target }
  saveMessage.value = ''
}

function syncDraftIntoStore() {
  const index = store.personas.findIndex(p => p.id === editingPersonaId.value)
  if (index < 0) return
  const normalized = normalizeChatUserProfile(draft)
  store.personas[index] = {
    id: editingPersonaId.value,
    label: personaRecordLabel(draft.label, normalized.callName),
    ...normalized,
  }
}

function selectPersona(id: string) {
  if (id === editingPersonaId.value) return
  syncDraftIntoStore()
  editingPersonaId.value = id
  loadDraftFromSelected()
}

function addPersona() {
  syncDraftIntoStore()
  const next = createNumberedPersona(store.personas.length + 1)
  store.personas.push(next)
  editingPersonaId.value = next.id
  loadDraftFromSelected()
}

function duplicatePersona() {
  syncDraftIntoStore()
  const current = currentEditingPersona()
  const copy = copyPersona(current)
  store.personas.push(copy)
  editingPersonaId.value = copy.id
  loadDraftFromSelected()
}

function removeSelectedPersona() {
  if (store.personas.length <= 1) return
  const index = store.personas.findIndex(p => p.id === editingPersonaId.value)
  if (index >= 0) store.personas.splice(index, 1)
  editingPersonaId.value = store.personas[0]!.id
  const saved = saveUserPersonaStore(store)
  Object.assign(store, saved)
  loadDraftFromSelected()
  props.onPersonaChanged?.()
}

function bindCurrentToCharacter() {
  if (!props.characterId) return
  syncDraftIntoStore()
  store.characterBindings[props.characterId] = editingPersonaId.value
  const saved = saveUserPersonaStore(store)
  Object.assign(store, saved)
  props.onPersonaChanged?.()
  saveMessage.value = feedbackText('assigned', { value: draft.label || chatRoomPersonasText('currentPersona'), value2: props.characterName || chatRoomPersonasText('character') })
}

function unbindCharacter() {
  if (!props.characterId) return
  delete store.characterBindings[props.characterId]
  const saved = saveUserPersonaStore(store)
  Object.assign(store, saved)
  props.onPersonaChanged?.()
  saveMessage.value = feedbackText('unassigned', { value: props.characterName || chatRoomPersonasText('character') })
}

watch(() => props.profile, profile => {
  if (editingPersonaId.value !== store.activeId) return
  const incoming = normalizeChatUserProfile(profile)
  for (const key of ['callName', 'relationship', 'note'] as const) {
    if (draft[key] === baseline[key] && (!submittedDraft || draft[key] === submittedDraft[key])) {
      Object.assign(draft, { [key]: incoming[key] })
    }
  }
  baseline = { ...baseline, ...incoming }
}, { deep: true })

function close() { disposed = true; emit('close') }
function reset() { Object.assign(draft, { ...EMPTY_CHAT_USER_PROFILE }) }
function revealProfileField(event: FocusEvent) {
  (event.currentTarget as HTMLTextAreaElement).scrollIntoView({ block:'nearest', inline:'nearest', behavior:'instant' })
}

async function save() {
  if (saving.value || disposed) return
  saving.value = true
  saveMessage.value = ''
  syncDraftIntoStore()
  store.activeId = editingPersonaId.value
  const savedStore = saveUserPersonaStore(store)
  Object.assign(store, savedStore)
  const activePersona = savedStore.personas.find(p => p.id === savedStore.activeId) || savedStore.personas[0]!
  submittedDraft = { ...activePersona }
  const submitted = JSON.stringify(toChatUserProfile(submittedDraft))
  try {
    const saved = await props.saveProfile(toChatUserProfile(activePersona))
    props.onPersonaChanged?.()
    if (disposed) return
    if (!saved) { saveMessage.value = feedbackText('unconfirmed'); return }
    if (JSON.stringify(toChatUserProfile(draft)) !== submitted) {
      saveMessage.value = feedbackText('newEdits')
      return
    }
    emit('close')
  } catch {
    if (!disposed) saveMessage.value = feedbackText('unconfirmed')
  } finally { saving.value = false; submittedDraft = null }
}
</script>

<style scoped>
.room-tool-panel.chat-user-profile { grid-template-rows:auto minmax(0,1fr) auto; }
.profile-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:var(--s-3); }
.profile-grid label { min-width:0; display:grid; gap:var(--s-2); }
.profile-grid label > span { color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.profile-note { grid-column:1 / -1; }
.profile-note small { justify-self:end; color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-label) var(--font-mono); }
.profile-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:var(--s-2); padding:var(--s-3) var(--s-4); border-top:1px solid var(--border-soft); }
.profile-actions > p { flex-basis:100%; margin:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
</style>
<style scoped>
.persona-switcher { display:grid; gap:var(--s-2); margin-bottom:var(--s-3); padding:var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.persona-chips { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.persona-chip { display:inline-flex; align-items:center; gap:var(--s-1); padding:var(--s-1) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-surface); color:var(--text-secondary); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans); cursor:pointer; }
.persona-chip.is-selected { border-color:var(--accent); color:var(--text-primary); background:color-mix(in srgb, var(--accent) 12%, var(--bg-surface)); }
.persona-chip small { color:var(--accent); font-size:var(--fs-label-xs); }
.persona-chip-actions { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.persona-binding-bar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); margin-bottom:var(--s-3); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-base); font:400 var(--fs-label-xs)/1.4 var(--font-sans); color:var(--text-secondary); }
.persona-binding-bar strong { color:var(--text-primary); }
@supports (field-sizing:content) {
  .profile-note-textarea { field-sizing:content; resize:none; min-block-size:3lh; max-block-size:12lh; }
}
</style>
