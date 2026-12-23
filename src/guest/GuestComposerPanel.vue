<script setup lang="ts">
import { computed, ref } from 'vue'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import StudioPagination from '@/components/ui/StudioPagination.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioSkeleton from '@/components/ui/StudioSkeleton.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import GuestScenePicker from './GuestScenePicker.vue'
import {
  GUEST_IDEAS,
  GUEST_MOOD_CHIPS,
  hasMoodSnippet,
  type GuestIdea,
  type GuestSection,
} from './guestPresets'
import type { CatalogItem, GuestRatingFilter } from './useGuestCatalog'
import { tGuestStudio } from '@/i18n/guestStudio'
import './guestCatalog.css'
import './guestComposer.css'

const section = defineModel<GuestSection>('section', { required: true })
const prompt = defineModel<string>('prompt', { required: true })

const props = defineProps<{
  character?: CatalogItem
  scene?: CatalogItem
  browsingCharacterScenes: boolean
  catalogItems: readonly CatalogItem[]
  catalogTotal: number
  catalogPage: number
  catalogPages: number
  catalogLoading: boolean
  catalogError: string
  catalogSearch: string
  catalogRating: GuestRatingFilter
  catalogCharacter?: CatalogItem
  connected: boolean
  checking: boolean
  ready: boolean
  busy: boolean
  cancelling: boolean
  hasAttempt: boolean
  error: string
  contextTitle: string
}>()

const emit = defineEmits<{
  clearSelection: []
  backToCharacterGrid: []
  openCharacterScenes: [item: CatalogItem]
  toggleSceneCharacterScope: []
  chooseItem: [item: CatalogItem]
  applyIdea: [idea: GuestIdea]
  pickRandomIdea: [activeId: string]
  toggleMood: [snippet: string]
  generate: []
  cancelAttempt: []
  reconnect: []
  'update:catalogSearch': [value: string]
  'update:catalogRating': [value: GuestRatingFilter]
  loadCatalogPage: [page: number]
  resetSceneFilters: [includeCharacter: boolean]
}>()

const promptBox = ref<HTMLTextAreaElement>()
const characterSearchBox = ref<InstanceType<typeof StudioSearch>>()
const characterScenePicker = ref<InstanceType<typeof GuestScenePicker>>()
const globalScenePicker = ref<InstanceType<typeof GuestScenePicker>>()

const characterSearchModel = computed({
  get: () => props.catalogSearch,
  set: value => emit('update:catalogSearch', value),
})

const hasSelection = computed(() => Boolean(props.character || props.scene))
const hasPromptOrSelection = computed(() => hasSelection.value || prompt.value.trim().length > 0)

const activeIdeaId = computed(() => {
  if (hasSelection.value) return ''
  const trimmed = prompt.value.trim()
  return GUEST_IDEAS.find(idea => trimmed.startsWith(idea.prompt))?.id ?? ''
})

const primaryActionLabel = computed(() => {
  if (props.cancelling) return tGuestStudio('actionStopping')
  if (props.busy) return tGuestStudio('actionStop')
  if (props.checking) return tGuestStudio('actionConnecting')
  if (props.hasAttempt) return tGuestStudio('actionResume')
  return tGuestStudio('actionDraw')
})

const promptPlaceholder = computed(() => {
  if (props.scene) return tGuestStudio('placeholderScene')
  if (props.character) return tGuestStudio('placeholderCharacter', { name: props.character.title })
  return tGuestStudio('placeholderFree')
})

function onPromptKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    emit('generate')
  }
}

function characterMonogram(title: string): string {
  return title.trim().slice(0, 1) || tGuestStudio('characterMonogramFallback')
}

function focusSearch() {
  if (section.value === 'scene') {
    globalScenePicker.value?.focusSearch()
  } else if (props.browsingCharacterScenes && props.catalogCharacter) {
    characterScenePicker.value?.focusSearch()
  } else {
    characterSearchBox.value?.focus({ preventScroll: true })
  }
}

function focusPrompt() {
  promptBox.value?.focus({ preventScroll: true })
}

defineExpose({ focusSearch, focusPrompt })
</script>

<template>
  <section class="material-drawer guest-composer" :aria-label="tGuestStudio('composerAria')">
    <div class="guest-targetBar">
      <div class="guest-targetSummary">
        <span
          class="guest-targetDot"
          :class="{ 'is-active': hasSelection }"
          aria-hidden="true"
        />
        <div class="guest-targetText">
          <strong>{{ contextTitle }}</strong>
          <small v-if="scene && character">{{ tGuestStudio('selectedCharAndScene', { name: character.title }) }}</small>
          <small v-else-if="scene">{{ tGuestStudio('selectedSceneOnly') }}</small>
          <small v-else-if="character">{{ tGuestStudio('selectedCharOnly') }}</small>
          <small v-else>{{ prompt.trim() ? tGuestStudio('freePromptActive') : tGuestStudio('freePromptEmpty') }}</small>
        </div>
      </div>
      <button
        v-if="hasSelection"
        class="btn btn-quiet btn-sm"
        type="button"
        @click="emit('clearSelection')"
      >
        {{ tGuestStudio('clear') }}
      </button>
    </div>

    <TabsRoot v-model="section" class="guest-tabsRoot">
      <TabsList class="workbench-tabs guest-tabsList" :aria-label="tGuestStudio('creationStartAria')">
        <AnimatedSelection variant="underline" tone="character" />
        <TabsTrigger value="character" as-child>
          <button type="button" @click="browsingCharacterScenes && emit('backToCharacterGrid')">
            <ArchiveIcon name="character" />{{ tGuestStudio('tabCharacter') }}
          </button>
        </TabsTrigger>
        <TabsTrigger value="scene" as-child>
          <button type="button"><ArchiveIcon name="scene" />{{ tGuestStudio('tabScene') }}</button>
        </TabsTrigger>
        <TabsTrigger value="free" as-child>
          <button type="button"><ArchiveIcon name="spark" />{{ tGuestStudio('tabFree') }}</button>
        </TabsTrigger>
      </TabsList>

      <div class="guest-picker">
        <TabsContent value="character" class="guest-tabPane">
          <GuestScenePicker
            v-if="browsingCharacterScenes && catalogCharacter"
            ref="characterScenePicker"
            :items="catalogItems"
            :total="catalogTotal"
            :page="catalogPage"
            :pages="catalogPages"
            :loading="catalogLoading"
            :error="catalogError"
            :search="catalogSearch"
            :rating="catalogRating"
            :filter-character="catalogCharacter"
            :connected="connected"
            :checking="checking"
            :selected-scene-id="scene?.id"
            :selected-character="character"
            show-back
            :search-label="tGuestStudio('searchCharScenesLabel')"
            :search-placeholder="tGuestStudio('searchCharScenesPlaceholder')"
            :empty-hint="tGuestStudio('charScenesEmpty', { name: catalogCharacter.title })"
            @update:search="emit('update:catalogSearch', $event)"
            @update:rating="emit('update:catalogRating', $event)"
            @load-page="emit('loadCatalogPage', $event)"
            @choose="emit('chooseItem', $event)"
            @back="emit('backToCharacterGrid')"
            @reconnect="emit('reconnect')"
            @switch-to-free="section = 'free'"
            @reset-filters="emit('resetSceneFilters', false)"
          />

          <template v-else>
            <StudioSearch
              ref="characterSearchBox"
              v-model="characterSearchModel"
              size="sm"
              :label="tGuestStudio('searchCharacterLabel')"
              :placeholder="tGuestStudio('searchCharacterPlaceholder')"
            >
              <template #input="{ inputProps }">
                <input v-bind="inputProps" v-model="characterSearchModel" maxlength="160" />
              </template>
            </StudioSearch>

            <div v-if="character" class="guest-selectedBanner">
              <span>{{ tGuestStudio('selectedPrefix') }} <strong>{{ character.title }}</strong></span>
              <button
                class="btn btn-ghost btn-sm"
                type="button"
                @click="emit('openCharacterScenes', character)"
              >
                {{ tGuestStudio('pickHerScenes') }}
              </button>
            </div>

            <div v-if="!connected && checking" class="guest-skeletonGrid">
              <StudioSkeleton v-for="n in 6" :key="n" variant="line" height="52px" />
            </div>
            <div v-else-if="!connected" class="guest-inlineState">
              <p>{{ tGuestStudio('offlineCharsHint') }}</p>
              <div class="guest-inlineActions">
                <button class="btn btn-ghost btn-sm" type="button" @click="emit('reconnect')">{{ tGuestStudio('reconnect') }}</button>
                <button class="btn btn-quiet btn-sm" type="button" @click="section = 'free'">{{ tGuestStudio('seeFreeIdeasFirst') }}</button>
              </div>
            </div>
            <div v-else-if="catalogError" class="guest-inlineState is-error" role="alert">
              <p>{{ catalogError }}</p>
              <button class="btn btn-ghost btn-sm" type="button" @click="emit('loadCatalogPage', catalogPage)">{{ tGuestStudio('retry') }}</button>
            </div>
            <div v-else-if="catalogLoading" class="guest-skeletonGrid">
              <StudioSkeleton v-for="n in 6" :key="n" variant="line" height="52px" />
            </div>
            <div v-else-if="!catalogItems.length" class="guest-inlineState">
              <p>{{ tGuestStudio('emptyCharsHint') }}</p>
              <button
                v-if="catalogSearch"
                class="btn btn-quiet btn-sm"
                type="button"
                @click="emit('update:catalogSearch', '')"
              >
                {{ tGuestStudio('clearSearch') }}
              </button>
            </div>
            <div v-else class="guest-characterGrid">
              <button
                v-for="item in catalogItems"
                :key="`${item.kind}:${item.id}`"
                type="button"
                class="guest-characterCard"
                :data-char-id="item.id"
                :aria-pressed="character?.id === item.id"
                @click="emit('chooseItem', item)"
              >
                <span class="guest-characterBadge" aria-hidden="true">{{ characterMonogram(item.title) }}</span>
                <span class="guest-characterMeta">
                  <strong>{{ item.title }}</strong>
                  <small v-if="item.category">{{ item.category }}</small>
                </span>
                <ArchiveIcon
                  v-if="character?.id === item.id"
                  name="success"
                  class="guest-itemCheck"
                />
              </button>
            </div>

            <StudioPagination
              v-if="catalogPages > 1"
              compact
              :label="tGuestStudio('characterPaginationAria')"
              :model-value="catalogPage"
              :pages="catalogPages"
              :disabled="catalogLoading"
              @update:model-value="emit('loadCatalogPage', $event)"
            />
          </template>
        </TabsContent>

        <TabsContent value="scene" class="guest-tabPane">
          <GuestScenePicker
            ref="globalScenePicker"
            :items="catalogItems"
            :total="catalogTotal"
            :page="catalogPage"
            :pages="catalogPages"
            :loading="catalogLoading"
            :error="catalogError"
            :search="catalogSearch"
            :rating="catalogRating"
            :filter-character="catalogCharacter"
            :connected="connected"
            :checking="checking"
            :selected-scene-id="scene?.id"
            :selected-character="character"
            allow-character-scope-toggle
            :search-label="tGuestStudio('searchScenesLabel')"
            :search-placeholder="tGuestStudio('searchScenesPlaceholder')"
            @update:search="emit('update:catalogSearch', $event)"
            @update:rating="emit('update:catalogRating', $event)"
            @load-page="emit('loadCatalogPage', $event)"
            @choose="emit('chooseItem', $event)"
            @toggle-character-scope="emit('toggleSceneCharacterScope')"
            @reconnect="emit('reconnect')"
            @switch-to-free="section = 'free'"
            @reset-filters="emit('resetSceneFilters', true)"
          />
        </TabsContent>

        <TabsContent value="free" class="guest-tabPane">
          <div class="guest-paneBar">
            <span class="guest-paneHint">{{ tGuestStudio('freeIdeaHint') }}</span>
            <button class="btn btn-quiet btn-sm" type="button" @click="emit('pickRandomIdea', activeIdeaId)">
              <ArchiveIcon name="dice" />{{ tGuestStudio('randomIdea') }}
            </button>
          </div>

          <div class="guest-ideaGrid">
            <button
              v-for="idea in GUEST_IDEAS"
              :key="idea.id"
              type="button"
              class="guest-ideaCard"
              :aria-pressed="activeIdeaId === idea.id"
              @click="emit('applyIdea', idea)"
            >
              <span class="guest-ideaIcon" aria-hidden="true">
                <ArchiveIcon :name="idea.icon" />
              </span>
              <span class="guest-ideaCopy">
                <strong>{{ tGuestStudio(idea.titleKey) }}</strong>
                <small>{{ tGuestStudio(idea.captionKey) }}</small>
              </span>
            </button>
          </div>
        </TabsContent>
      </div>
    </TabsRoot>

    <div class="guest-promptSection">
      <div class="guest-promptHeader">
        <label for="guest-description">{{ hasSelection ? tGuestStudio('promptLabelExtra') : tGuestStudio('promptLabelDefault') }}</label>
        <div class="guest-promptMeta">
          <span class="guest-charCount">{{ prompt.length }} / 4000</span>
          <button
            v-if="prompt"
            class="btn btn-quiet btn-sm guest-clearPromptBtn"
            type="button"
            @click="prompt = ''"
          >
            {{ tGuestStudio('clearPrompt') }}
          </button>
        </div>
      </div>

      <textarea
        id="guest-description"
        ref="promptBox"
        v-model="prompt"
        class="textarea guest-textarea"
        maxlength="4000"
        rows="3"
        :placeholder="promptPlaceholder"
        @keydown="onPromptKeydown"
      />

      <div class="guest-moodSection">
        <span class="guest-moodLabel">{{ tGuestStudio('moodTitle') }}</span>
        <div class="guest-moodRow" role="group" :aria-label="tGuestStudio('moodGroupAria')">
          <button
            v-for="chip in GUEST_MOOD_CHIPS"
            :key="chip.id"
            type="button"
            class="guest-moodChip"
            :aria-pressed="hasMoodSnippet(prompt, chip.snippet)"
            @click="emit('toggleMood', chip.snippet)"
          >
            <ArchiveIcon :name="chip.icon" />{{ tGuestStudio(chip.labelKey) }}
          </button>
        </div>
      </div>
    </div>

    <footer class="guest-submitBar">
      <div v-if="error" class="guest-statusBanner is-error" role="alert">
        <ArchiveIcon name="warning" />
        <span>{{ error }}</span>
        <button
          v-if="!connected && !checking"
          class="btn btn-quiet btn-sm"
          type="button"
          @click="emit('reconnect')"
        >
          {{ tGuestStudio('reconnectShort') }}
        </button>
      </div>
      <div v-else-if="hasAttempt && !busy && !cancelling" class="guest-statusBanner" role="status">
        <ArchiveIcon name="info" />
        <span>{{ tGuestStudio('pendingAttemptHint') }}</span>
        <button class="btn btn-quiet btn-sm" type="button" @click="emit('cancelAttempt')">{{ tGuestStudio('cancelOriginalTask') }}</button>
      </div>
      <div v-else-if="connected && !ready && !busy" class="guest-statusBanner" role="status">
        <ArchiveIcon name="info" />
        <span>{{ tGuestStudio('hostPreparingHint') }}</span>
      </div>

      <button
        class="btn btn-lg guest-submitBtn"
        :class="busy ? 'btn-danger' : 'btn-primary'"
        type="button"
        :disabled="cancelling || checking || (!ready && !busy && !hasAttempt)"
        @click="emit('generate')"
      >
        <ArchiveIcon :name="busy ? 'stop' : hasAttempt ? 'refresh' : 'spark'" />
        <span>{{ primaryActionLabel }}</span>
      </button>

      <p class="guest-submitHint">
        <template v-if="busy">{{ tGuestStudio('submitHintBusy') }}</template>
        <template v-else-if="!hasPromptOrSelection">{{ tGuestStudio('submitHintDefault') }}</template>
        <template v-else>{{ tGuestStudio('submitHintReady', { title: contextTitle }) }}</template>
      </p>
    </footer>
  </section>
</template>
