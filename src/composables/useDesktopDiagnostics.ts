import { noticesText as t } from '@/i18n/notices'
import { ref } from 'vue'
import { getDesktopRecovery } from '@/platform/desktop/hostApi'
import { useToast } from '@/composables/useToast'

const exporting = ref(false)

export function useDesktopDiagnostics() {
  const recovery = getDesktopRecovery()
  const toast = useToast()
  async function exportDiagnostics() {
    if (!recovery || exporting.value) return
    exporting.value = true
    try {
      if (await recovery.exportDiagnostics()) toast.success(() => t('diagnosticsSaved'))
    } catch {
      toast.error(() => t('diagnosticsFailed'))
    } finally {
      exporting.value = false
    }
  }
  return { exporting, exportDiagnostics }
}
