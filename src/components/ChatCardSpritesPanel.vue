<template>
  <section class="chat-sprites-panel room-tool-panel" aria-labelledby="chatSpritesTitle">
    <header class="room-tool-heading">
      <div>
        <h2 id="chatSpritesTitle">{{ chatRoomSpritesText('title', { name: character.name }) }}</h2>
      </div>
      <button type="button" class="btn btn-quiet btn-icon" :aria-label="chatRoomSpritesText('close')" @click="emit('close')">
        <ArchiveIcon name="close" />
      </button>
    </header>
    <div class="room-tool-body sprites-panel-body">
      <p class="sprites-help">{{ chatRoomSpritesText('help') }}<template v-if="catalogId">{{ chatRoomSpritesText('linked', { catalogId }) }}</template>
      </p>

      <section v-if="!catalogId" class="sprites-appearance-box">
        <div class="sprites-appearance-head">
          <label class="studio-field-label" for="card-appearance-tags">{{ chatRoomSpritesText('appearance') }}</label>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            :disabled="busy || inferring"
            @click="inferFromAvatar"
          >
            <ArchiveIcon name="eye" />
            <span>{{ inferring ? chatRoomSpritesText('analyzing') : chatRoomSpritesText('analyze') }}</span>
          </button>
        </div>
        <textarea
          id="card-appearance-tags"
          v-model="appearanceTags"
          class="textarea sprites-tags-input"
          maxlength="1200"
          rows="2"
          :placeholder="chatRoomSpritesText('example')"
          @change="persistAppearanceTags"
        ></textarea>
      </section>

      <div class="sprites-toolbar">
        <button
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="busy || !missingEmotions.length"
          @click="generateMissing"
        >
          <ArchiveIcon name="spark" />
          <span>{{ missingEmotions.length ? chatRoomSpritesText('fill', { length: missingEmotions.length }) : chatRoomSpritesText('ready') }}</span>
        </button>
        <button v-if="busy" type="button" class="btn btn-ghost btn-sm" @click="cancelGeneration">{{ chatRoomSpritesText('stop') }}</button>
        <span v-if="statusText" class="sprites-status" role="status">{{ statusText }}</span>
      </div>

      <div class="sprites-grid">
        <article v-for="meta in CARD_SPRITE_EMOTIONS" :key="meta.id" class="sprite-slot-card">
          <div class="sprite-slot-preview">
            <img v-if="previews[meta.id]" :src="previews[meta.id]" :alt="chatRoomSpritesText('portrait', { name: character.name, label: chatRoomPortraitText(meta.id) })" />
            <div v-else class="sprite-slot-empty">
              <ArchiveIcon name="image" />
              <span>{{ chatRoomSpritesText('notGenerated') }}</span>
            </div>
          </div>
          <div class="sprite-slot-foot">
            <strong>{{ chatRoomPortraitText(meta.id) }}</strong>
            <div class="sprite-slot-actions">
              <button
                v-if="record.sprites[meta.id]"
                type="button"
                class="btn btn-quiet btn-sm"
                @click="emit('preview-emotion', meta.id)"
              >{{ chatRoomSpritesText('preview') }}</button>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                :disabled="busy"
                @click="generateSingle(meta.id)"
              >
                {{ record.sprites[meta.id] ? chatRoomSpritesText('redraw') : chatRoomSpritesText('generate') }}
              </button>
              <button
                v-if="record.sprites[meta.id]"
                type="button"
                class="btn btn-quiet btn-sm"
                :disabled="busy"
                @click="deleteSlot(meta.id)"
              >{{ chatRoomSpritesText('remove') }}</button>
            </div>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { chatRoomPortraitText } from '@/i18n/chatRoomPortrait'
import { deferredChatText, useChatUiFeedback } from '@/composables/chat/chatUiFeedback'
import { chatRoomSpritesText } from '@/i18n/chatRoomSprites'

import { computed, onScopeDispose, ref, watch } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { CharacterConfig } from '@/config/characters'
import { getCompanionCharacter } from '@/utils/companionRegistry'
import { artworkRepository } from '@/storage/artworkRepository'
import { fetchRuntimeResult } from '@/api/runtimeTasks'
import { isRuntimeResultPath } from '@/application/artwork/taskResultIdentity'
import {
  CARD_SPRITE_EMOTIONS, getCardSpriteRecord, removeCardSpriteSlot, saveCardSpriteSlot,
  setCardAppearanceTags, type CardSpriteEmotion, dispatchChatCardSpritesChanged,
} from '@/utils/chatCardSprites'

const feedbackText = deferredChatText(chatRoomSpritesText)

const props = defineProps<{
  character: CharacterConfig
}>()

const emit = defineEmits<{
  close: []
  'preview-emotion': [emotion: CardSpriteEmotion]
  notice: [message: string, kind?: 'info' | 'warning' | 'error']
}>()

const catalogId = computed(() => getCompanionCharacter(props.character.id)?.catalogId)
const record = ref(getCardSpriteRecord(props.character.id))
const appearanceTags = ref(record.value.appearanceTags)
const previews = ref<Partial<Record<CardSpriteEmotion, string>>>({})
const busy = ref(false)
const inferring = ref(false)
const statusText = useChatUiFeedback()

let activeController: AbortController | null = null
let previewController: AbortController | null = null
let disposed = false

const missingEmotions = computed(() =>
  CARD_SPRITE_EMOTIONS.map(item => item.id).filter(id => !record.value.sprites[id]),
)

async function loadSlotPreviews() {
  previewController?.abort()
  const controller = new AbortController()
  previewController = controller
  const next: Partial<Record<CardSpriteEmotion, string>> = {}
  for (const meta of CARD_SPRITE_EMOTIONS) {
    const sprite = record.value.sprites[meta.id]
    if (!sprite) continue
    const id = sprite.imageId || (/^(?:image-|img_|task-)/.test(sprite.path) ? sprite.path : '')
    try {
      let thumb = id ? await artworkRepository.getThumbnail(id).catch(() => null) : null
      if (controller.signal.aborted || disposed) return
      if (!thumb?.startsWith('data:image/') && isRuntimeResultPath(sprite.path)) {
        const blob = await fetchRuntimeResult(sprite.path, controller.signal).catch(() => null)
        if (controller.signal.aborted || disposed) return
        if (blob && blob.size && blob.type.startsWith('image/')) {
          const { blobThumbDataUrl } = await import('@/utils/imageThumb')
          thumb = await blobThumbDataUrl(blob)
        }
      }
      if (controller.signal.aborted || disposed) return
      if (thumb?.startsWith('data:image/')) next[meta.id] = thumb
    } catch {
      /* ignore individual preview failure */
    }
  }
  if (!controller.signal.aborted && !disposed) previews.value = next
}

function reloadRecord() {
  record.value = getCardSpriteRecord(props.character.id)
  appearanceTags.value = record.value.appearanceTags
  void loadSlotPreviews()
}

function stopActiveOperation() {
  activeController?.abort()
  activeController = null
  busy.value = false
  inferring.value = false
}

watch(() => props.character.id, () => {
  stopActiveOperation()
  previews.value = {}
  statusText.value = ''
  reloadRecord()
}, { immediate: true, flush: 'sync' })

onScopeDispose(() => {
  disposed = true
  stopActiveOperation()
  previewController?.abort()
})

function persistAppearanceTags() {
  record.value = setCardAppearanceTags(props.character.id, appearanceTags.value)
}

async function inferFromAvatar() {
  if (busy.value || inferring.value) return
  const { id: targetCharId, image } = props.character
  const controller = new AbortController()
  activeController = controller
  inferring.value = true
  statusText.value = feedbackText('analyzingStatus')
  try {
    const { inferCardAppearanceTags } = await import('@/composables/chat/companionImageGeneration')
    if (!isCurrentOperation(controller, targetCharId)) return
    const tags = await inferCardAppearanceTags(image, controller.signal)
    if (!isCurrentOperation(controller, targetCharId)) return
    appearanceTags.value = tags
    record.value = setCardAppearanceTags(targetCharId, tags)
    statusText.value = feedbackText('analyzed')
  } catch (error) {
    if (isCurrentOperation(controller, targetCharId)) {
      const msg = error instanceof Error ? error.message : feedbackText('analysisError')
      statusText.value = msg
      emit('notice', typeof msg === 'function' ? msg() : msg, 'warning')
    }
  } finally {
    if (activeController === controller) stopActiveOperation()
  }
}

function isCurrentOperation(controller: AbortController, targetCharId: string): boolean {
  return !disposed && !controller.signal.aborted && activeController === controller && props.character.id === targetCharId
}

async function generateSingle(emotion: CardSpriteEmotion) {
  if (busy.value || inferring.value) return
  const { id: targetCharId, name: cardName } = props.character
  const targetCatalogId = catalogId.value
  persistAppearanceTags()
  const controller = new AbortController()
  activeController = controller
  busy.value = true
  try {
    const { generateCardEmotionSprite } = await import('@/composables/chat/companionImageGeneration')
    if (!isCurrentOperation(controller, targetCharId)) return
    const image = await generateCardEmotionSprite({
      cardId: targetCharId,
      cardName,
      catalogId: targetCatalogId,
      appearanceTags: appearanceTags.value,
      emotion,
      signal: controller.signal,
      onProgress: text => { if (isCurrentOperation(controller, targetCharId)) statusText.value = text },
    })
    if (!isCurrentOperation(controller, targetCharId)) return
    record.value = saveCardSpriteSlot(targetCharId, emotion, image)
    dispatchChatCardSpritesChanged()
    await loadSlotPreviews()
    if (!isCurrentOperation(controller, targetCharId)) return
    statusText.value = feedbackText('saved')
    emit('preview-emotion', emotion)
  } catch (error) {
    if (isCurrentOperation(controller, targetCharId)) {
      const msg = error instanceof Error ? error.message : feedbackText('generateError')
      statusText.value = msg
      emit('notice', typeof msg === 'function' ? msg() : msg, 'error')
    }
  } finally {
    if (activeController === controller) stopActiveOperation()
  }
}

async function generateMissing() {
  if (busy.value || inferring.value || !missingEmotions.value.length) return
  const { id: targetCharId, name: cardName } = props.character
  const targetCatalogId = catalogId.value
  persistAppearanceTags()
  const controller = new AbortController()
  activeController = controller
  busy.value = true
  try {
    const { generateCardSpriteSet } = await import('@/composables/chat/companionImageGeneration')
    if (!isCurrentOperation(controller, targetCharId)) return
    const count = await generateCardSpriteSet({
      cardId: targetCharId,
      cardName,
      catalogId: targetCatalogId,
      appearanceTags: appearanceTags.value,
      emotions: [...missingEmotions.value],
      signal: controller.signal,
      onProgress: text => { if (isCurrentOperation(controller, targetCharId)) statusText.value = text },
      onSlotReady: (emotion, image) => {
        if (!isCurrentOperation(controller, targetCharId)) return
        record.value = saveCardSpriteSlot(targetCharId, emotion, image)
        dispatchChatCardSpritesChanged()
        void loadSlotPreviews()
      },
    })
    if (isCurrentOperation(controller, targetCharId)) statusText.value = feedbackText('done', { count })
  } catch (error) {
    if (isCurrentOperation(controller, targetCharId)) {
      const msg = error instanceof Error ? error.message : feedbackText('batchError')
      statusText.value = msg
      emit('notice', typeof msg === 'function' ? msg() : msg, 'warning')
    }
  } finally {
    if (activeController === controller) stopActiveOperation()
  }
}

function cancelGeneration() {
  activeController?.abort('user-cancel')
  statusText.value = feedbackText('stopped')
}

function deleteSlot(emotion: CardSpriteEmotion) {
  record.value = removeCardSpriteSlot(props.character.id, emotion)
  dispatchChatCardSpritesChanged()
  void loadSlotPreviews()
}
</script>

<style scoped>
.sprites-panel-body { gap: var(--s-3); }
.sprites-help { margin: 0; color: var(--text-secondary); font: 400 var(--fs-label-xs)/var(--lh-body) var(--font-sans); }
.sprites-appearance-box { display: grid; gap: var(--s-2); padding: var(--s-3); border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-base); }
.sprites-appearance-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-2); }
.sprites-tags-input { width: 100%; height: auto; min-block-size: 2lh; max-block-size: 6lh; }
@supports (field-sizing:content) { .sprites-tags-input { field-sizing: content; resize: none; } }
.sprites-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-2); }
.sprites-status { color: var(--text-secondary); font: 400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.sprites-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: var(--s-3); }
.sprite-slot-card { display: grid; grid-template-rows: minmax(0, 1fr) auto; border: 1px solid var(--border-soft); border-radius: var(--r-lg); background: var(--bg-base); overflow: hidden; }
.sprite-slot-preview { aspect-ratio: 3 / 4; display: grid; place-items: center; background: var(--bg-surface); overflow: hidden; }
.sprite-slot-preview img { width: 100%; height: 100%; object-fit: cover; }
.sprite-slot-empty { display: grid; place-items: center; gap: var(--s-1); color: var(--text-secondary); font: 400 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.sprite-slot-empty .archive-icon { width: 22px; height: 22px; opacity: 0.7; }
.sprite-slot-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--s-1); padding: var(--s-2); border-top: 1px solid var(--border-soft); }
.sprite-slot-foot strong { font: 600 var(--fs-label)/var(--lh-tight) var(--font-sans); }
.sprite-slot-actions { display: flex; align-items: center; gap: 2px; }
</style>
