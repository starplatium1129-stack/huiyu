<script setup lang="ts">
import { browseControlsText as t } from '@/i18n/browseControls'
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, useAttrs, useId, watch, type CSSProperties } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { handleDismissEscape, useModalPortalHost } from '@/composables/useModalPortalHost'
import { usePageScrollLock } from '@/composables/useFocusTrap'
import StudioToggleIcon from '@/components/ui/StudioToggleIcon.vue'
import SelectOptionRows from './SelectOptionRows.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import FluidTransition from '@/components/visual/FluidTransition.vue'

/**
 * 选项值允许字符串或数字：调用方既有角色/场景 id，也有 1.5× 这类倍率与页码。
 * 组件按选项原始类型回写，数字不会被转成字符串。
 * value 为空串表示「全部 / 自动 / 无」这类真实可选项，不是「未选择」。
 */
export interface StudioSelectOption {
  value: string | number
  label: string
  disabled?: boolean
}

/** 对应原生 optgroup：画幅比例按竖/方/横/官方 CG 分组。 */
export interface StudioSelectGroup {
  label: string
  options: readonly StudioSelectOption[]
}

// 可见 trigger 承载 id 与可访问名称；外观及键鼠语义由本组件和共享样式接管。
defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  /** 平铺选项，与 groups 二选一 */
  options?: readonly StudioSelectOption[]
  /** 分组选项，对应原生 optgroup */
  groups?: readonly StudioSelectGroup[]
  /** 下拉的可访问名称；外层若已有 <label> 包裹可省，但仍建议传入以便读屏直接报出用途 */
  label?: string
  placeholder?: string
  disabled?: boolean
  id?: string
  /** sm 用于绘制区、分镜卡等紧凑行；md 为表单默认尺寸 */
  size?: 'sm' | 'md'
  /** 行内场景（如「第 N / M 页」）不撑满父级宽度 */
  inline?: boolean
  /** 提示文案，使用 StudioTooltip 接管；悬停与键盘聚焦均触发，不再渲染原生 title */
  hint?: string | null
  /** Render large flat option lists by viewport; opt in where the full catalog can grow. */
  virtualize?: boolean
  /** 长列表内联筛选 */
  searchable?: boolean
  searchPlaceholder?: string
  emptyText?: string
}>(), {
  label: '',
  disabled: false,
  size: 'md',
  inline: false,
  hint: null,
  searchable: false,
})

const modelValue = defineModel<string | number>({ default: '' })
const emit = defineEmits<{ 'trigger-hidden': [] }>()

const SIDE_OFFSET = 6
const COLLISION_PADDING = 12
const listboxId = `studio-select-list-${useId()}`

const EMPTY_KEY = '__studio-select-empty__'
const keyOf = (value: string | number | null | undefined): string =>
  value === '' || value === null || value === undefined ? EMPTY_KEY : String(value)

const flatOptions = computed<readonly StudioSelectOption[]>(() =>
  props.groups ? props.groups.flatMap(group => group.options) : (props.options ?? []))
const optionByKey = computed(() => new Map(flatOptions.value.map(option => [keyOf(option.value), option])))
const currentKey = computed(() => keyOf(modelValue.value))
const selectedLabel = computed(() => optionByKey.value.get(currentKey.value)?.label ?? '')

const searchQuery = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
const flatRows = ref<InstanceType<typeof SelectOptionRows> | null>(null)
const viewportHost = ref<HTMLElement | null>(null)
const contentEl = ref<HTMLElement | null>(null)
const selectTrigger = ref<HTMLButtonElement | null>(null)
const wrapperEl = ref<HTMLElement | null>(null)

const normalizedQuery = computed(() => props.searchable ? searchQuery.value.trim().toLowerCase() : '')

function matchesQuery(option: StudioSelectOption, query: string): boolean {
  if (!query) return true
  return option.label.toLowerCase().includes(query) || String(option.value).toLowerCase().includes(query)
}

const filteredGroups = computed<readonly StudioSelectGroup[]>(() => {
  if (!props.groups) return []
  const query = normalizedQuery.value
  if (!query) return props.groups
  return props.groups
    .map(group => ({ label: group.label, options: group.options.filter(option => matchesQuery(option, query)) }))
    .filter(group => group.options.length > 0)
})

const filteredOptions = computed<readonly StudioSelectOption[]>(() => {
  const source = props.options ?? []
  const query = normalizedQuery.value
  return query ? source.filter(option => matchesQuery(option, query)) : source
})

const hasVisibleOptions = computed(() =>
  props.groups
    ? filteredGroups.value.some(group => group.options.length > 0)
    : filteredOptions.value.length > 0)

function isSelected(option: StudioSelectOption): boolean {
  return keyOf(option.value) === currentKey.value
}

function applyKey(key: string) {
  if (props.disabled) return
  const option = optionByKey.value.get(key)
  if (option?.disabled) return
  if (option) modelValue.value = option.value
  else modelValue.value = key === EMPTY_KEY ? '' : key
}

const attrs = useAttrs()
const open = ref(false)
usePageScrollLock(() => open.value)
const pointerOpened = ref(false)
const highlightedKey = ref('')
const side = ref<'bottom' | 'top'>('bottom')
const contentStyle = ref<CSSProperties>({})

const { portalTarget, collisionBoundary, syncPortalHost } = useModalPortalHost(() => wrapperEl.value, open)

let restoreFocusOnClose = false
let optionBeforeSearch: HTMLElement | null = null
let typeaheadText = ''
let typeaheadAt = 0
let positionRaf = 0
let suppressTriggerKey = ''
let suppressTriggerTimer = 0

function suppressKeyboardReopen(key: string) {
  suppressTriggerKey = key
  clearTimeout(suppressTriggerTimer)
  suppressTriggerTimer = window.setTimeout(() => {
    suppressTriggerKey = ''
    suppressTriggerTimer = 0
  }, 250)
}

function clearKeyboardReopen() {
  suppressTriggerKey = ''
  if (suppressTriggerTimer) {
    clearTimeout(suppressTriggerTimer)
    suppressTriggerTimer = 0
  }
}

function isVisibleElement(el: HTMLElement | null): boolean {
  return Boolean(el?.isConnected && el.getClientRects().length)
}

function updatePosition() {
  const trigger = selectTrigger.value
  if (!trigger || !open.value) return
  const triggerRect = trigger.getBoundingClientRect()
  if (!triggerRect.width || !triggerRect.height) {
    closeMenu(false)
    return
  }

  const vw = window.innerWidth
  const vh = window.innerHeight
  const boundaryEl = collisionBoundary.value
  const boundaryRect = boundaryEl?.getBoundingClientRect()
  const minLeft = Math.max(COLLISION_PADDING, (boundaryRect?.left ?? 0) + COLLISION_PADDING)
  const maxRight = Math.min(vw - COLLISION_PADDING, (boundaryRect?.right ?? vw) - COLLISION_PADDING)
  const minTop = Math.max(COLLISION_PADDING, (boundaryRect?.top ?? 0) + COLLISION_PADDING)
  const maxBottom = Math.min(vh - COLLISION_PADDING, (boundaryRect?.bottom ?? vh) - COLLISION_PADDING)

  const spaceBelow = Math.max(0, maxBottom - triggerRect.bottom - SIDE_OFFSET)
  const spaceAbove = Math.max(0, triggerRect.top - minTop - SIDE_OFFSET)
  const measuredHeight = contentEl.value?.offsetHeight || 240
  const preferredBottom = spaceBelow >= Math.min(measuredHeight, 240) || spaceBelow >= spaceAbove
  const nextSide: 'bottom' | 'top' = preferredBottom ? 'bottom' : 'top'
  side.value = nextSide

  const availableHeight = Math.max(96, Math.floor(nextSide === 'bottom' ? spaceBelow : spaceAbove))
  const availableWidth = Math.max(140, Math.floor(maxRight - minLeft))
  const panelWidth = Math.min(availableWidth, Math.max(Math.ceil(triggerRect.width), contentEl.value?.offsetWidth || 0))
  const maxLeft = Math.max(minLeft, maxRight - panelWidth)
  const left = Math.min(Math.max(triggerRect.left, minLeft), maxLeft)

  const style: CSSProperties & Record<string, string> = {
    position: 'fixed',
    left: `${Math.round(left)}px`,
    '--reka-select-trigger-width': `${Math.round(triggerRect.width)}px`,
    '--reka-select-content-available-height': `${availableHeight}px`,
    '--reka-select-content-available-width': `${availableWidth}px`,
    '--reka-select-content-transform-origin': nextSide === 'top' ? 'bottom center' : 'top center',
  }
  if (nextSide === 'bottom') {
    style.top = `${Math.round(triggerRect.bottom + SIDE_OFFSET)}px`
  } else {
    style.bottom = `${Math.round(vh - (triggerRect.top - SIDE_OFFSET))}px`
  }
  contentStyle.value = style
}

function schedulePositionUpdate() {
  if (positionRaf) cancelAnimationFrame(positionRaf)
  positionRaf = requestAnimationFrame(() => {
    positionRaf = 0
    updatePosition()
  })
}

function closeMenu(restoreFocus: boolean) {
  if (!open.value) return
  restoreFocusOnClose = restoreFocus
  open.value = false
}

function openMenu(byPointer: boolean) {
  if (props.disabled || open.value) return
  pointerOpened.value = byPointer
  syncPortalHost()
  open.value = true
}

function onTriggerPointerDown(event: PointerEvent) {
  if (props.disabled || event.button !== 0) return
  pointerOpened.value = true
}

function onTriggerClick(event: MouseEvent) {
  if (event.defaultPrevented || props.disabled) return
  if (event.detail === 0 && suppressTriggerKey) {
    event.preventDefault()
    clearKeyboardReopen()
    return
  }
  const byPointer = event.detail !== 0
  if (open.value) {
    closeMenu(!byPointer)
  } else {
    openMenu(byPointer)
  }
}

function onTriggerKeypress(event: KeyboardEvent) {
  if (suppressTriggerKey && event.key === suppressTriggerKey) {
    event.preventDefault()
  }
}

function onTriggerKeyup(event: KeyboardEvent) {
  if (suppressTriggerKey && event.key === suppressTriggerKey) {
    event.preventDefault()
    clearKeyboardReopen()
  }
}

function onTriggerKeydown(event: KeyboardEvent) {
  if (props.disabled || event.defaultPrevented) return
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    if (open.value) onEscape(event)
    return
  }
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    openMenu(false)
  }
}

function enabledOptionElements(): HTMLElement[] {
  const host = viewportHost.value
  if (!host) return []
  return Array.from(host.querySelectorAll<HTMLElement>('[role="option"]:not([data-disabled])'))
}

function scrollOptionIntoViewport(item: HTMLElement) {
  const viewport = viewportHost.value
  if (!viewport) return
  const a = item.getBoundingClientRect()
  const b = viewport.getBoundingClientRect()
  if (a.top < b.top) viewport.scrollTop += a.top - b.top
  else if (a.bottom > b.bottom) viewport.scrollTop += a.bottom - b.bottom
}

function focusOptionElement(item: HTMLElement | null | undefined) {
  if (!item) return
  const key = item.dataset.optionKey
  if (key !== undefined) highlightedKey.value = key
  scrollOptionIntoViewport(item)
  item.focus({ preventScroll: true })
}

function focusInitialOption() {
  const items = enabledOptionElements()
  if (!items.length) return
  const selected = items.find(el => el.dataset.optionKey === currentKey.value) ?? items[0]
  focusOptionElement(selected)
}

function selectOption(option: StudioSelectOption) {
  if (props.disabled || option.disabled) return
  applyKey(keyOf(option.value))
  closeMenu(true)
}

function onOptionPointerMove(option: StudioSelectOption) {
  if (option.disabled) return
  const key = keyOf(option.value)
  if (highlightedKey.value !== key) highlightedKey.value = key
}

function onOptionFocus(option: StudioSelectOption) {
  if (option.disabled) return
  highlightedKey.value = keyOf(option.value)
}

function onOptionClick(event: MouseEvent, option: StudioSelectOption) {
  if (event.defaultPrevented || !open.value || props.disabled || option.disabled) return
  event.preventDefault()
  selectOption(option)
}

function onContentKeydown(event: KeyboardEvent) {
  if (!open.value || event.defaultPrevented) return
  if (event.isComposing || event.keyCode === 229) return

  if (event.key === 'Escape') {
    handleDismissEscape(event)
    closeMenu(true)
    return
  }

  if (event.target instanceof HTMLElement && event.target.closest('input, textarea')) return

  pointerOpened.value = false

  if (event.key === 'Tab') {
    closeMenu(false)
    return
  }

  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault()
    return
  }

  if (event.key === 'Enter' || event.key === ' ') {
    const active = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[role="option"]') : null
    const key = active?.dataset.optionKey ?? highlightedKey.value
    const option = key ? optionByKey.value.get(key) : undefined
    if (option && !option.disabled) {
      event.preventDefault()
      event.stopPropagation()
      suppressKeyboardReopen(event.key)
      selectOption(option)
    }
    return
  }

  if (props.virtualize && !props.groups) {
    flatRows.value?.navigate(event)
    if (event.defaultPrevented) return
  }

  if (event.ctrlKey || event.altKey || event.metaKey) return

  const items = enabledOptionElements()
  if (!items.length) return

  const currentEl = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[role="option"]') : null
  let currentIndex = currentEl ? items.indexOf(currentEl) : -1
  if (currentIndex < 0 && highlightedKey.value) {
    currentIndex = items.findIndex(el => el.dataset.optionKey === highlightedKey.value)
  }

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End' || event.key === 'PageDown' || event.key === 'PageUp') {
    event.preventDefault()
    let nextIndex = currentIndex
    if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = items.length - 1
    else if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : Math.min(items.length - 1, currentIndex + 1)
    else if (event.key === 'ArrowUp') nextIndex = currentIndex <= 0 ? 0 : currentIndex - 1
    else if (event.key === 'PageDown') nextIndex = currentIndex < 0 ? 0 : Math.min(items.length - 1, currentIndex + 6)
    else if (event.key === 'PageUp') nextIndex = currentIndex <= 0 ? 0 : Math.max(0, currentIndex - 6)
    typeaheadText = ''
    focusOptionElement(items[nextIndex])
    return
  }

  if (!props.searchable && event.key.length === 1 && (event.key !== ' ' || (typeaheadText && performance.now() - typeaheadAt < 1000))) {
    const now = performance.now()
    typeaheadText = (now - typeaheadAt < 1000 ? typeaheadText : '') + event.key.toLocaleLowerCase()
    typeaheadAt = now
    const repeated = [...typeaheadText].every(char => char === typeaheadText[0])
    const prefix = repeated ? typeaheadText[0]! : typeaheadText
    const start = Math.max(0, currentIndex)
    for (let step = repeated ? 1 : 0, end = step + items.length; step < end; step++) {
      const candidate = items[(start + step) % items.length]!
      const text = (candidate.dataset.optionLabel ?? candidate.textContent ?? '').trim().toLocaleLowerCase()
      if (text.startsWith(prefix)) {
        event.preventDefault()
        focusOptionElement(candidate)
        break
      }
    }
  }
}

function clearSearch() {
  searchQuery.value = ''
  searchInput.value?.focus({ preventScroll: true })
}

function onSearchInput(event: Event) {
  if ('isComposing' in event && event.isComposing) return
  viewportHost.value?.scrollTo({ top: 0, behavior: 'instant' })
  schedulePositionUpdate()
}

function focusSearchResult(restore = false) {
  const host = viewportHost.value
  const origin = restore && optionBeforeSearch && host?.contains(optionBeforeSearch) && !optionBeforeSearch.hasAttribute('data-disabled')
    ? optionBeforeSearch
    : null
  const target = origin ?? host?.querySelector<HTMLElement>('.studio-select-item:not([data-disabled])')
  if (target) focusOptionElement(target)
  else searchInput.value?.focus({ preventScroll: true })
}

function onListKeydown(event: KeyboardEvent) {
  const input = searchInput.value
  if (!input || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (event.ctrlKey || event.altKey || event.metaKey) return
  if (!(event.target instanceof HTMLElement) || !event.target.matches('[role=option]')) return
  if (event.key === 'Tab') event.preventDefault()
  else if (event.key.length !== 1 || event.key === ' ') return
  event.stopPropagation()
  optionBeforeSearch = event.target
  input.focus({ preventScroll: true })
}

function onSearchTab(event: KeyboardEvent) {
  const input = searchInput.value
  if (!input || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return
  event.stopPropagation()
  if (event.target === input && searchQuery.value && !event.shiftKey) return
  event.preventDefault()
  if (event.target !== input && event.shiftKey) input.focus({ preventScroll: true })
  else focusSearchResult(!searchQuery.value)
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    event.stopPropagation()
    return
  }
  if (event.key === 'Escape') {
    if (searchQuery.value) {
      event.preventDefault()
      event.stopPropagation()
      searchQuery.value = ''
    } else {
      onEscape(event)
    }
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    event.stopPropagation()
    pointerOpened.value = false
    focusSearchResult()
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    const firstOption = props.groups
      ? filteredGroups.value.flatMap(group => group.options).find(option => !option.disabled)
      : filteredOptions.value.find(option => !option.disabled)
    if (firstOption) {
      suppressKeyboardReopen('Enter')
      selectOption(firstOption)
    }
    return
  }
  event.stopPropagation()
}

function onEscape(event: KeyboardEvent) {
  if (!open.value || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  event.stopPropagation()
  closeMenu(true)
}

function onOutsidePointerDown(event: PointerEvent) {
  if (!open.value) return
  const target = event.target as Node | null
  if (!target) return
  if (wrapperEl.value?.contains(target) || contentEl.value?.contains(target)) return
  closeMenu(false)
}

function onDocumentScroll(event: Event) {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && contentEl.value?.contains(target)) return
  schedulePositionUpdate()
}

function onWindowResize() {
  if (open.value) schedulePositionUpdate()
}

function attachGlobalListeners() {
  document.addEventListener('pointerdown', onOutsidePointerDown, true)
  document.addEventListener('scroll', onDocumentScroll, true)
  window.addEventListener('resize', onWindowResize, { passive: true })
}

function detachGlobalListeners() {
  document.removeEventListener('pointerdown', onOutsidePointerDown, true)
  document.removeEventListener('scroll', onDocumentScroll, true)
  window.removeEventListener('resize', onWindowResize)
  if (positionRaf) {
    cancelAnimationFrame(positionRaf)
    positionRaf = 0
  }
}

let viewActive = true
onActivated(() => { viewActive = true })
onDeactivated(() => {
  viewActive = false
  closeMenu(false)
})
onBeforeUnmount(() => {
  viewActive = false
  detachGlobalListeners()
  clearKeyboardReopen()
})

watch(open, async value => {
  if (value) {
    highlightedKey.value = currentKey.value
    typeaheadText = ''
    updatePosition()
    attachGlobalListeners()
    await nextTick()
    if (!open.value) return
    updatePosition()
    if (props.searchable) {
      searchInput.value?.focus({ preventScroll: true })
    } else if (!props.virtualize || props.groups || filteredOptions.value.length <= 16) {
      focusInitialOption()
    }
  } else {
    detachGlobalListeners()
    searchQuery.value = ''
    highlightedKey.value = ''
    optionBeforeSearch = null
    typeaheadText = ''
    const shouldRestore = restoreFocusOnClose
    restoreFocusOnClose = false
    if (!viewActive) return
    if (wrapperEl.value && !wrapperEl.value.getClientRects().length) {
      emit('trigger-hidden')
      return
    }
    if (shouldRestore) {
      await nextTick()
      if (viewActive && !open.value && isVisibleElement(selectTrigger.value)) {
        selectTrigger.value?.focus({ preventScroll: true })
      }
    }
  }
})

// class 落在外层包裹上，便于页面按上下文控制宽度与布局；其余属性（data-*、
// aria-*）连同 id 一起加到可见 trigger。布局与外观由共享 class 负责，style 不透传。
// title 转为 hint 由 StudioTooltip 接管，不再透传给原生 trigger 产生原生提示。
const wrapperClass = computed(() => [attrs.class, props.inline ? 'studio-select-inline' : undefined])
const accessibleName = computed(() => props.label || (attrs['aria-label'] as string | undefined) || undefined)
const effectiveHint = computed(() => props.hint ?? (attrs.title as string | undefined) ?? null)
const triggerAttrs = computed(() => {
  const { class: _class, style: _style, id: _id, 'aria-label': _ariaLabel, title: _title, ...rest } = attrs
  return rest
})

useResizeObserver(() => open.value ? wrapperEl.value : null, entries => {
  if (entries.some(entry => !entry.contentRect.width || !entry.contentRect.height)) closeMenu(false)
  else schedulePositionUpdate()
})
useResizeObserver(() => open.value ? contentEl.value : null, () => {
  if (open.value) schedulePositionUpdate()
})
watch(() => props.disabled, value => { if (value) closeMenu(false) }, { flush: 'sync' })
</script>

<template>
  <div ref="wrapperEl" class="studio-select-wrapper" :class="wrapperClass" :data-size="size">
    <StudioTooltip :content="effectiveHint" :anchor="disabled">
      <button
        ref="selectTrigger"
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        :aria-expanded="open"
        :aria-controls="open ? listboxId : undefined"
        v-bind="triggerAttrs"
        :id="id"
        class="studio-select-trigger"
        :aria-label="accessibleName"
        :disabled="disabled"
        :data-disabled="disabled ? '' : undefined"
        :data-state="open ? 'open' : 'closed'"
        :data-empty="selectedLabel ? undefined : ''"
        :data-value="String(modelValue ?? '')"
        @pointerdown="onTriggerPointerDown"
        @click="onTriggerClick"
        @keydown="onTriggerKeydown"
        @keypress="onTriggerKeypress"
        @keyup="onTriggerKeyup"
      >
        <span class="studio-select-value"><slot name="value" :label="selectedLabel" :option="optionByKey.get(currentKey)">{{ selectedLabel || (placeholder ?? t('choose')) }}</slot></span>
        <StudioToggleIcon :active="open" class="studio-select-icon" />
      </button>
    </StudioTooltip>

    <Teleport :to="portalTarget || 'body'">
      <FluidTransition small panel=".studio-select-content">
        <div
          v-if="open"
          ref="contentEl"
          data-fluid-glass
          v-glass-optics
          class="studio-select-content"
          :data-state="open ? 'open' : 'closed'"
          :data-side="side"
          :data-pointer-open="pointerOpened"
          :style="contentStyle"
          @keydown="onContentKeydown"
          @pointerdown.stop
        >
          <div v-if="searchable" class="studio-select-search" @pointerdown.stop @pointermove.stop @keydown.tab.capture="onSearchTab">
            <ArchiveIcon name="search" class="studio-select-search-icon" />
            <input
              ref="searchInput"
              v-model="searchQuery"
              type="search"
              class="studio-select-search-input"
              :placeholder="searchPlaceholder ?? t('searchOptions')"
              :aria-label="searchPlaceholder ?? t('searchOptions')"
              autocomplete="off"
              @input="onSearchInput"
              @keydown="onSearchKeydown"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="studio-select-search-clear"
              :aria-label="t('clearSearch')"
              @click="clearSearch"
            >
              <ArchiveIcon name="close" />
            </button>
          </div>
          <slot name="header" />
          <div
            ref="viewportHost"
            :id="listboxId"
            role="listbox"
            :aria-label="accessibleName"
            :data-state="open ? 'open' : 'closed'"
            class="studio-select-viewport"
            @keydown.capture="onListKeydown"
          >
            <template v-if="groups">
              <div v-for="group in filteredGroups" :key="group.label" role="group" :aria-label="group.label" class="studio-select-group">
                <div class="studio-select-group-label" aria-hidden="true">{{ group.label }}</div>
                <div
                  v-for="option in group.options"
                  :key="keyOf(option.value)"
                  role="option"
                  :tabindex="option.disabled ? undefined : -1"
                  :aria-selected="isSelected(option) ? 'true' : 'false'"
                  :aria-disabled="option.disabled ? 'true' : undefined"
                  :data-state="isSelected(option) ? 'checked' : 'unchecked'"
                  :data-highlighted="highlightedKey === keyOf(option.value) ? '' : undefined"
                  :data-disabled="option.disabled ? '' : undefined"
                  :data-option-key="keyOf(option.value)"
                  :data-option-label="option.label"
                  class="studio-select-item"
                  @pointermove="onOptionPointerMove(option)"
                  @focus="onOptionFocus(option)"
                  @click="onOptionClick($event, option)"
                >
                  <span class="studio-select-item-text" :data-value="String(option.value)"><slot name="option" :option="option">{{ option.label }}</slot></span>
                  <span v-if="isSelected(option)" class="studio-select-check" aria-hidden="true">
                    <ArchiveIcon name="success" />
                  </span>
                </div>
              </div>
            </template>
            <SelectOptionRows v-else ref="flatRows" :options="filteredOptions" :selected="modelValue" :virtualize="Boolean(virtualize)" :searchable="searchable" v-slot="{ option, position, total }">
              <div
                role="option"
                :tabindex="option.disabled ? undefined : -1"
                :aria-selected="isSelected(option) ? 'true' : 'false'"
                :aria-disabled="option.disabled ? 'true' : undefined"
                :aria-posinset="position"
                :aria-setsize="total"
                :data-state="isSelected(option) ? 'checked' : 'unchecked'"
                :data-highlighted="highlightedKey === keyOf(option.value) ? '' : undefined"
                :data-disabled="option.disabled ? '' : undefined"
                :data-option-key="keyOf(option.value)"
                :data-option-label="option.label"
                class="studio-select-item"
                @pointermove="onOptionPointerMove(option)"
                @focus="onOptionFocus(option)"
                @click="onOptionClick($event, option)"
              >
                <span class="studio-select-item-text" :data-value="String(option.value)"><slot name="option" :option="option">{{ option.label }}</slot></span>
                <span v-if="isSelected(option)" class="studio-select-check" aria-hidden="true">
                  <ArchiveIcon name="success" />
                </span>
              </div>
            </SelectOptionRows>
            <div v-if="!hasVisibleOptions" class="studio-select-empty" role="status">
              <slot name="empty">{{ emptyText ?? t('noOptions') }}</slot>
            </div>
          </div>
        </div>
      </FluidTransition>
    </Teleport>
  </div>
</template>

<!-- Portals cross component roots; keep these uniquely prefixed rules global. -->
<style src="@/assets/css/components/ui/StudioSelect-0.css"></style>
