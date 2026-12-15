<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, toRaw, useId, watch } from 'vue'
import {
  videoVisualSlots, type VideoPromptAudio, type VideoPromptMode,
  type VideoPromptRecipe, type VideoVisualSlot,
} from '../../../types/videoPrompt'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import {
  matchesVideoBlockQuery, matchesVideoPresetRating, pickRandomVideoPreset, presetCategoriesFor,
  summarizeVideoRecipe, videoMusicChoices, videoMusicSections, videoPresetRatings,
  videoPromptGroups, videoPromptPresets, videoSoundChoices, videoSoundSections,
  type VideoPresetCategory, type VideoPromptBlockOption, type VideoPromptPreset,
  type VideoPromptSlotGroup, type VideoRecipeSummaryItem,
} from './videoPromptPresets'

const PRESET_COLLAPSED_LIMIT = 6

const props = defineProps<{
  mode: VideoPromptMode
  supportsAudio: boolean
  supportsDialogueAndMusic: boolean
  disabled: boolean
}>()
const recipe = defineModel<VideoPromptRecipe>({ required: true })
const id = useId()
const ratingId = `${id}-preset-rating`
const searchId = `${id}-block-search`
const rating = ref<string | number>('all')
const category = ref<'all' | VideoPresetCategory>('all')
const presetsExpanded = ref(false)
const blockSearch = ref('')
const activeSectionId = ref('all')
const hoveredOption = shallowRef<VideoPromptBlockOption | null>(null)
const slotTabElements = new Map<VideoVisualSlot, HTMLButtonElement>()

const categories = computed(() => presetCategoriesFor(props.mode, rating.value))
const groups = computed(() => videoPromptGroups(props.mode, rating.value, rating.value === 'all' ? undefined : recipe.value))
const activeSlot = ref<VideoVisualSlot>(groups.value[0]?.slot ?? 'action')
const ratingPresets = computed(() => videoPromptPresets[props.mode].filter(preset => matchesVideoPresetRating(preset, rating.value)))
const filteredPresets = computed(() => category.value === 'all'
  ? ratingPresets.value
  : ratingPresets.value.filter(preset => preset.category === category.value))
const visiblePresets = computed(() => presetsExpanded.value
  ? filteredPresets.value
  : filteredPresets.value.slice(0, PRESET_COLLAPSED_LIMIT))
const hasMorePresets = computed(() => filteredPresets.value.length > PRESET_COLLAPSED_LIMIT)
const summary = computed(() => summarizeVideoRecipe(props.mode, recipe.value, props.supportsAudio, props.supportsDialogueAndMusic))
const previous = shallowRef<{
  recipe: VideoPromptRecipe
  applied: VideoPromptRecipe
  button: HTMLElement | null
  kind: 'preset' | 'clear'
}>()
const restorable = computed(() => previous.value?.applied === toRaw(recipe.value) ? previous.value : undefined)
const notice = ref('')
// A draft recovery can replace the recipe without remounting the same creative mode.
watch(recipe, () => {
  if (previous.value && !restorable.value) {
    previous.value = undefined
    notice.value = ''
  }
})
const languages = [
  { value: '', label: '自动识别' }, { value: 'zh', label: '中文' }, { value: 'en', label: '英文' }, { value: 'ja', label: '日文' },
]

const selectedVisualCount = computed(() => groups.value.filter(group => Boolean(recipe.value[group.slot])).length)
const activeGroup = computed<VideoPromptSlotGroup | undefined>(() =>
  groups.value.find(group => group.slot === activeSlot.value) ?? groups.value[0])
const trimmedSearch = computed(() => blockSearch.value.trim())

const visibleSections = computed(() => {
  const group = activeGroup.value
  if (!group) return []
  if (activeSectionId.value === 'all') return group.sections
  return group.sections.filter(section => section.id === activeSectionId.value)
})

const searchMatchesBySlot = computed(() => {
  const query = trimmedSearch.value
  if (!query) return []
  const ordered = [
    ...groups.value.filter(group => group.slot === activeSlot.value),
    ...groups.value.filter(group => group.slot !== activeSlot.value),
  ]
  return ordered
    .map(group => ({
      group,
      options: group.sections.flatMap(section => section.options).filter(option => matchesVideoBlockQuery(option, query)),
    }))
    .filter(entry => entry.options.length > 0)
})

const searchMatchCountMap = computed(() => {
  const counts = new Map<VideoVisualSlot, number>()
  for (const entry of searchMatchesBySlot.value) counts.set(entry.group.slot, entry.options.length)
  return counts
})

const totalSearchMatches = computed(() =>
  searchMatchesBySlot.value.reduce((total, entry) => total + entry.options.length, 0))

const activeSelectedOption = computed(() => {
  const group = activeGroup.value
  if (!group) return undefined
  const value = recipe.value[group.slot]
  if (!value) return undefined
  return group.options.find(option => option.value === value)
})

const previewOption = computed(() => hoveredOption.value ?? activeSelectedOption.value)

const audioSummaryText = computed(() => {
  const parts: string[] = []
  const soundLabel = selectedChoiceLabel(videoSoundChoices, recipe.value.audio?.sound)
  if (soundLabel) parts.push(soundLabel)
  if (props.supportsDialogueAndMusic) {
    const musicLabel = selectedChoiceLabel(videoMusicChoices, recipe.value.audio?.music)
    if (musicLabel) parts.push(musicLabel)
    if (recipe.value.audio?.dialogue?.trim()) parts.push('含对白')
  }
  return parts.join(' · ')
})

watch([() => props.mode, rating, categories], ([, , nextCategories]) => {
  if (!nextCategories.some(item => item.id === category.value)) category.value = 'all'
})

watch(() => props.mode, () => {
  blockSearch.value = ''
  activeSectionId.value = 'all'
  hoveredOption.value = null
})

watch(groups, nextGroups => {
  if (!nextGroups.some(group => group.slot === activeSlot.value)) {
    activeSlot.value = nextGroups[0]?.slot ?? 'action'
  }
}, { immediate: true })

watch([activeSlot, activeGroup], ([, group]) => {
  hoveredOption.value = null
  if (!group || !group.sections.some(section => section.id === activeSectionId.value)) {
    activeSectionId.value = 'all'
  }
})

watch([() => props.mode, rating, category], () => {
  const index = filteredPresets.value.findIndex(preset => isSelected(preset))
  if (index >= PRESET_COLLAPSED_LIMIT) presetsExpanded.value = true
}, { immediate: true })

function tabId(slot: VideoVisualSlot) {
  return `${id}-tab-${slot}`
}

function registerSlotTab(slot: VideoVisualSlot, element: unknown) {
  if (element instanceof HTMLButtonElement) slotTabElements.set(slot, element)
  else slotTabElements.delete(slot)
}

function selectSlotTab(slot: VideoVisualSlot, options?: { focus?: boolean; keepSearch?: boolean }) {
  activeSlot.value = slot
  if (!options?.keepSearch && blockSearch.value) blockSearch.value = ''
  void nextTick(() => {
    const tab = slotTabElements.get(slot)
    if (!tab) return
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (options?.focus) tab.focus({ preventScroll: true })
  })
}

function onSlotTabKeydown(event: KeyboardEvent, index: number) {
  const list = groups.value
  if (!list.length) return
  let nextIndex: number | null = null
  if (event.key === 'ArrowRight') nextIndex = (index + 1) % list.length
  else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + list.length) % list.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = list.length - 1
  if (nextIndex === null) return
  event.preventDefault()
  const target = list[nextIndex]
  if (target) selectSlotTab(target.slot, { focus: true, keepSearch: true })
}

function isSelected(preset: VideoPromptPreset) {
  return videoVisualSlots.every(slot => recipe.value[slot] === preset.recipe[slot])
    && recipe.value.audio?.sound === preset.recipe.audio?.sound
    && recipe.value.audio?.music === preset.recipe.audio?.music
}

function withAudio(next: VideoPromptRecipe, audio: VideoPromptAudio) {
  if (Object.keys(audio).length) next.audio = audio
  else delete next.audio
  return next
}

function applyPreset(preset: VideoPromptPreset, button: HTMLElement | null) {
  if (isSelected(preset)) return
  const { dialogue, language } = recipe.value.audio ?? {}
  const audio = { ...preset.recipe.audio, ...(dialogue ? { dialogue } : {}), ...(language ? { language } : {}) }
  const next = withAudio({ ...preset.recipe }, audio)
  previous.value = { recipe: recipe.value, applied: next, button, kind: 'preset' }
  recipe.value = next
  const index = filteredPresets.value.findIndex(item => item.id === preset.id)
  if (index >= PRESET_COLLAPSED_LIMIT) presetsExpanded.value = true
  notice.value = `已载入「${preset.title}」。`
}

function choosePreset(preset: VideoPromptPreset, event: MouseEvent) {
  applyPreset(preset, event.currentTarget as HTMLButtonElement)
}

function pickRandomPreset(event: MouseEvent) {
  const current = filteredPresets.value.find(preset => isSelected(preset))
  const next = pickRandomVideoPreset(props.mode, rating.value, category.value, current?.id)
  if (!next) return
  if (category.value !== 'all' && next.category !== category.value) category.value = 'all'
  applyPreset(next, event.currentTarget as HTMLButtonElement)
}

function clearRecipe(event: MouseEvent) {
  if (!summary.value.items.length) return
  const next: VideoPromptRecipe = {}
  previous.value = { recipe: recipe.value, applied: next, button: event.currentTarget as HTMLButtonElement, kind: 'clear' }
  recipe.value = next
  notice.value = '已清空已选积木。'
}

async function undoPrevious() {
  const edit = restorable.value
  if (!edit) return
  recipe.value = edit.recipe
  previous.value = undefined
  notice.value = edit.kind === 'clear' ? '已恢复清空前的积木。' : '已恢复选预设前的积木。'
  await nextTick()
  if (document.activeElement === document.body) {
    const target = edit.button?.isConnected ? edit.button : document.getElementById(ratingId)
    target?.focus({ preventScroll: true })
  }
}

function setSlot(slot: VideoVisualSlot, value: string) {
  const next = { ...recipe.value }
  if (value) next[slot] = value
  else delete next[slot]
  recipe.value = next
  previous.value = undefined
}

function toggleSlotOption(group: VideoPromptSlotGroup, option: VideoPromptBlockOption) {
  const alreadySelected = (recipe.value[group.slot] ?? '') === option.value
  if (alreadySelected) {
    setSlot(group.slot, '')
    notice.value = `已取消${group.label}「${option.label}」。`
    return
  }
  setSlot(group.slot, option.value)
  notice.value = `已选择${group.label}「${option.label}」。`
}

function clearSlot(group: VideoPromptSlotGroup) {
  if (!recipe.value[group.slot]) return
  setSlot(group.slot, '')
  notice.value = `已重置${group.label}为${group.emptyLabel}。`
}

function setAudio<K extends keyof VideoPromptAudio>(key: K, value: VideoPromptAudio[K]) {
  const audio = { ...recipe.value.audio }
  if (value) audio[key] = value
  else delete audio[key]
  recipe.value = withAudio({ ...recipe.value }, audio)
  previous.value = undefined
}

function toggleAudioOption(key: 'sound' | 'music', option: VideoPromptBlockOption) {
  const alreadySelected = (recipe.value.audio?.[key] ?? '') === option.value
  const label = key === 'sound' ? '声景' : '配乐'
  if (alreadySelected) {
    setAudio(key, undefined)
    notice.value = `已取消${label}「${option.label}」。`
    return
  }
  setAudio(key, option.value)
  notice.value = `已选择${label}「${option.label}」。`
}

function setLanguage(value: string | number) {
  setAudio('language', value === 'zh' || value === 'en' || value === 'ja' ? value : undefined)
}

function removeSummaryItem(item: VideoRecipeSummaryItem) {
  if (item.slot) {
    setSlot(item.slot, '')
    notice.value = `已移除${item.slotLabel}「${item.label}」。`
    return
  }
  if (item.audioKey) {
    setAudio(item.audioKey, undefined)
    notice.value = `已移除${item.slotLabel}「${item.label}」。`
  }
}

function selectedSlotLabel(group: VideoPromptSlotGroup) {
  const current = recipe.value[group.slot]
  if (!current) return ''
  return group.options.find(option => option.value === current)?.label ?? ''
}

function selectedChoiceLabel(choices: readonly { value: string; label: string }[], current?: string) {
  if (!current) return ''
  return choices.find(choice => choice.value === current)?.label ?? ''
}

function selectedChoiceText(choices: readonly { value: string; text: string }[], current?: string) {
  if (!current) return ''
  return choices.find(choice => choice.value === current)?.text ?? ''
}
</script>

<template>
  <div class="video-prompt-workbench">
    <fieldset class="workbench-group" :disabled="disabled">
      <div class="workbench-preset-bar">
        <legend class="field-label">精选场景预设</legend>
        <div class="workbench-preset-controls">
          <button class="btn btn-quiet btn-sm" type="button" :disabled="disabled || !filteredPresets.length" @click="pickRandomPreset">
            <ArchiveIcon name="dice" />随机搭一组
          </button>
          <StudioSelect :id="ratingId" v-model="rating" label="预设分级" size="sm" inline :options="videoPresetRatings" :disabled="disabled" />
        </div>
      </div>

      <div v-if="categories.length > 2" class="workbench-categories studio-segments studio-segments--compact" data-fluid-glass role="group" aria-label="预设分类">
        <AnimatedSelection />
        <button v-for="cat in categories" :key="cat.id" type="button" :aria-pressed="category === cat.id" :disabled="disabled" @click="category = cat.id">
          {{ cat.label }}
        </button>
      </div>

      <div v-if="visiblePresets.length" class="workbench-presets">
        <button v-for="preset in visiblePresets" :key="preset.id" class="btn btn-ghost workbench-preset" type="button"
          :aria-pressed="isSelected(preset)" @click="choosePreset(preset, $event)">
          <span class="workbench-preset-icon"><ArchiveIcon :name="preset.icon" /></span>
          <span class="workbench-preset-text">
            <strong>{{ preset.title }} <span v-if="preset.rating && preset.rating !== 'All'" class="workbench-grade" :data-rating="preset.rating">{{ preset.rating }}</span></strong>
            <small>{{ preset.summary }}</small>
          </span>
          <ArchiveIcon class="workbench-check" name="success" />
        </button>
      </div>
      <p v-else class="field-hint workbench-empty-hint">当前筛选下暂无预设，试试切换分级或直接点选下方积木。</p>

      <div v-if="hasMorePresets" class="workbench-preset-more">
        <button class="btn btn-quiet btn-sm" type="button" :aria-expanded="presetsExpanded" @click="presetsExpanded = !presetsExpanded">
          {{ presetsExpanded ? '收起部分预设' : `展开全部 ${filteredPresets.length} 套预设` }}
        </button>
      </div>
    </fieldset>

    <div v-if="summary.items.length || restorable" class="workbench-summary-card" aria-label="当前积木组合">
      <div class="workbench-summary-head">
        <span class="field-label">当前积木组合</span>
        <div class="workbench-summary-actions">
          <button v-if="restorable" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="undoPrevious">
            {{ restorable.kind === 'clear' ? '恢复已清空积木' : '撤销预设' }}
          </button>
          <button v-if="summary.items.length" class="btn btn-quiet btn-sm" type="button" :disabled="disabled" @click="clearRecipe">
            清空积木
          </button>
        </div>
      </div>
      <div v-if="summary.items.length" class="workbench-summary-tags">
        <button v-for="item in summary.items" :key="item.key" type="button" class="workbench-summary-tag"
          :disabled="disabled" :aria-label="`移除 ${item.slotLabel}：${item.label}`" @click="removeSummaryItem(item)">
          <span>{{ item.slotLabel }} · {{ item.label }}</span>
          <ArchiveIcon name="close" class="workbench-tag-remove" />
        </button>
      </div>
      <p v-if="summary.prose" class="workbench-summary-prose">{{ summary.prose }}</p>
    </div>

    <p class="sr-only" role="status">{{ notice }}</p>

    <details class="workbench-details" open>
      <StudioDisclosureSummary class="workbench-summary">
        <span>调整积木</span>
        <small v-if="selectedVisualCount" class="workbench-disclosure-meta">已选 {{ selectedVisualCount }} / {{ groups.length }}</small>
      </StudioDisclosureSummary>

      <fieldset class="workbench-group workbench-builder" :disabled="disabled" data-disclosure-content>
        <div class="workbench-builder-toolbar">
          <StudioSearch :id="searchId" v-model="blockSearch" class="workbench-search" size="sm"
            label="搜索视频词条" placeholder="搜词条或画面，如 樱花、舞步、推进、雨夜…" />
        </div>

        <div class="workbench-slot-tabs" role="tablist" aria-label="视频积木维度">
          <button
            v-for="(group, index) in groups"
            :key="group.slot"
            :id="tabId(group.slot)"
            :ref="el => registerSlotTab(group.slot, el)"
            type="button"
            role="tab"
            class="workbench-slot-tab"
            :class="{ 'has-value': Boolean(selectedSlotLabel(group)) }"
            :aria-selected="!trimmedSearch && activeSlot === group.slot"
            :tabindex="activeSlot === group.slot ? 0 : -1"
            @click="selectSlotTab(group.slot)"
            @keydown="onSlotTabKeydown($event, index)"
          >
            <span class="workbench-slot-tab-head">
              <span class="workbench-slot-tab-name">{{ group.label }}</span>
              <span v-if="trimmedSearch && searchMatchCountMap.get(group.slot)" class="workbench-slot-tab-count">
                {{ searchMatchCountMap.get(group.slot) }}
              </span>
              <span v-else-if="selectedSlotLabel(group)" class="workbench-slot-tab-dot" aria-hidden="true"></span>
            </span>
            <span class="workbench-slot-tab-value">{{ selectedSlotLabel(group) || group.emptyLabel }}</span>
          </button>
        </div>

        <div v-if="trimmedSearch" class="workbench-panel workbench-search-panel" role="region" aria-label="词条搜索结果">
          <div class="workbench-panel-head">
            <span class="workbench-panel-title">搜索「{{ trimmedSearch }}」</span>
            <small class="workbench-panel-count">{{ totalSearchMatches }} 个匹配</small>
            <button class="btn btn-quiet btn-sm workbench-panel-reset" type="button" @click="blockSearch = ''">返回槽位浏览</button>
          </div>

          <div v-if="searchMatchesBySlot.length" class="workbench-sections">
            <section v-for="entry in searchMatchesBySlot" :key="entry.group.slot" class="workbench-section">
              <header class="workbench-section-head">
                <span class="workbench-section-label">{{ entry.group.label }}</span>
                <small class="workbench-section-count">{{ entry.options.length }}</small>
                <button v-if="recipe[entry.group.slot]" class="btn btn-quiet btn-sm workbench-section-clear" type="button"
                  @click="clearSlot(entry.group)">恢复{{ entry.group.emptyLabel }}</button>
              </header>
              <div class="workbench-search-grid">
                <button
                  v-for="option in entry.options"
                  :key="option.value"
                  type="button"
                  class="workbench-search-item"
                  :aria-pressed="(recipe[entry.group.slot] ?? '') === option.value"
                  @click="toggleSlotOption(entry.group, option)"
                >
                  <span class="workbench-search-item-head">
                    <ArchiveIcon v-if="(recipe[entry.group.slot] ?? '') === option.value" class="workbench-chip-check" name="success" />
                    <span class="workbench-search-item-title">{{ option.label }}</span>
                    <span v-if="option.rating && option.rating !== 'All'" class="workbench-grade" :data-rating="option.rating">{{ option.rating }}</span>
                  </span>
                  <small v-if="option.text" class="workbench-search-item-desc">{{ option.text }}</small>
                </button>
              </div>
            </section>
          </div>

          <div v-else class="workbench-empty-search" role="status">
            <span>当前分级下没有找到与「{{ trimmedSearch }}」相关的词条。</span>
            <button class="btn btn-ghost btn-sm" type="button" @click="blockSearch = ''">清空搜索</button>
          </div>
        </div>

        <div
          v-else-if="activeGroup"
          role="tabpanel"
          :aria-labelledby="tabId(activeGroup.slot)"
          class="workbench-panel"
        >
          <div class="workbench-panel-head">
            <span class="workbench-panel-title">{{ activeGroup.label }}</span>
            <small class="workbench-panel-count">{{ activeGroup.options.length - 1 }} 项</small>
            <button
              v-if="activeSelectedOption"
              class="btn btn-quiet btn-sm workbench-panel-reset"
              type="button"
              @click="clearSlot(activeGroup)"
            >
              恢复{{ activeGroup.emptyLabel }}
            </button>
          </div>

          <div v-if="activeGroup.sections.length > 1" class="workbench-theme-pills" role="group" :aria-label="`${activeGroup.label}主题筛选`">
            <button
              type="button"
              class="workbench-theme-pill"
              :aria-pressed="activeSectionId === 'all'"
              @click="activeSectionId = 'all'"
            >
              全部
            </button>
            <button
              v-for="section in activeGroup.sections"
              :key="section.id"
              type="button"
              class="workbench-theme-pill"
              :aria-pressed="activeSectionId === section.id"
              @click="activeSectionId = section.id"
            >
              <span>{{ section.label }}</span>
              <small>{{ section.options.length }}</small>
            </button>
          </div>

          <div class="workbench-sections">
            <section v-for="section in visibleSections" :key="section.id" class="workbench-section">
              <header v-if="activeSectionId === 'all' && activeGroup.sections.length > 1" class="workbench-section-head">
                <span class="workbench-section-label">{{ section.label }}</span>
                <small class="workbench-section-count">{{ section.options.length }}</small>
              </header>
              <div class="workbench-options">
                <button
                  v-for="option in section.options"
                  :key="option.value"
                  type="button"
                  class="workbench-chip"
                  :aria-pressed="(recipe[activeGroup.slot] ?? '') === option.value"
                  :title="option.text || undefined"
                  @click="toggleSlotOption(activeGroup, option)"
                  @pointerenter="hoveredOption = option"
                  @pointerleave="hoveredOption = null"
                  @focus="hoveredOption = option"
                  @blur="hoveredOption = null"
                >
                  <ArchiveIcon v-if="(recipe[activeGroup.slot] ?? '') === option.value" class="workbench-chip-check" name="success" />
                  <span>{{ option.label }}</span>
                  <span v-if="option.rating && option.rating !== 'All'" class="workbench-grade" :data-rating="option.rating">{{ option.rating }}</span>
                </button>
              </div>
            </section>
          </div>

          <p class="workbench-effect-strip" :class="{ 'is-active': Boolean(previewOption) }">
            <template v-if="previewOption">
              <span class="workbench-effect-tag">{{ hoveredOption && hoveredOption.value !== activeSelectedOption?.value ? '预览' : '已选' }} · {{ previewOption.label }}</span>
              <span>{{ previewOption.text }}</span>
            </template>
            <span v-else>{{ activeGroup.hint }}</span>
          </p>
        </div>
      </fieldset>
    </details>

    <details v-if="supportsAudio" class="workbench-details">
      <StudioDisclosureSummary class="workbench-summary">
        <span>{{ supportsDialogueAndMusic ? '声音与配乐' : '声景' }}</span>
        <small v-if="audioSummaryText" class="workbench-disclosure-meta">{{ audioSummaryText }}</small>
      </StudioDisclosureSummary>
      <div class="workbench-audio-stack" data-disclosure-content>
        <fieldset class="workbench-group workbench-audio-panel" :disabled="disabled">
          <div class="workbench-panel-head">
            <legend class="workbench-panel-title">声景</legend>
            <small class="workbench-panel-count">{{ selectedChoiceLabel(videoSoundChoices, recipe.audio?.sound) || '随场景' }}</small>
            <button v-if="recipe.audio?.sound" class="btn btn-quiet btn-sm workbench-panel-reset" type="button"
              @click="setAudio('sound', undefined)">恢复随场景</button>
          </div>
          <div class="workbench-sections">
            <section v-for="section in videoSoundSections" :key="section.id" class="workbench-section">
              <header class="workbench-section-head">
                <span class="workbench-section-label">{{ section.label }}</span>
                <small class="workbench-section-count">{{ section.options.length }}</small>
              </header>
              <div class="workbench-options">
                <button
                  v-for="choice in section.options"
                  :key="choice.value"
                  type="button"
                  class="workbench-chip"
                  :aria-pressed="(recipe.audio?.sound ?? '') === choice.value"
                  :title="choice.text || undefined"
                  @click="toggleAudioOption('sound', choice)"
                >
                  <ArchiveIcon v-if="(recipe.audio?.sound ?? '') === choice.value" class="workbench-chip-check" name="success" />
                  <span>{{ choice.label }}</span>
                </button>
              </div>
            </section>
          </div>
          <p v-if="recipe.audio?.sound" class="workbench-effect-strip is-active">
            <span>{{ selectedChoiceText(videoSoundChoices, recipe.audio.sound) }}</span>
          </p>
        </fieldset>

        <template v-if="supportsDialogueAndMusic">
          <fieldset class="workbench-group workbench-audio-panel" :disabled="disabled">
            <div class="workbench-panel-head">
              <legend class="workbench-panel-title">配乐</legend>
              <small class="workbench-panel-count">{{ selectedChoiceLabel(videoMusicChoices, recipe.audio?.music) || '随描述' }}</small>
              <button v-if="recipe.audio?.music" class="btn btn-quiet btn-sm workbench-panel-reset" type="button"
                @click="setAudio('music', undefined)">恢复随描述</button>
            </div>
            <div class="workbench-sections">
              <section v-for="section in videoMusicSections" :key="section.id" class="workbench-section">
                <header class="workbench-section-head">
                  <span class="workbench-section-label">{{ section.label }}</span>
                  <small class="workbench-section-count">{{ section.options.length }}</small>
                </header>
                <div class="workbench-options">
                  <button
                    v-for="choice in section.options"
                    :key="choice.value"
                    type="button"
                    class="workbench-chip"
                    :aria-pressed="(recipe.audio?.music ?? '') === choice.value"
                    :title="choice.text || undefined"
                    @click="toggleAudioOption('music', choice)"
                  >
                    <ArchiveIcon v-if="(recipe.audio?.music ?? '') === choice.value" class="workbench-chip-check" name="success" />
                    <span>{{ choice.label }}</span>
                  </button>
                </div>
              </section>
            </div>
            <p v-if="recipe.audio?.music" class="workbench-effect-strip is-active">
              <span>{{ selectedChoiceText(videoMusicChoices, recipe.audio.music) }}</span>
            </p>
          </fieldset>

          <div class="workbench-dialogue-row">
            <div class="field">
              <label :for="`${id}-dialogue`" class="field-label">一句对白（可选）</label>
              <input :id="`${id}-dialogue`" :name="`${id}-dialogue`" class="input" maxlength="300" :disabled="disabled"
                placeholder="如：等雨停了再走吧。"
                :value="recipe.audio?.dialogue ?? ''" @input="setAudio('dialogue', ($event.target as HTMLInputElement).value)" />
            </div>
            <div class="field">
              <label :for="`${id}-dialogue-language`" class="field-label">对白语言</label>
              <StudioSelect :id="`${id}-dialogue-language`" label="对白语言" :options="languages" :disabled="disabled"
                :model-value="recipe.audio?.language ?? ''" @update:model-value="setLanguage" />
            </div>
          </div>
        </template>
      </div>
    </details>
  </div>
</template>

<style scoped>
.video-prompt-workbench, .workbench-builder, .workbench-audio-stack {
  display: grid;
  min-inline-size: 0;
  gap: var(--s-3);
}
.video-prompt-workbench { container: video-prompt-workbench / inline-size; }
.workbench-group {
  min-inline-size: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.workbench-preset-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  margin-block-end: var(--s-2);
}
.workbench-preset-bar legend { margin: 0; padding: 0; }
.workbench-preset-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.workbench-categories {
  flex-wrap: wrap;
  margin-block-end: var(--s-2);
}
.workbench-grade {
  display: inline-flex;
  align-items: center;
  margin-inline-start: 2px;
  padding: 1px 6px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font: 600 var(--fs-mono-xs)/1.3 var(--font-mono);
  vertical-align: middle;
}
.workbench-grade[data-rating="R15"] {
  color: var(--warning-text);
  border-color: color-mix(in srgb, var(--warning) 35%, var(--border-soft));
  background: color-mix(in srgb, var(--warning) 10%, var(--bg-elevated));
}
.workbench-grade[data-rating="R18"] {
  color: var(--danger-text);
  border-color: color-mix(in srgb, var(--danger) 35%, var(--border-soft));
  background: color-mix(in srgb, var(--danger) 10%, var(--bg-elevated));
}
.workbench-presets {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
}
@container video-prompt-workbench (min-width: 30rem) {
  .workbench-presets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.workbench-preset {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--s-2);
  min-block-size: 4rem;
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  text-align: start;
  white-space: normal;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.workbench-preset-icon {
  display: grid;
  place-items: center;
  inline-size: 2rem;
  block-size: 2rem;
  border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.workbench-preset-text { display: grid; gap: var(--s-1); min-inline-size: 0; }
.workbench-preset-text strong, .workbench-preset-text small { overflow-wrap: anywhere; }
.workbench-preset-text small, .workbench-summary { color: var(--text-secondary); }
.workbench-check { inline-size: 1rem; block-size: 1rem; visibility: hidden; flex: none; }
.workbench-preset[aria-pressed="true"] {
  color: var(--text-primary);
  background: var(--bg-elevated);
  border-color: var(--text-secondary);
}
.workbench-preset[aria-pressed="true"] .workbench-check { visibility: visible; }
.workbench-empty-hint { margin: 0; }
.workbench-preset-more { display: flex; justify-content: flex-start; margin-block-start: var(--s-2); }

.workbench-summary-card {
  display: grid;
  gap: var(--s-2);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
}
.workbench-summary-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
}
.workbench-summary-actions { display: flex; flex-wrap: wrap; gap: var(--s-1); }
.workbench-summary-tags { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.workbench-summary-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--s-1);
  min-block-size: var(--control-height-sm);
  padding: var(--s-1) var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
  cursor: pointer;
}
.workbench-tag-remove { inline-size: 0.875rem; block-size: 0.875rem; color: var(--text-secondary); }
.workbench-summary-prose {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-body-sm);
  line-height: var(--lh-body);
}

.workbench-details { border-block-start: 1px solid var(--border-soft); padding-block-start: var(--s-2); }
.workbench-summary { font-size: var(--fs-label); font-weight: 600; }
.workbench-disclosure-meta {
  margin-inline-start: auto;
  color: var(--text-muted);
  font: 500 var(--fs-label-xs) var(--font-sans);
  font-variant-numeric: tabular-nums;
}
.workbench-disclosure-meta + :deep(.studio-disclosure-chevron) { margin-inline-start: 0; }
.workbench-builder, .workbench-audio-stack { padding-block-start: var(--s-2); }
.workbench-builder-toolbar {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
.workbench-search { flex: 1 1 auto; min-inline-size: 0; }

.workbench-slot-tabs {
  display: flex;
  align-items: stretch;
  gap: var(--s-2);
  overflow-x: auto;
  padding-block: 2px var(--s-1);
  scroll-snap-type: inline proximity;
  scrollbar-width: thin;
}
.workbench-slot-tab {
  position: relative;
  flex: none;
  display: grid;
  gap: 2px;
  min-inline-size: 5.5rem;
  max-inline-size: 9.5rem;
  min-block-size: 3.1rem;
  padding: var(--s-1) var(--s-3) calc(var(--s-1) + 2px);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
  color: var(--text-secondary);
  text-align: start;
  cursor: pointer;
  scroll-snap-align: start;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.workbench-slot-tab::after {
  content: '';
  position: absolute;
  inset: auto var(--s-2) 0;
  border-block-end: 2px solid transparent;
  border-radius: var(--r-pill);
  transition: border-color var(--motion-hover) var(--ease-out);
}
.workbench-slot-tab[aria-selected="true"] {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-primary);
}
.workbench-slot-tab[aria-selected="true"]::after {
  border-block-end-color: var(--accent);
}
.workbench-slot-tab-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-1);
}
.workbench-slot-tab-name {
  font-size: var(--fs-label-xs);
  font-weight: 600;
  line-height: var(--lh-label);
  white-space: nowrap;
}
.workbench-slot-tab-dot {
  inline-size: 6px;
  block-size: 6px;
  border-radius: var(--r-pill);
  background: var(--accent);
  flex: none;
}
.workbench-slot-tab-count {
  padding: 0 5px;
  border-radius: var(--r-pill);
  background: var(--accent-soft);
  color: var(--accent);
  font: 600 var(--fs-mono-xs)/1.4 var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.workbench-slot-tab-value {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-label-sm);
  line-height: var(--lh-label);
  color: var(--text-muted);
}
.workbench-slot-tab.has-value .workbench-slot-tab-value {
  color: var(--accent);
}

.workbench-panel, .workbench-audio-panel {
  display: grid;
  gap: var(--s-3);
  padding: var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-base);
  min-inline-size: 0;
}
.workbench-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
}
.workbench-panel-title {
  margin: 0;
  padding: 0;
  color: var(--text-primary);
  font-size: var(--fs-label);
  font-weight: 600;
}
.workbench-panel-count {
  color: var(--text-muted);
  font: 500 var(--fs-label-xs) var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.workbench-panel-reset { margin-inline-start: auto; }

.workbench-theme-pills {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-1);
}
.workbench-theme-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-block-size: 1.85rem;
  padding: 2px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-label);
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.workbench-theme-pill small {
  color: var(--text-muted);
  font: 500 var(--fs-mono-xs) var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.workbench-theme-pill[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border-strong));
  background: var(--accent-soft);
  color: var(--text-primary);
}
.workbench-theme-pill[aria-pressed="true"] small { color: var(--accent); }

.workbench-sections {
  display: grid;
  gap: var(--s-3);
}
.workbench-section {
  display: grid;
  gap: var(--s-2);
}
.workbench-section-head {
  display: flex;
  align-items: center;
  gap: var(--s-2);
}
.workbench-section-label {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 600;
  letter-spacing: 0.02em;
}
.workbench-section-count {
  color: var(--text-muted);
  font: 500 var(--fs-mono-xs) var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.workbench-section-clear { margin-inline-start: auto; }

.workbench-options {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.workbench-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-block-size: var(--control-height-sm);
  padding: 4px var(--s-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-sm);
  line-height: var(--lh-label);
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), color var(--motion-hover) var(--ease-out);
}
.workbench-chip[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--accent) 60%, var(--border-strong));
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated));
  color: var(--text-primary);
}
.workbench-chip-check {
  inline-size: 0.875rem;
  block-size: 0.875rem;
  color: var(--accent);
  flex: none;
}

.workbench-search-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-2);
}
@container video-prompt-workbench (min-width: 30rem) {
  .workbench-search-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.workbench-search-item {
  display: grid;
  gap: 4px;
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-surface);
  color: var(--text-primary);
  text-align: start;
  cursor: pointer;
  transition: border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.workbench-search-item[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--accent) 60%, var(--border-strong));
  background: color-mix(in srgb, var(--accent) 12%, var(--bg-elevated));
}
.workbench-search-item-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
}
.workbench-search-item-title {
  font-size: var(--fs-label-sm);
  font-weight: 600;
}
.workbench-search-item-desc {
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-body);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.workbench-empty-search {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: var(--s-2) 0;
  color: var(--text-secondary);
  font-size: var(--fs-body-sm);
}

.workbench-effect-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-2);
  margin: 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-sm);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: var(--fs-label-xs);
  line-height: var(--lh-body);
}
.workbench-effect-strip.is-active {
  color: var(--text-secondary);
}
.workbench-effect-tag {
  color: var(--accent);
  font-weight: 600;
  flex: none;
}

.workbench-group:disabled .workbench-preset,
.workbench-group:disabled small,
.workbench-group:disabled .workbench-grade,
.workbench-group:disabled .workbench-slot-tab,
.workbench-group:disabled .workbench-theme-pill,
.workbench-group:disabled .workbench-chip,
.workbench-group:disabled .workbench-search-item,
.workbench-summary-tag:disabled {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.workbench-preset:focus-visible,
.workbench-slot-tab:focus-visible,
.workbench-theme-pill:focus-visible,
.workbench-chip:focus-visible,
.workbench-search-item:focus-visible,
.workbench-summary:focus-visible,
.workbench-summary-tag:focus-visible {
  outline: 2px solid var(--text-primary);
  outline-offset: 2px;
}

.workbench-dialogue-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-3);
}
@container video-prompt-workbench (min-width: 28rem) {
  .workbench-dialogue-row { grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); }
}

@media (hover: hover) and (pointer: fine) {
  .workbench-slot-tab:not(:disabled):hover {
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
  .workbench-theme-pill:not(:disabled):hover,
  .workbench-chip:not(:disabled):hover,
  .workbench-search-item:not(:disabled):hover {
    color: var(--text-primary);
    border-color: var(--text-secondary);
  }
  .workbench-summary-tag:not(:disabled):hover { border-color: var(--text-secondary); }
  .workbench-summary-tag:not(:disabled):hover .workbench-tag-remove { color: var(--text-primary); }
}

@media (pointer: coarse) {
  .workbench-slot-tab,
  .workbench-theme-pill,
  .workbench-chip,
  .workbench-summary,
  .workbench-summary-tag { min-block-size: 44px; }
}

@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) .workbench-preset,
  :root:not([data-motion='full']) .workbench-slot-tab,
  :root:not([data-motion='full']) .workbench-slot-tab::after,
  :root:not([data-motion='full']) .workbench-theme-pill,
  :root:not([data-motion='full']) .workbench-chip,
  :root:not([data-motion='full']) .workbench-search-item { transition: none; }
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-preset,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-slot-tab,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-slot-tab::after,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-theme-pill,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-chip,
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .workbench-search-item { transition: none; }

@media (forced-colors: active) {
  .workbench-preset[aria-pressed="true"],
  .workbench-slot-tab[aria-selected="true"],
  .workbench-theme-pill[aria-pressed="true"],
  .workbench-chip[aria-pressed="true"],
  .workbench-search-item[aria-pressed="true"] { border-color: Highlight; }
  .workbench-slot-tab[aria-selected="true"]::after { border-block-end-color: Highlight; }
  .workbench-preset:focus-visible,
  .workbench-slot-tab:focus-visible,
  .workbench-theme-pill:focus-visible,
  .workbench-chip:focus-visible,
  .workbench-search-item:focus-visible,
  .workbench-summary:focus-visible,
  .workbench-summary-tag:focus-visible { outline-color: Highlight; }
}
</style>
