<template>
  <StudioDialog v-model:open="choosing" size="sm" :title="t('dropImageTitle')" closedby="closerequest"
    :described-by="descriptionId" @close="closed">
    <p :id="descriptionId" class="drop-file-name">{{ selection?.name }}</p>
    <template #footer>
      <div class="drop-actions">
        <button class="btn btn-ghost" type="button" @click="choosing = false">{{ t('cancel') }}</button>
        <button class="btn btn-ghost" type="button" @click="useImage('edit-image')">{{ t('useAsImg2Img') }}</button>
        <button class="btn btn-primary" type="button" autofocus @click="useImage('interrogate')">{{ t('interrogatePrompt') }}</button>
      </div>
    </template>
  </StudioDialog>
</template>

<script setup lang="ts">
import { desktopShellText as t } from '@/i18n/desktopShell'
import { onMounted, onUnmounted, ref, shallowRef, useId, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import StudioDialog from '@/components/ui/StudioDialog.vue'
import { desktopFileKind, discardDesktopFiles, pendingDesktopFileAction, queueDesktopFiles, type DesktopFileAction } from '@/composables/useDesktopFileDrop'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { everyNonEmpty } from '@/utils/concurrencyContract'
import { useToast } from '@/composables/useToast'

const route = useRoute()
const router = useRouter()
const toast = useToast()
const descriptionId = useId()
const choosing = ref(false)
const selection = shallowRef<File | null>(null)
let working = false
let disposed = false
let imageAction: 'interrogate' | 'edit-image' | null = null

// One drop may span file inspection, a choice dialog, navigation and
// another pending request. A change retires the entire handoff, even A→B→A.
let owner = { session: imageMediaSession() }
function refreshOwner() {
  const session = imageMediaSession()
  if (session === owner.session) return
  owner = { session }
  if (working || selection.value || pendingDesktopFileAction.value) {
    selection.value = null
    imageAction = null
    choosing.value = false
    discardDesktopFiles()
    toast.warning(t('workspaceSwitchedDrop'))
  }
}
const stopRuntime = onRuntimeChange(refreshOwner)
watch(runtimeResourceIdentity, refreshOwner, { flush: 'sync' })

function isFiles(event: DragEvent) { return event.dataTransfer?.types.includes('Files') ?? false }

function allowDrop(event: DragEvent) {
  if (!event.defaultPrevented && isFiles(event)) {
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }
}

async function deliver(action: DesktopFileAction, files: File[], authority = owner) {
  const target = action === 'card' ? '/chat' : '/prompt-builder'
  try {
    if (route.path !== target) await router.push(target)
    if (disposed || route.path !== target) return
    if (authority !== owner) {
      toast.warning(t('workspaceSwitchedDrop'))
      return
    }
    queueDesktopFiles(action, files, () => toast.warning(t('pageCannotReceiveFile')))
  } catch { toast.warning(t('cannotOpenTargetPage')) }
}

function useImage(action: 'interrogate' | 'edit-image') {
  if (!selection.value) return
  imageAction = action
  choosing.value = false
}

function closed() {
  const file = selection.value
  const action = imageAction
  selection.value = null
  imageAction = null
  if (file && action) void deliver(action, [file])
}

async function drop(event: DragEvent) {
  if (!isFiles(event) || event.defaultPrevented) return
  event.preventDefault()
  if (working || choosing.value || selection.value || document.querySelector('dialog[open]')) return
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  if (files.length > 12) { toast.warning(t('tooManyFiles')); return }
  working = true
  const authority = owner
  try {
    const kinds = []
    for (const file of files) kinds.push(await desktopFileKind(file))
    if (disposed || authority !== owner) return
    if (everyNonEmpty(kinds, kind => kind === 'card')) await deliver('card', files, authority)
    else if (kinds[0] === 'image' && files.length === 1) {
      selection.value = files[0]
      choosing.value = true
    } else toast.warning(t('unsupportedDropFiles'))
  } catch { toast.warning(t('cannotReadDropFiles')) }
  finally { working = false }
}

onMounted(() => {
  window.addEventListener('dragover', allowDrop)
  window.addEventListener('drop', drop)
})
onUnmounted(() => {
  disposed = true
  stopRuntime()
  window.removeEventListener('dragover', allowDrop)
  window.removeEventListener('drop', drop)
  discardDesktopFiles()
})
</script>

<style scoped>
.drop-file-name { color: var(--text-secondary); overflow-wrap: anywhere; }
.drop-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--s-2); }
</style>
