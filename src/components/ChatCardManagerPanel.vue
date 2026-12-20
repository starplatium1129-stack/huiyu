<template>
  <section class="chat-card-manager room-tool-panel" aria-labelledby="chatCardManagerTitle">
    <header class="room-tool-heading">
      <div>
        <span class="ccm-kicker">CHARACTER CARDS</span>
        <h2 id="chatCardManagerTitle">
          {{ mode === 'list' ? chatRoomCardsText('title') : editingId ? chatRoomCardsText('editTitle', { value: draft.data.name || chatRoomCardsText('untitled') }) : chatRoomCardsText('newBlank') }}
        </h2>
      </div>
      <div class="ccm-head-actions">
        <button v-if="mode === 'edit'" type="button" class="btn btn-ghost btn-sm" @click="backToList">{{ chatRoomCardsText('back') }}</button>
        <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomCardsText('close')" @click="emit('close')">
          <ArchiveIcon name="close" />
        </button>
      </div>
    </header>

    <div v-if="mode === 'list'" class="room-tool-body ccm-body">
      <div class="ccm-toolbar">
        <input
          v-model="search"
          type="search"
          class="input ccm-search"
          :placeholder="chatRoomCardsText('searchHint')"
          :aria-label="chatRoomCardsText('search')"
        />
        <button v-if="canEditCards" type="button" class="btn btn-primary btn-sm" :disabled="Boolean(openingId)" @click="startCreate">{{ chatRoomCardsText('newCard') }}</button>
        <button v-if="canEditCards" type="button" class="btn btn-ghost btn-sm" @click="emit('import-file')">{{ chatRoomCardsText('importFile') }}</button>
      </div>

      <p v-if="loading" class="ccm-status" role="status">{{ chatRoomCardsText('loadingList') }}</p>
      <p v-else-if="loadError" class="ccm-status is-error" role="alert">{{ loadError }}</p>
      <div v-else-if="!filteredCards.length" class="ccm-empty">
        {{ search.trim() ? chatRoomCardsText('noMatches') : chatRoomCardsText('empty') }}
      </div>

      <div v-else class="ccm-card-list">
        <article
          v-for="card in filteredCards"
          :key="card.id"
          class="ccm-card-item"
          :class="{ 'is-active': card.id === activeChar }"
        >
          <div class="ccm-card-avatar">
            <RuntimeImage v-if="card.avatarUrl" :src="card.avatarUrl" alt="" />
            <ArchiveIcon v-else name="character" />
          </div>
          <div class="ccm-card-info">
            <div class="ccm-card-title-row">
              <strong>{{ card.name }}</strong>
              <span v-if="card.id === activeChar" class="ccm-badge is-accent">{{ chatRoomCardsText('currentChat') }}</span>
              <span class="ccm-badge">{{ card.source === 'catalog' ? chatRoomCardsText('builtIn') : chatRoomCardsText('customCard') }}</span>
              <span v-if="card.overridden" class="ccm-badge is-accent">{{ chatRoomCardsText('customized') }}</span>
            </div>
            <p class="ccm-card-desc">{{ card.description || chatRoomCardsText('noDescription') }}</p>
            <div class="ccm-card-meta">
              <span v-if="card.catalogId">{{ chatRoomCardsText('artBinding', { value: catalogNameOf(card.catalogId) }) }}</span>
              <span v-if="card.voiceId">{{ chatRoomCardsText('voiceBinding', { value: voiceNameOf(card.voiceId) }) }}</span>
              <span v-if="card.loreCount">{{ chatRoomCardsText('loreCount', { loreCount: card.loreCount }) }}</span>
            </div>
          </div>
          <div class="ccm-card-actions">
            <button type="button" class="btn btn-primary btn-sm" @click="selectAndClose(card.id)">{{ chatRoomCardsText('chat') }}</button>
            <button v-if="canEditCards" type="button" class="btn btn-ghost btn-sm" :disabled="Boolean(openingId)" @click="startEdit(card.id)">
              {{ openingId === card.id ? chatRoomCardsText('loading') : chatRoomCardsText('editLink') }}
            </button>
            <button type="button" class="btn btn-quiet btn-sm" :disabled="Boolean(exporting)" @click="exportCard(card, 'json')">{{ chatRoomCardsText('exportJson') }}</button>
            <button type="button" class="btn btn-quiet btn-sm" :disabled="Boolean(exporting)" @click="exportCard(card, 'png')">{{ chatRoomCardsText('exportPng') }}</button>
            <button
              v-if="canEditCards && (card.source !== 'catalog' || card.overridden)"
              type="button"
              class="btn btn-quiet btn-sm"
              :disabled="deletingId === card.id"
              @click="requestDelete(card)"
            >
              {{ card.source === 'catalog' ? chatRoomCardsText('reset') : chatRoomCardsText('deleteAction') }}
            </button>
          </div>
        </article>
      </div>
    </div>

    <form v-else class="room-tool-body ccm-body" @submit.prevent="saveCard">
      <div class="ccm-editor-top">
        <div class="ccm-avatar-preview">
          <img v-if="avatarPreviewUrl.startsWith('blob:')" :src="avatarPreviewUrl" :alt="chatRoomCardsText('avatarPreview')" />
          <RuntimeImage v-else-if="avatarPreviewUrl" :src="avatarPreviewUrl" :alt="chatRoomCardsText('avatarPreview')">
            <template #fallback><ArchiveIcon name="character" /></template>
          </RuntimeImage>
          <ArchiveIcon v-else name="character" />
        </div>
        <div class="ccm-avatar-controls">
          <input ref="avatarInputRef" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="onPickAvatar" />
          <button type="button" class="btn btn-ghost btn-sm" @click="avatarInputRef?.click()">{{ chatRoomCardsText('uploadAvatar') }}</button>
          <button v-if="avatarPreviewUrl" type="button" class="btn btn-quiet btn-sm" @click="clearAvatar">{{ chatRoomCardsText('clearAvatar') }}</button>
          <small>{{ chatRoomCardsText('formats') }}</small>
        </div>
      </div>

      <section class="ccm-section" :aria-label="chatRoomCardsText('characterBasics')">
        <label class="studio-field-label" for="ccm-name">{{ chatRoomCardsText('name') }}</label>
        <input id="ccm-name" v-model="draft.data.name" class="input" maxlength="80" required :placeholder="chatRoomCardsText('nameHint')" />

        <label class="studio-field-label" for="ccm-personality">{{ chatRoomCardsText('personality') }}</label>
        <input id="ccm-personality" v-model="draft.data.personality" class="input" maxlength="2000" :placeholder="chatRoomCardsText('personalityHint')" />

        <label class="studio-field-label" for="ccm-desc">{{ chatRoomCardsText('description') }}</label>
        <textarea id="ccm-desc" v-model="draft.data.description" class="textarea ccm-autosize" rows="4" maxlength="16000" :placeholder="chatRoomCardsText('descriptionHint')" />

        <label class="studio-field-label" for="ccm-scenario">{{ chatRoomCardsText('scenario') }}</label>
        <textarea id="ccm-scenario" v-model="draft.data.scenario" class="textarea ccm-autosize" rows="2" maxlength="8000" :placeholder="chatRoomCardsText('scenarioHint')" />

        <label class="studio-field-label" for="ccm-first-mes">{{ chatRoomCardsText('greeting') }}</label>
        <textarea id="ccm-first-mes" v-model="draft.data.first_mes" class="textarea ccm-autosize" rows="3" maxlength="16000" :placeholder="chatRoomCardsText('greetingHint')" />
      </section>

      <section class="ccm-section ccm-binding-box" :aria-label="chatRoomCardsText('bindings')">
        <h3>{{ chatRoomCardsText('bindingDetails') }}</h3>
        <div class="ccm-two-col">
          <label class="ccm-field">
            <span>{{ chatRoomCardsText('linkCatalog', { catalogBindingLabel }) }}</span>
            <StudioSelect v-model="huiyuCatalogId" :label="chatRoomCardsText('catalog')" :options="catalogSelectOptions" />
            <small>{{ chatRoomCardsText('catalogHelp') }}</small>
          </label>
          <label class="ccm-field">
            <span>{{ chatRoomCardsText('linkVoice', { voiceBindingLabel }) }}</span>
            <StudioSelect v-model="huiyuVoiceId" :label="chatRoomCardsText('voice')" :options="voiceSelectOptions" />
            <small>{{ chatRoomCardsText('voiceHelp') }}</small>
          </label>
        </div>
      </section>

      <details class="ccm-accordion">
        <summary>{{ chatRoomCardsText('greetings', { length: draft.data.alternate_greetings.length }) }}</summary>
        <div class="ccm-accordion-body">
          <div v-for="(_, index) in draft.data.alternate_greetings" :key="index" class="ccm-alt-row">
            <textarea
              v-model="draft.data.alternate_greetings[index]"
              class="textarea ccm-autosize"
              rows="2"
              maxlength="16000"
              :placeholder="chatRoomCardsText('greetingNumber', { value: index + 1 })"
            />
            <button type="button" class="btn btn-quiet btn-sm" @click="draft.data.alternate_greetings.splice(index, 1)">{{ chatRoomCardsText('deleteAction') }}</button>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" @click="draft.data.alternate_greetings.push('')">{{ chatRoomCardsText('addGreeting') }}</button>
        </div>
      </details>

      <details class="ccm-accordion">
        <summary>{{ chatRoomCardsText('advanced') }}</summary>
        <div class="ccm-accordion-body">
          <label class="studio-field-label" for="ccm-system-prompt">{{ chatRoomCardsText('systemPrompt') }}</label>
          <textarea id="ccm-system-prompt" v-model="draft.data.system_prompt" class="textarea ccm-autosize" rows="2" maxlength="8000" />

          <label class="studio-field-label" for="ccm-post-history">{{ chatRoomCardsText('postHistory') }}</label>
          <textarea id="ccm-post-history" v-model="draft.data.post_history_instructions" class="textarea ccm-autosize" rows="2" maxlength="4000" />

          <div class="ccm-two-col">
            <label class="ccm-field">
              <span>{{ chatRoomCardsText('depthPrompt') }}</span>
              <textarea v-model="depthPromptText" class="textarea ccm-autosize" rows="2" maxlength="2000" />
            </label>
            <label class="ccm-field">
              <span>{{ chatRoomCardsText('depth') }}</span>
              <input v-model.number="depthPromptDepth" type="number" class="input" min="0" max="16" />
            </label>
          </div>

          <label class="studio-field-label" for="ccm-mes-example">{{ chatRoomCardsText('examples') }}</label>
          <textarea id="ccm-mes-example" v-model="draft.data.mes_example" class="textarea ccm-autosize" rows="3" maxlength="12000" />
        </div>
      </details>

      <details class="ccm-accordion">
        <summary>{{ chatRoomCardsText('embeddedLore', { length: cardLoreEntries.length }) }}</summary>
        <div class="ccm-accordion-body">
          <div v-for="(entry, index) in cardLoreEntries" :key="cardLoreKey(entry)" class="ccm-lore-entry">
            <div class="ccm-lore-head">
              <input v-model="entry.comment" class="input" maxlength="48" :aria-label="chatRoomCardsText('entryTitle')" :placeholder="chatRoomCardsText('titleHint')" />
              <StudioSelect v-model="entry.position" class="ccm-pos-select" :label="chatRoomCardsText('position')" :options="positionOptions" />
              <ToggleSwitch :model-value="entry.enabled !== false" :label="chatRoomCardsText('enableEntry')" @update:model-value="entry.enabled = $event">{{ chatRoomCardsText('enable') }}</ToggleSwitch>
              <ToggleSwitch :model-value="entry.constant === true" :label="chatRoomCardsText('constant')" @update:model-value="entry.constant = $event">{{ chatRoomCardsText('constant') }}</ToggleSwitch>
              <button type="button" class="btn btn-quiet btn-sm" @click="removeCardLore(index)">{{ chatRoomCardsText('deleteAction') }}</button>
            </div>
            <label v-if="entry.position === 'at_depth'" class="ccm-field">
              <span>{{ chatRoomCardsText('entryDepth') }}</span>
              <input v-model.number="entry.depth" class="input" type="number" min="0" max="16" />
            </label>
            <label class="ccm-field">
              <span>{{ chatRoomCardsText('keywords') }}</span>
              <ChatLoreKeywordsInput v-model="entry.keys" />
            </label>
            <textarea v-model="entry.content" class="textarea ccm-autosize" rows="2" maxlength="4000" :aria-label="chatRoomCardsText('entryBody')" :placeholder="chatRoomCardsText('entryHint')" />
          </div>
          <button type="button" class="btn btn-ghost btn-sm" @click="addCardLore">{{ chatRoomCardsText('addEntry') }}</button>
        </div>
      </details>

      <footer class="ccm-footer">
        <p v-if="saveError" class="ccm-status is-error" role="alert">{{ saveError }}</p>
        <button type="button" class="btn btn-ghost" @click="backToList">{{ chatRoomCardsText('cancel') }}</button>
        <button type="submit" class="btn btn-primary" :disabled="saving || !draft.data.name.trim()">
          {{ saving ? chatRoomCardsText('saving') : editingId ? chatRoomCardsText('save') : chatRoomCardsText('create') }}
        </button>
      </footer>
    </form>
  </section>
</template>

<script setup lang="ts">
import { chatRoomCardsText } from '@/i18n/chatRoomCards'

import { computed } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import RuntimeImage from '@/components/visual/RuntimeImage.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import ChatLoreKeywordsInput from '@/components/ChatLoreKeywordsInput.vue'
import { useChatCardManager } from '@/composables/chat/useChatCardManager'

const props = defineProps<{
  activeChar: string
  canEditCards?: boolean
}>()

const positionOptions = computed(() => [
  { value: 'before_char', label: chatRoomCardsText('before') },
  { value: 'after_char', label: chatRoomCardsText('after') },
  { value: 'at_depth', label: chatRoomCardsText('atDepth') },
])

const emit = defineEmits<{
  close: []
  'select-character': [id: string]
  'cards-changed': []
  'import-file': []
  notice: [message: string, kind?: 'info' | 'warning' | 'error']
}>()

const {
  mode, search, loading, loadError, openingId, deletingId, editingId, draft,
  saving, exporting, saveError, avatarInputRef, avatarPreviewUrl, filteredCards,
  catalogSelectOptions, voiceSelectOptions, huiyuCatalogId, huiyuVoiceId,
  catalogBindingLabel, voiceBindingLabel, depthPromptText, depthPromptDepth,
  cardLoreEntries, cardLoreKey, exportCard, catalogNameOf, voiceNameOf,
  addCardLore, removeCardLore, onPickAvatar, clearAvatar, startCreate, startEdit,
  backToList, selectAndClose, saveCard, requestDelete,
} = useChatCardManager(emit, () => props.canEditCards === true)
</script>

<style scoped>
.ccm-kicker { display:block; color:var(--text-secondary); font:600 var(--fs-label-xs)/var(--lh-label) var(--font-mono); letter-spacing:0.08em; }
.ccm-head-actions { display:flex; align-items:center; gap:var(--s-2); }
.ccm-body { display:grid; gap:var(--s-3); align-content:start; }
.ccm-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.ccm-search { flex:1 1 180px; }
.ccm-status { margin:0; color:var(--text-secondary); font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.ccm-status.is-error { color:var(--danger-text); }
.ccm-empty { padding:var(--s-5); border:1px dashed var(--border-soft); border-radius:var(--r-lg); color:var(--text-secondary); text-align:center; font:400 var(--fs-label)/var(--lh-body) var(--font-sans); }
.ccm-card-list { display:grid; gap:var(--s-2); }
.ccm-card-item { display:grid; grid-template-columns:56px minmax(0, 1fr); gap:var(--s-3); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.ccm-card-item.is-active { border-color:var(--accent); }
.ccm-card-avatar { width:56px; height:56px; border-radius:var(--r-md); overflow:hidden; background:var(--bg-elevated); display:grid; place-items:center; color:var(--text-secondary); }
.ccm-card-avatar img { width:100%; height:100%; object-fit:cover; }
.ccm-card-info { min-width:0; display:grid; gap:4px; }
.ccm-card-title-row { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-1); }
.ccm-card-title-row strong { font:600 var(--fs-body-sm)/1.3 var(--font-sans); color:var(--text-primary); }
.ccm-badge { padding:1px 6px; border-radius:999px; background:var(--bg-elevated); color:var(--text-secondary); font:500 var(--fs-label-xs)/1.4 var(--font-sans); }
.ccm-badge.is-accent { background:var(--bg-elevated); color:var(--text-primary); }
.ccm-card-desc { margin:0; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.ccm-card-meta { display:flex; flex-wrap:wrap; gap:var(--s-2); color:var(--text-secondary); font:400 var(--fs-label-xs)/1.3 var(--font-sans); }
.ccm-card-actions { grid-column:1 / -1; display:flex; flex-wrap:wrap; gap:var(--s-1); justify-content:flex-end; border-top:1px solid var(--border-soft); padding-top:var(--s-2); }

.ccm-editor-top { display:flex; align-items:center; gap:var(--s-3); padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.ccm-avatar-preview { width:72px; height:72px; flex:none; border-radius:var(--r-md); overflow:hidden; background:var(--bg-elevated); display:grid; place-items:center; color:var(--text-secondary); }
.ccm-avatar-preview img { width:100%; height:100%; object-fit:cover; }
.ccm-avatar-controls { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.ccm-avatar-controls small { flex-basis:100%; color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); }
.ccm-section { display:grid; gap:var(--s-2); }
.ccm-binding-box { padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.ccm-binding-box h3 { margin:0; font:600 var(--fs-body-sm)/1.3 var(--font-sans); color:var(--text-primary); }
.ccm-two-col { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap:var(--s-3); }
.ccm-field { display:grid; gap:var(--s-1); align-content:start; }
.ccm-field > span { color:var(--text-secondary); font:600 var(--fs-label-xs)/1.3 var(--font-sans); }
.ccm-field small { color:var(--text-secondary); font:400 var(--fs-label-xs)/1.4 var(--font-sans); }
.ccm-accordion { border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); padding:var(--s-2) var(--s-3); }
.ccm-accordion > summary { cursor:pointer; font:600 var(--fs-label)/1.5 var(--font-sans); color:var(--text-primary); }
.ccm-accordion-body { display:grid; gap:var(--s-2); margin-top:var(--s-2); }
.ccm-alt-row { display:grid; grid-template-columns:minmax(0, 1fr) auto; gap:var(--s-2); align-items:start; }
.ccm-lore-entry { display:grid; gap:var(--s-2); padding:var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-md); background:var(--bg-surface); }
.ccm-lore-head { display:flex; flex-wrap:wrap; align-items:center; gap:var(--s-2); }
.ccm-lore-head .input { flex:1 1 140px; }
.ccm-pos-select { flex:0 0 auto; width:auto; }
@supports (field-sizing:content) {
  .ccm-autosize { field-sizing:content; resize:none; min-block-size:2.5lh; max-block-size:14lh; }
}
.ccm-footer { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:var(--s-2); padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.ccm-footer .ccm-status { flex-basis:100%; }
</style>
