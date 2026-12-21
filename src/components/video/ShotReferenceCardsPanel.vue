<template>
  <section class="video-panel shot-reference-panel" aria-labelledby="shotReferencesTitle">
    <div class="shot-reference-section">
      <div class="shot-reference-header-row">
        <div class="shot-reference-title-group">
          <h2 id="shotReferencesTitle">{{ videoShotEditorText('refCardsTitle') }}</h2>
          <span class="field-hint">{{ videoShotEditorText('refCardsHint') }}</span>
          <span v-if="loadingCardIndex !== null" class="shot-ref-loading">
            <ArchiveIcon name="spark" /> {{ videoShotEditorText('refCardsLoading', { index: (loadingCardIndex ?? 0) + 1 }) }}
          </span>
        </div>
        <button
          v-if="cards.length < 4"
          class="btn btn-ghost btn-xs"
          type="button"
          :disabled="disabled"
          @click="emit('addCard')"
        ><ArchiveIcon name="gallery" />{{ videoShotEditorText('refCardsAddChar') }}</button>
      </div>
      <div class="shot-reference-grid">
        <div v-for="(card, cardIndex) in cards" :key="cardIndex" class="shot-reference-card">
          <div class="shot-reference-head">
            <strong>{{ videoShotEditorText('castRole', { index: cardIndex + 1 }) }}</strong>
            <input
              :value="card.label"
              :disabled="disabled"
              :aria-label="videoShotEditorText('refCardNameAria', { index: cardIndex + 1 })"
              class="input input-tight"
              maxlength="20"
              :placeholder="videoShotEditorText('refCardNamePlaceholder')"
              @input="emit('updateLabel', cardIndex, ($event.target as HTMLInputElement).value)"
            />
            <StudioSelect
              class="shot-card-quick-select"
              size="sm"
              :label="videoShotEditorText('refCardProfileSelectLabel')"
              :groups="characterGroups"
              :model-value="card.characterId || ''"
              :disabled="disabled"
              @update:model-value="(value) => emit('selectCharacter', cardIndex, String(value))"
            />
            <StudioTooltip v-if="cards.length > 1" anchor :content="videoShotEditorText('refCardRemoveTooltip')">
              <button
                class="btn btn-ghost btn-xs shot-card-remove-btn"
                type="button"
                :disabled="disabled"
                :aria-label="videoShotEditorText('refCardRemoveAria', { index: cardIndex + 1 })"
                @click="emit('removeCard', cardIndex)"
              ><ArchiveIcon name="close" /></button>
            </StudioTooltip>
          </div>

          <p v-if="profileFailed(card)" class="shot-reference-hint" role="status">
            {{ videoShotEditorText('refCardProfileUnread') }}
            <button
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="disabled || loadingAssets"
              @click="emit('retryProfile', cardIndex)"
            >{{ videoShotEditorText('refCardRetryProfile') }}</button>
          </p>
          <!-- 服装形态药丸选择器 (Outfit Pills) -->
          <div v-if="getCharOutfits(card.characterId).length > 1" class="shot-card-outfit-pills">
            <button
              v-for="outfit in getCharOutfits(card.characterId)"
              :key="outfit.id"
              type="button"
              class="shot-card-outfit-pill"
              :class="{ active: (card.outfitId || 'default') === outfit.id || (!card.outfitId && outfit.default) }"
              :aria-pressed="(card.outfitId || 'default') === outfit.id || (!card.outfitId && outfit.default)"
              :disabled="disabled"
              @click="emit('switchOutfit', cardIndex, outfit.id)"
            >
              <ArchiveIcon name="wardrobe" />
              <span>{{ outfit.name }}</span>
            </button>
          </div>

          <div class="shot-reference-images">
            <StudioTooltip
              v-for="(image, imageIndex) in card.images"
              :key="image.id"
              anchor
              :content="videoShotEditorText('refImageRemoveTooltip')"
            >
              <button
                type="button"
                class="shot-reference-remove"
                :disabled="disabled"
                :aria-label="videoShotEditorText('refImageRemoveAria', { cardIndex: cardIndex + 1, imageIndex: imageIndex + 1 })"
                @click="removeReferenceWithFocus(cardIndex, imageIndex, $event)"
              >
                <img
                  v-if="image.url"
                  class="shot-reference-thumb"
                  :src="image.url"
                  :alt="videoShotEditorText('refImageAlt', { cardIndex: cardIndex + 1, imageIndex: imageIndex + 1 })"
                  loading="lazy"
                />
                <span v-else class="shot-reference-hint">{{ image.sourceName || videoShotEditorText('refImagePendingRestore') }}</span>
              </button>
            </StudioTooltip>
            <button
              v-if="card.images.length < 4"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="disabled"
              @click="emit('pickReference', cardIndex)"
            ><ArchiveIcon name="upload" />{{ videoShotEditorText('refImageUploadBtn') }}</button>
            <button
              v-if="card.images.some(image => !image.name)"
              class="btn btn-ghost btn-sm"
              type="button"
              :disabled="disabled || loadingAssets"
              @click="emit('retryReferences', cardIndex)"
            >
              {{ videoShotEditorText('refImageRetryUpload') }}
            </button>
          </div>
          <p class="shot-reference-hint">
            {{ videoShotEditorText(card.images.some(image => !image.name) ? 'refImageCountPending' : 'refImageCount', { count: card.images.length }) }}
          </p>
          <p v-if="card.images.some(image => image.issue)" class="shot-reference-hint" role="status">{{ card.images.find(image => image.issue)?.issue }}</p>
          <p v-if="card.images.some(image => !image.imageId || image.needsSave)" class="shot-reference-hint">{{ videoShotEditorText('refImageUnsavedHint') }}</p>
          <input
            :ref="(el) => setReferenceInput(el, cardIndex)"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            class="shot-frame-input"
            @change="emit('referencePicked', cardIndex, $event)"
          />
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { nextTick, type ComponentPublicInstance } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect, { type StudioSelectGroup } from '@/components/ui/StudioSelect.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import type { PopularOutfit } from '@/types/character'
import type { ReferenceCard } from './useReferenceCards'
import { videoShotEditorText } from '@/i18n/videoShotEditor'

defineProps<{
  cards: ReferenceCard[]
  disabled: boolean
  loadingAssets: boolean
  loadingCardIndex: number | null
  characterGroups: StudioSelectGroup[]
  profileFailed: (card: ReferenceCard) => boolean
  getCharOutfits: (characterId?: string) => PopularOutfit[]
  setReferenceInput: (el: Element | ComponentPublicInstance | null, index: number) => void
}>()

const emit = defineEmits<{
  addCard: []
  removeCard: [cardIndex: number]
  updateLabel: [cardIndex: number, label: string]
  selectCharacter: [cardIndex: number, characterId: string]
  retryProfile: [cardIndex: number]
  switchOutfit: [cardIndex: number, outfitId: string]
  removeReference: [cardIndex: number, imageIndex: number]
  pickReference: [cardIndex: number]
  retryReferences: [cardIndex: number]
  referencePicked: [cardIndex: number, event: Event]
}>()

async function removeReferenceWithFocus(cardIndex: number, imageIndex: number, event: MouseEvent) {
  const group = (event.currentTarget as HTMLElement).closest('.shot-reference-images')
  emit('removeReference', cardIndex, imageIndex)
  await nextTick()
  const buttons = group?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
  buttons?.[Math.min(imageIndex, buttons.length - 1)]?.focus({ preventScroll: true })
}
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.shot-reference-section { @apply tw:grid tw:gap-s-3; }
.shot-reference-header-row { @apply tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:flex-wrap; }
.shot-reference-title-group { @apply tw:grid tw:gap-s-1 tw:min-w-0; }
.shot-reference-title-group h2 { margin:0; font-size:var(--fs-title-sm); font-weight:600; }
.shot-ref-loading { @apply tw:text-accent tw:text-label-xs tw:font-semibold; }
.shot-reference-grid { @apply tw:grid; grid-template-columns: repeat(2, minmax(0, 1fr)); @apply tw:gap-s-3; }
.shot-card-remove-btn { @apply tw:text-danger-text; padding: 1px 6px; font-weight: bold; }
.shot-reference-card { @apply tw:grid tw:gap-s-3 tw:p-s-3; border:0; @apply tw:rounded-md; background:var(--bg-base); }
.shot-reference-head { @apply tw:flex tw:items-center tw:gap-s-2 tw:flex-wrap; }
.shot-reference-head strong { @apply tw:text-body-sm tw:whitespace-nowrap; }
.shot-card-quick-select { flex: 1 1 140px; }
.input-tight { @apply tw:min-h-[28px]; padding: 2px var(--s-2); @apply tw:text-label-xs; }
.shot-card-outfit-pills { @apply tw:flex tw:flex-wrap tw:gap-[4px]; padding: 2px 0; }
.shot-card-outfit-pill {
  @apply tw:inline-flex tw:items-center tw:gap-[3px];
  min-height:32px; padding:var(--s-1) var(--s-2); border:1px solid transparent;
  @apply tw:rounded-pill; background: var(--bg-surface);
  @apply tw:text-label-xs tw:text-secondary tw:cursor-pointer;
}
.shot-card-outfit-pill:hover:not(:disabled) { @apply tw:border-strong tw:text-primary; }
.shot-card-outfit-pill.active { @apply tw:border-strong; background:var(--bg-elevated); @apply tw:text-primary tw:font-semibold; }
.shot-card-outfit-pill:disabled { color:var(--text-disabled); background:var(--bg-elevated); border-color:var(--border-soft); cursor:not-allowed; }
.shot-reference-images { @apply tw:flex tw:flex-wrap tw:gap-s-2 tw:items-center; }
.shot-reference-remove { @apply tw:inline-flex tw:p-0; border: 0; @apply tw:rounded-sm; background: transparent; @apply tw:cursor-pointer; }
.shot-reference-remove:focus-visible { outline: none; box-shadow: var(--focus-shadow); }
.shot-reference-remove:disabled { @apply tw:cursor-not-allowed; }
.shot-reference-thumb { @apply tw:w-[64px] tw:h-[80px] tw:object-contain tw:rounded-sm; border:1px solid var(--border-soft); background:var(--bg-surface); @apply tw:cursor-pointer; }
.shot-reference-hint { @apply tw:m-0 tw:text-muted tw:text-label-xs; }
.shot-frame-input { @apply tw:hidden; }
@media (max-width: 768px) {
  .shot-reference-grid { grid-template-columns: 1fr; }
}
@container (max-width:620px) {
  .shot-reference-grid { grid-template-columns:minmax(0,1fr); }
}
</style>
