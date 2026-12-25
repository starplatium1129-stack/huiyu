import { ref } from 'vue'
import { confirmAction } from '@/composables/useConfirm'
import { downloadSourceText as t } from '@/i18n/downloadSource'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import { flushSetupBeforeRestart } from '@/storage/inferenceSetupRecovery'
import { isDefaultSystemAiWorkspace, stripWindowsVerbatimPrefix } from '@/utils/localSetupPreparation'

export interface SystemDriveGuardOptions {
  workspacePath?: string
  needsDownload?: boolean
}

/**
 * Shared guard before large desktop downloads: when the active AI workspace is
 * still the unmodified default Windows AppData path on drive C, prompts the user
 * to move storage to a non-system drive before starting the download.
 */
export function useSystemDriveGuard() {
  const desktop = getDesktopCapabilities()
  const open = ref(false)
  const workspacePath = ref('')
  const confirmedPath = ref('')
  const switching = ref(false)
  let pendingAction: (() => unknown) | null = null

  async function resolveCurrentWorkspace(provided?: string): Promise<string> {
    if (provided && provided.trim()) return stripWindowsVerbatimPrefix(provided)
    if (!desktop) return ''
    try {
      const binding = await desktop.getWorkspace()
      return stripWindowsVerbatimPrefix(binding.root || binding.activeRoot)
    } catch {
      return ''
    }
  }

  async function guard(action: () => unknown, options: SystemDriveGuardOptions = {}): Promise<void> {
    if (!desktop || options.needsDownload === false) {
      await action()
      return
    }
    const path = await resolveCurrentWorkspace(options.workspacePath)
    if (!path || !isDefaultSystemAiWorkspace(path) || confirmedPath.value === path) {
      await action()
      return
    }
    workspacePath.value = path
    pendingAction = action
    open.value = true
  }

  async function onSwitchWorkspace(): Promise<void> {
    pendingAction = null
    if (!desktop || switching.value) return
    switching.value = true
    try {
      const binding = await desktop.getWorkspace()
      const picked = await desktop.pickWorkspace(binding.suggestedRoot || binding.root)
      if (!picked) return
      const result = await desktop.setWorkspace(picked.trim())
      const nextRoot = stripWindowsVerbatimPrefix(result.root)
      workspacePath.value = nextRoot
      window.dispatchEvent(new CustomEvent('huiyu:ai-workspace-changed', { detail: { root: nextRoot } }))
      if (result.restartRequired && desktop.restartForSetup) {
        const shouldRestart = await confirmAction({
          title: t('driveSwitchedTitle'),
          message: t('driveSwitchedBody', { path: nextRoot }),
          confirmLabel: t('restartNowAction'),
          cancelLabel: t('laterAction'),
        })
        if (shouldRestart) {
          await flushSetupBeforeRestart('', '')
          await desktop.restartForSetup()
        }
      }
    } finally {
      switching.value = false
    }
  }

  function onContinueOnSystemDrive(): void {
    confirmedPath.value = workspacePath.value
    const action = pendingAction
    pendingAction = null
    if (action) void action()
  }

  return {
    open,
    workspacePath,
    switching,
    guard,
    onSwitchWorkspace,
    onContinueOnSystemDrive,
  }
}
