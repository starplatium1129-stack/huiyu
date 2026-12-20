<template>
  <Teleport to="body">
    <dialog
      id="companion-workspace-settings"
      ref="dialogEl"
      class="companion-workspace-settings"
      aria-labelledby="companion-workspace-title"
      aria-describedby="companion-workspace-description"
      @keydown.esc.stop
      @cancel.prevent.stop="close"
    >
      <div>
        <h2 id="companion-workspace-title">{{ companionPreferencesText('aiWorkspace') }}</h2>
        <span id="companion-workspace-description">{{ companionPreferencesText('workspaceHint') }}</span>
      </div>
      <div class="workspace-path">
        <label for="companion-workspace-path">{{ companionPreferencesText('directoryPath') }}</label>
        <input
          id="companion-workspace-path"
          ref="inputEl"
          autofocus
          :value="modelValue"
          :disabled="saving || picking"
          type="text"
          autocomplete="off"
          spellcheck="false"
          :aria-describedby="error || pickerError ? 'companion-workspace-error' : undefined"
          @input="emit('update:modelValue', inputValue($event))"
          @keydown.enter="onEnter"
        />
      </div>
      <span v-if="error || pickerError" id="companion-workspace-error" role="alert">{{ error || pickerError }}</span>
      <div class="companion-workspace-actions">
        <button v-if="desktopBridge" type="button" class="btn btn-ghost" :disabled="saving || picking" @click="pickDirectory">
          {{ picking ? companionPreferencesText('choosingFolder') : companionPreferencesText('chooseFolder') }}
        </button>
        <button type="button" class="btn btn-primary" :disabled="saving || picking || !modelValue.trim()" @click="save">
          {{ saving ? companionPreferencesText('saving') : companionPreferencesText('saveDirectory') }}
        </button>
        <button type="button" class="btn btn-ghost" :disabled="saving" @click="close">{{ companionPreferencesText('close') }}</button>
      </div>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { companionPreferencesText } from '@/i18n/companionPreferences'
import { computed, ref, shallowRef, watch, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { useFluidDialog } from '@/composables/useFluidDialog'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'

const props = defineProps<{
  open: boolean
  modelValue: string
  saving: boolean
  error?: string
  returnFocusEl?: HTMLElement | null
}>()

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'save'): void
  (event: 'update:modelValue', value: string): void
}>()

const desktopBridge = getDesktopCapabilities()
const picking = ref(false)
const pickerIssue = shallowRef<string | (() => string)>('')
const pickerError = computed(() => typeof pickerIssue.value === 'string' ? pickerIssue.value : pickerIssue.value())
let pickerRevision = 0
const dialogEl = ref<HTMLDialogElement | null>(null)
onUnmounted(registerMaintenanceParticipant(() => { if (props.open || props.saving || picking.value) throw new Error('OPEN_WORKSPACE_SETTINGS') }))
const inputEl = ref<HTMLInputElement | null>(null)
const fluid = useFluidDialog(dialogEl)
const route = useRoute()
let dismissedByNavigation = false
watch(() => route.fullPath, () => {
  if (!props.open) return
  dismissedByNavigation = true
  pickerRevision++
  fluid.close()
  if (!props.saving) emit('close')
})
watch(() => props.saving, saving => { if (!saving && dismissedByNavigation && props.open) emit('close') })
watch(() => props.open, (open) => {
  pickerRevision++
  pickerIssue.value = ''
  if (open && !dismissedByNavigation) { fluid.open(props.returnFocusEl); inputEl.value?.focus() }
  else { fluid.close(); if (!open) dismissedByNavigation = false }
}, { flush: 'post' })

onUnmounted(() => { pickerRevision++ })
function close() {
  if (props.saving) return
  pickerRevision++
  emit('close')
}
function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  save()
}
function save() {
  if (!props.saving && !picking.value && props.modelValue.trim()) emit('save')
}
async function pickDirectory() {
  if (!desktopBridge || picking.value || props.saving) return
  const revision = ++pickerRevision
  picking.value = true
  pickerIssue.value = ''
  try {
    const root = await desktopBridge.pickWorkspace(props.modelValue.trim())
    if (props.open && revision === pickerRevision && root !== null) emit('update:modelValue', root)
  } catch (error) {
    if (props.open && revision === pickerRevision) pickerIssue.value = error instanceof Error ? error.message : () => companionPreferencesText('directoryFailed')
  } finally { picking.value = false }
}

function inputValue(event: Event): string {
  return (event.target as HTMLInputElement).value
}
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.companion-workspace-settings { @apply tw:box-border; width: min(420px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); @apply tw:p-s-4 tw:m-auto tw:overflow-auto tw:text-primary; background: var(--bg-elevated); border: 1px solid var(--border-soft); @apply tw:rounded-lg; box-shadow: var(--shadow-lg); }
.companion-workspace-settings[open] { @apply tw:grid tw:gap-s-4; grid-template-columns:minmax(0,1fr); }
.companion-workspace-settings::backdrop { background: var(--art-backdrop); }
.companion-workspace-settings > div:first-child, .workspace-path { @apply tw:grid tw:min-w-0 tw:gap-s-2; }
.companion-workspace-settings h2 { @apply tw:m-0 tw:text-title-sm; }
.workspace-path label { @apply tw:text-label tw:font-medium; }
.companion-workspace-settings span { @apply tw:text-label-sm tw:text-secondary tw:leading-body; }
.companion-workspace-settings [role="alert"] { color:var(--danger-text); overflow-wrap:anywhere; }
input { @apply tw:w-full tw:min-w-0 tw:min-h-[44px] tw:p-s-2; border: 1px solid var(--border-strong); @apply tw:rounded-sm tw:text-primary; background: var(--bg-surface); }
.companion-workspace-actions { @apply tw:flex tw:flex-wrap tw:gap-s-2; }
</style>
