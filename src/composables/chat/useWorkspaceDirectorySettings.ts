import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CompanionDesktopBridge } from '../../types/desktop'
import { tComposablesChat } from '@/i18n/composablesChat'

/** Companion keeps a draft locally; the desktop bridge owns the saved directory. */
export function useWorkspaceDirectorySettings(
  bridge: Pick<CompanionDesktopBridge, 'getWorkspace' | 'setWorkspace'> | undefined,
  feedback: (message: string, kind: 'info' | 'error') => void,
) {
  const workspaceOpen = ref(false), workspaceInput = ref(''), workspaceExists = ref(false)
  const workspaceSaving = ref(false), workspaceError = ref('')
  const workspaceSavedRoot = ref(''), workspaceRestartRequired = ref(false)
  let alive = true, readRevision = 0, draftRevision = 0
  const workspaceTooltip = computed(() => workspaceRestartRequired.value
    ? tComposablesChat('workspaceSavedRestart', { root: workspaceSavedRoot.value })
    : workspaceExists.value ? tComposablesChat('workspaceActive', { root: workspaceSavedRoot.value || tComposablesChat('workspaceConfigured') })
      : tComposablesChat('workspaceUnconfigured'))

  watch(workspaceInput, () => { draftRevision++ }, { flush: 'sync' })
  watch(workspaceOpen, open => {
    readRevision++
    if (open) {
      // Do not offer an old directory for saving while another entry point may
      // have changed it. Manual typing remains possible and owns the new draft.
      workspaceInput.value = ''; workspaceError.value = ''
      void refresh()
    }
  }, { flush: 'sync' })
  async function refresh() {
    if (!bridge) return
    const revision = ++readRevision, draft = draftRevision
    try {
      const workspace = await bridge.getWorkspace()
      if (!alive || revision !== readRevision) return
      if (draft === draftRevision) workspaceInput.value = workspace.root
      workspaceSavedRoot.value = workspace.root
      workspaceExists.value = workspace.exists
      workspaceRestartRequired.value = workspace.restartRequired
    } catch {
      if (alive && revision === readRevision && workspaceOpen.value)
        workspaceError.value = tComposablesChat('workspaceReadFailed')
    }
  }
  async function saveWorkspace() {
    if (!bridge || workspaceSaving.value || !workspaceOpen.value) return
    const value = workspaceInput.value.trim()
    if (!value) return
    readRevision++
    workspaceSaving.value = true; workspaceError.value = ''
    try {
      const result = await bridge.setWorkspace(value)
      if (!alive) return
      workspaceInput.value = workspaceSavedRoot.value = result.root
      workspaceExists.value = result.exists
      workspaceRestartRequired.value = result.restartRequired
      workspaceOpen.value = false
      feedback(result.restartRequired ? tComposablesChat('workspaceSavedRestartNotice') : tComposablesChat('workspaceSavedActiveNotice'), 'info')
    } catch (error) {
      if (!alive) return
      workspaceError.value = error instanceof Error ? error.message : tComposablesChat('workspaceSaveFailed')
      feedback(workspaceError.value, 'error')
    } finally { workspaceSaving.value = false }
  }
  onMounted(() => { void refresh() })
  onUnmounted(() => { alive = false; readRevision++ })
  return { workspaceOpen, workspaceInput, workspaceExists, workspaceSaving, workspaceError,
    workspaceRestartRequired, workspaceTooltip, saveWorkspace }
}
