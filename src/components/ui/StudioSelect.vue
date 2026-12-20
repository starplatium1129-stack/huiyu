<script setup lang="ts">
import { browseControlsText as t } from '@/i18n/browseControls'
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, useAttrs, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { handleDismissEscape, useModalPortalHost } from '@/composables/useModalPortalHost'
import { usePageScrollLock } from '@/composables/useFocusTrap'
import StudioToggleIcon from '@/components/ui/StudioToggleIcon.vue'
import SelectOptionRows from './SelectOptionRows.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import {
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectPortal,
  SelectContent,
  SelectViewport,
  SelectGroup,
  SelectLabel,
  SelectItem,
  type SelectItemSelectEvent,
  SelectItemText,
  SelectItemIndicator,
} from 'reka-ui'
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

// 可见 trigger 承载 id 与可访问名称；外观及键鼠语义由 Reka 和共享样式接管。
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

// Reka 的条目值必须是非空字符串，而空串在原生 select 里是「全部分类」这类真实选项，
// 因此统一映射成一个内部哨兵键，回写时再还原成调用方原本的空串或数字类型。
const EMPTY_KEY = '__studio-select-empty__'
const keyOf = (value: string | number | null | undefined): string =>
  value === '' || value === null || value === undefined ? EMPTY_KEY : String(value)

const flatOptions = computed<readonly StudioSelectOption[]>(() =>
  props.groups ? props.groups.flatMap(group => group.options) : (props.options ?? []))
const optionByKey = computed(() => new Map(flatOptions.value.map(option => [keyOf(option.value), option])))
const currentKey = computed(() => keyOf(modelValue.value))

// 由组件自己算显示文案，不依赖 Reka 从已挂载条目里取 textContent：
// 弹层按需挂载，首次展开前它的条目集合是空的。
const selectedLabel = computed(() => optionByKey.value.get(currentKey.value)?.label ?? '')

const searchQuery = ref('')
const searchInput = ref<HTMLInputElement | null>(null)
const flatRows = ref<InstanceType<typeof SelectOptionRows> | null>(null)
const viewportHost = ref<{ $el?: HTMLElement } | HTMLElement | null>(null)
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

let optionBeforeSearch: HTMLElement | null = null
watch(open, value => {
  if (!value) {
    searchQuery.value = ''
    optionBeforeSearch = null
  }
})

// Reka handles pointer and key events. Assistive activation can deliver only a click.
function onTriggerClick(event: MouseEvent) {
  if (event.detail !== 0 || event.defaultPrevented || props.disabled) return
  event.preventDefault()
  pointerOpened.value = false
  open.value = !open.value
}
function onSelectKeydown(event: KeyboardEvent) {
  pointerOpened.value = false
  if (props.virtualize) flatRows.value?.navigate(event)
  // 激活后焦点会在按钮与选项间切换，长按不能把同一次操作反复执行。
  if (!event.repeat || (event.key !== 'Enter' && event.key !== ' ')) return
  if (event.target instanceof Element && event.target.matches('[role=combobox], [role=option]')) {
    event.preventDefault()
  }
}
function onOptionSelect(event: SelectItemSelectEvent<unknown>) {
  // Reka 会完成选中并把焦点还给按钮。只取消原按键的默认点击，避免 Enter 又打开菜单。
  const original = event.detail.originalEvent
  if ('key' in original && original.key === 'Enter') original.preventDefault()
}
function onOptionClick(event: MouseEvent, option: StudioSelectOption) {
  if (event.detail !== 0 || event.defaultPrevented || !open.value || props.disabled || option.disabled) return
  applyKey(keyOf(option.value))
  open.value = false
}
function onOpenAutoFocus(event: Event) {
  if (!props.searchable) return
  event.preventDefault()
  void nextTick(() => searchInput.value?.focus({ preventScroll: true }))
}
function clearSearch() {
  searchQuery.value = ''
  searchInput.value?.focus({ preventScroll: true })
}
function optionViewport() {
  const host = viewportHost.value && '$el' in viewportHost.value ? viewportHost.value.$el : viewportHost.value
  return host instanceof HTMLElement ? host : null
}
function onSearchInput(event: Event) {
  if ('isComposing' in event && event.isComposing) return
  // Enter 采用第一条匹配项，不能让视口还停在筛选前的列表末尾。
  optionViewport()?.scrollTo({ top: 0, behavior: 'instant' })
}
function focusSearchResult(restore = false) {
  const host = optionViewport()
  const origin = restore && optionBeforeSearch && host?.contains(optionBeforeSearch) && !optionBeforeSearch.hasAttribute('data-disabled')
    ? optionBeforeSearch
    : null
  const target = origin ?? host?.querySelector<HTMLElement>('.studio-select-item:not([data-disabled])')
  if (target) target.focus()
  else searchInput.value?.focus({ preventScroll: true })
}
// 保留 Reka 打开时的当前选项；只有主动输入或按 Tab 才转到筛选框。
function onListKeydown(event: KeyboardEvent) {
  const input = searchInput.value
  if (!input || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  if (event.ctrlKey || event.altKey || event.metaKey) return
  if (!(event.target instanceof HTMLElement) || !event.target.matches('[role=option]')) return
  if (event.key === 'Tab') event.preventDefault()
  else if (event.key.length !== 1 || event.key === ' ') return
  // 不取消可打印字符的默认输入，让浏览器把首字写入新焦点。
  event.stopPropagation()
  optionBeforeSearch = event.target
  input.focus({ preventScroll: true })
}
function onSearchTab(event: KeyboardEvent) {
  const input = searchInput.value
  if (!input || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey) return
  event.stopPropagation()
  // 有查询时正向 Tab 按文档顺序到「清除搜索」。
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
      applyKey(keyOf(firstOption.value))
      open.value = false
    }
    return
  }
  // Keep typing keys inside the inline search input instead of Reka's list typeahead.
  event.stopPropagation()
}

let viewActive = true
onActivated(() => { viewActive = true })
onDeactivated(() => {
  viewActive = false
  open.value = false
})
onBeforeUnmount(() => { viewActive = false })
// Cached and unmounted owners must not restore focus from an exiting portal.
function onCloseAutoFocus(event: Event) {
  if (!viewActive || open.value || !wrapperEl.value?.getClientRects().length) {
    event.preventDefault()
    if (viewActive && !open.value && wrapperEl.value && !wrapperEl.value.getClientRects().length) emit('trigger-hidden')
  } else {
    void nextTick(() => {
      if (document.activeElement === document.body) {
        selectTrigger.value?.$el?.focus?.({ preventScroll: true })
      }
    })
  }
}
function onEscape(event: KeyboardEvent) {
  if (!open.value || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  event.stopPropagation()
  open.value = false
}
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

const wrapperEl = ref<HTMLElement | null>(null)
// Retained settings panels and responsive navigation can hide without deactivation.
useResizeObserver(() => open.value ? wrapperEl.value : null, entries => {
  if (entries.some(entry => !entry.contentRect.width || !entry.contentRect.height)) open.value = false
})
// Tooltip provides a separate Popper context; select positioning uses its own trigger.
const selectTrigger = ref<{ $el: HTMLElement } | null>(null)
const { portalTarget, collisionBoundary } = useModalPortalHost(() => wrapperEl.value, open)
watch(() => props.disabled, value => { if (value) open.value = false }, { flush: 'sync' })
</script>

<template>
  <div ref="wrapperEl" class="studio-select-wrapper" :class="wrapperClass" :data-size="size">
    <SelectRoot v-model:open="open" :model-value="currentKey" :disabled="disabled" @update:model-value="applyKey">
      <StudioTooltip :content="effectiveHint" :anchor="disabled">
        <SelectTrigger
          ref="selectTrigger"
          v-bind="triggerAttrs"
          :id="id"
          class="studio-select-trigger"
          :aria-label="accessibleName"
          :data-empty="selectedLabel ? undefined : ''"
          :data-value="String(modelValue ?? '')"
          @click="onTriggerClick"
          @pointerdown="pointerOpened = true"
          @keydown="onSelectKeydown"
          @keydown.esc="onEscape"
        >
          <SelectValue class="studio-select-value" :placeholder="placeholder ?? t('choose')"><slot name="value" :label="selectedLabel" :option="optionByKey.get(currentKey)">{{ selectedLabel || (placeholder ?? t('choose')) }}</slot></SelectValue>
          <StudioToggleIcon :active="open" class="studio-select-icon" />
        </SelectTrigger>
      </StudioTooltip>

      <SelectPortal :to="portalTarget">
        <FluidTransition small panel=".studio-select-content">
        <SelectContent
          v-if="open"
          force-mount
          :body-lock="false"
          data-fluid-glass
          v-glass-optics
          position="popper"
          :reference="selectTrigger?.$el"
          align="start"
          :side-offset="6"
          :collision-padding="12"
          :collision-boundary="collisionBoundary"
          class="studio-select-content"
          :aria-label="accessibleName"
          :data-pointer-open="pointerOpened"
          @open-auto-focus="onOpenAutoFocus"
          @keydown.capture="onSelectKeydown"
          @keydown.esc="onEscape"
          @escape-key-down="handleDismissEscape"
          @close-auto-focus="onCloseAutoFocus"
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
          <SelectViewport ref="viewportHost" class="studio-select-viewport" @keydown.capture="onListKeydown">
            <template v-if="groups">
              <SelectGroup v-for="group in filteredGroups" :key="group.label" class="studio-select-group">
                <SelectLabel class="studio-select-group-label">{{ group.label }}</SelectLabel>
                <SelectItem
                  v-for="option in group.options"
                  :key="keyOf(option.value)"
                  :value="keyOf(option.value)"
                  :disabled="option.disabled"
                  :text-value="option.label"
                  class="studio-select-item"
                  @select="onOptionSelect"
                  @click="onOptionClick($event, option)"
                >
                  <!-- data-value 与原生 option 的 value 语义一致，e2e 按值选择靠它定位。
                       SelectItem 外面还包着 CollectionItem，属性透传不保证，所以挂在
                       SelectItemText 上（该组件显式透传 $attrs）。 -->
                  <SelectItemText class="studio-select-item-text" :data-value="String(option.value)"><slot name="option" :option="option">{{ option.label }}</slot></SelectItemText>
                  <SelectItemIndicator class="studio-select-check">
                    <ArchiveIcon name="success" />
                  </SelectItemIndicator>
                </SelectItem>
              </SelectGroup>
            </template>
            <SelectOptionRows v-else ref="flatRows" :options="filteredOptions" :selected="modelValue" :virtualize="Boolean(virtualize)" :searchable="searchable" v-slot="{ option, position, total }">
              <SelectItem
                :aria-posinset="position" :aria-setsize="total"
                :value="keyOf(option.value)"
                :disabled="option.disabled"
                :text-value="option.label"
                class="studio-select-item"
                @select="onOptionSelect"
                @click="onOptionClick($event, option)"
              >
                <SelectItemText class="studio-select-item-text" :data-value="String(option.value)"><slot name="option" :option="option">{{ option.label }}</slot></SelectItemText>
                <SelectItemIndicator class="studio-select-check">
                  <ArchiveIcon name="success" />
                </SelectItemIndicator>
              </SelectItem>
            </SelectOptionRows>
            <div v-if="!hasVisibleOptions" class="studio-select-empty" role="status">
              <slot name="empty">{{ emptyText ?? t('noOptions') }}</slot>
            </div>
          </SelectViewport>
        </SelectContent>
        </FluidTransition>
      </SelectPortal>
    </SelectRoot>
  </div>
</template>

<!-- Reka portals cross component roots; keep these uniquely prefixed rules global. -->
<style src="@/assets/css/components/ui/StudioSelect-0.css"></style>
