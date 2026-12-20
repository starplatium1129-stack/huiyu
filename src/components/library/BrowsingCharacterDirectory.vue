<template>
  <div ref="root" class="browsing-directory tw:sticky tw:min-w-0">
    <button v-if="narrow" ref="trigger" type="button" class="directory-pocket" data-fluid-glass="clear" v-glass-optics aria-haspopup="dialog"
      :aria-label="t('chooseAria', { name: selected?.name || t('none') })" @click="openDirectory">
      <CharacterPortrait :src="resolveRuntimeUrl(selected?.image)" :name="selected?.name || t('character')" />
      <span class="pocket-copy tw:grid tw:gap-s-1 tw:min-w-0"><small>{{ t('currentLead') }}</small><strong>{{ selected?.name || t('chooseCharacter') }}</strong></span>
      <span class="pocket-action tw:ml-auto tw:flex tw:gap-s-2 tw:items-center tw:shrink-0 tw:text-accent">{{ t('switchCharacter') }}<ArchiveIcon name="search" /></span>
    </button>
    <!-- One directory keeps search, franchise and selection when the window changes size. -->
    <Teleport v-if="dialogHost && directoryNeeded" :to="dialogHost" :disabled="!narrow">
      <CharacterDirectory :items="items" :selected-id="selectedId" v-model:search="search"
        :catalog="narrow" :page-size="narrow ? 18 : 24" @select="choose" @dismiss="motion.close()" />
    </Teleport>
    <Teleport to="body">
      <dialog ref="dialog" class="directory-sheet tw:m-auto tw:p-s-5 tw:rounded-xl tw:text-primary tw:overflow-hidden" :aria-labelledby="headingId" @cancel.prevent="motion.close()"
        @click="isBackdropClick($event, dialog) && motion.close()">
        <header class="directory-sheet-heading tw:flex tw:justify-between tw:gap-s-3 tw:shrink-0"><h2 :id="headingId">{{ t('artbook') }}</h2><button class="btn btn-ghost btn-icon" type="button" :aria-label="t('closeArtbook')" @click="motion.close()"><ArchiveIcon name="close" /></button></header>
        <div ref="dialogHost" class="directory-sheet-content tw:flex tw:min-h-0 tw:overflow-hidden"></div>
      </dialog>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'

import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onUnmounted, ref, useId } from 'vue'
import CharacterDirectory, { type DirectoryCharacter } from './CharacterDirectory.vue'
import CharacterPortrait from './CharacterPortrait.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'

const props = defineProps<{ items: DirectoryCharacter[]; selectedId: string }>()
const emit = defineEmits<{ select: [id: string] }>()
const media = window.matchMedia('(max-width: 900px)')
const narrow = ref(media.matches)
const directoryNeeded = ref(!media.matches)
const selected = computed(() => props.items.find(item => item.id === props.selectedId))
const search = defineModel<string>('search', { default: '' })
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const dialog = ref<HTMLDialogElement | null>(null)
const dialogHost = ref<HTMLDivElement | null>(null)
const headingId = useId()
const motion = useFluidDialog(dialog)
let active = true, focusVersion = 0
function stopFocus() { active = false; focusVersion++ }
onActivated(() => { active = true })
onDeactivated(stopFocus)
onBeforeUnmount(stopFocus)
function openDirectory() {
  if (!active || !narrow.value) return
  directoryNeeded.value = true
  const version = ++focusVersion
  motion.open(trigger.value)
  void nextTick(() => {
    if (!active || version !== focusVersion || !narrow.value || !dialog.value?.open) return
    dialog.value?.querySelector<HTMLInputElement>('.directory-search input')?.focus({ preventScroll: true })
    dialog.value?.querySelector('.directory-item[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' })
  })
}
function choose(id: string) {
  if (!active) return
  focusVersion++
  if (narrow.value) motion.close(() => emit('select', id))
  else emit('select', id)
}
function owns(element: Element | null) { return !!element && Boolean(root.value?.contains(element) || dialog.value?.contains(element)) }
function portalTrigger(element: Element | null) {
  if (!element) return
  const controls = [...(root.value?.querySelectorAll<HTMLElement>('[role="combobox"][aria-controls]') ?? []),
    ...(dialog.value?.querySelectorAll<HTMLElement>('[role="combobox"][aria-controls]') ?? [])]
  return controls.find(control => control.getAttribute('aria-controls')?.split(/\s+/).some(id => document.getElementById(id)?.contains(element)))
}
function available(element: HTMLElement | null | undefined): element is HTMLElement {
  return !!element?.isConnected && owns(element) && !!element.getClientRects().length
    && !element.matches(':disabled') && !element.closest('[inert], [hidden], dialog:not([open])')
    && getComputedStyle(element).visibility !== 'hidden'
}
async function resizeDirectory() {
  const next = media.matches
  if (next === narrow.value) return
  const version = ++focusVersion, focused = document.activeElement
  const control = portalTrigger(focused)
  const owned = active && (owns(focused) || !!control)
  const previous = control || (focused instanceof HTMLElement ? focused : null)
  // Release native modality before moving its content back into the desktop rail.
  motion.dispose()
  const closedFocus = document.activeElement
  if (!next) directoryNeeded.value = true
  narrow.value = next
  if (!owned) return
  // The child first awaits this patch, then changes page and awaits its rows.
  await nextTick()
  await nextTick()
  await nextTick()
  if (!active || version !== focusVersion || narrow.value !== next || !root.value?.isConnected) return
  const focusedNow = document.activeElement
  if (focusedNow !== focused && focusedNow !== closedFocus && focusedNow !== document.body) return
  const directory = root.value.querySelector<HTMLElement>('.character-directory')
  const target = next ? trigger.value : [previous, directory?.querySelector<HTMLElement>('.directory-search input'),
    directory?.querySelector<HTMLElement>('.directory-item[aria-pressed="true"]')].find(available)
  if (available(target)) target.focus({ preventScroll: true })
}
onMounted(() => media.addEventListener('change', resizeDirectory))
onUnmounted(() => media.removeEventListener('change', resizeDirectory))
</script>

<style scoped>
@reference "../../assets/css/tailwind.css";
.browsing-directory { top:calc(var(--desktop-chrome-height,0px) + var(--app-navigation-visible-height,80px) + var(--s-2)); }
.browsing-directory :deep(.character-directory) { @apply tw:static; }
.directory-pocket { @apply tw:flex tw:items-center tw:gap-s-3 tw:w-full tw:min-h-[80px] tw:p-s-3; border:1px solid var(--border-soft); @apply tw:rounded-lg; background:var(--bg-surface); @apply tw:text-primary tw:text-left tw:cursor-pointer; }
.directory-pocket:not(:disabled):not(:focus-visible):hover { outline:none; box-shadow:var(--focus-shadow); }
.pocket-copy small { @apply tw:text-secondary tw:text-body-sm; }
.pocket-copy strong { font:600 var(--fs-body)/var(--lh-label) var(--font-sans); overflow-wrap:anywhere; }
.pocket-action { font:500 var(--fs-body-sm) var(--font-sans); }
.directory-sheet { inset:var(--desktop-chrome-height,0px) 0 0; width:min(960px,calc(100vw - 32px)); height:min(780px,calc(100dvh - var(--desktop-chrome-height,0px) - 32px)); max-width:none; max-height:none; border:1px solid var(--border-strong); background:var(--bg-surface); box-shadow:var(--shadow-lg); }
.directory-sheet[open] { @apply tw:flex tw:flex-col tw:gap-s-3; }
.directory-sheet::backdrop { background:var(--art-backdrop); }
.directory-sheet-heading { align-items:start; }
.directory-sheet-heading h2 { margin:0 0 var(--s-1); font:500 var(--fs-title-sm)/var(--lh-label) var(--font-serif); }
.directory-sheet-heading button { @apply tw:w-[44px] tw:h-[44px] tw:shrink-0; }
.directory-sheet-content { flex:1; }
.directory-sheet-content :deep(.character-directory) { @apply tw:w-full; }
.directory-pocket:focus-visible, .directory-sheet-heading button:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
@media (max-width:900px) { .browsing-directory { @apply tw:static; } }
@media (max-width:540px) { .directory-sheet { @apply tw:p-s-3; } }
</style>
