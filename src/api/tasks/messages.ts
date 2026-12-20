import { sourceTaskMessagesText, type TaskMessagesMessageKey } from '@/i18n/taskMessages'
import type { TaskSummary } from '../../../types/tasks'

export function taskMessage(task: TaskSummary, t: (key: TaskMessagesMessageKey, values?: Readonly<Record<string, string | number>>) => string = sourceTaskMessagesText): string {
  if (task.deliveryState === 'discarded') return t('discarded')
  if (task.errorCode === 'PROVIDER_IDENTITY_CHANGED') return t('providerChanged')
  if (task.errorCode === 'NATIVE_EXIT_UNCONFIRMED') return t('nativeUnknown')
  if (task.errorCode === 'NATIVE_RESTART_INTERRUPTED') return task.kind === 'manga' || task.kind === 'lineart'
    ? t('nativeRetry')
    : t('nativeRestart')
  if (task.errorCode === 'MANGA_RESULT_INCOMPLETE') return t('partialManga')
  if (task.errorCode === 'TASK_RESUME_UNSAFE') return t('resumeUnsafe')
  if (task.errorCode === 'RESULT_COLLECTION_PENDING') return t('collectionPending')
  if ((task.kind === 'manga' || task.kind === 'lineart') && task.status === 'failed') {
    if (task.errorCode === 'MANGA_LINE_MODEL_MISSING') return t('lineMissing')
    if (task.errorCode === 'MANGA_REWRITE_MODEL_MISSING') return t('rewriteMissing')
    if (task.errorCode === 'MANGA_REWRITE_MODEL_UNSUPPORTED') return t('rewriteUnsupported')
    return task.errorCode ? t('mangaFailedCode', { code: task.errorCode }) : t('mangaFailed')
  }
  if (task.errorCode === 'WEBUI_STOP_CONFIRMED') return task.resultState === 'available'
    ? t('webuiSaved')
    : t('webuiUnknown')
  if (task.recoveryState === 'unknown') return task.errorCode === 'BATCH_AWAITING_EXPLICIT_CONTINUE' ? t('continueShots') : t('unknown')
  if (task.recoveryState === 'interrupted') return t('interrupted')
  if (task.status === 'cancelling') return t('cancelling')
  if (task.resultState === 'available') return task.deliveryState === 'saved' ? t('saved') : t('inbox')
  if (task.resultState === 'unavailable') return t('unavailable')
  if (task.status === 'failed') return t('failed')
  if (task.status === 'queued' || task.status === 'submitting' || task.status === 'running'
    || task.status === 'succeeded' || task.status === 'cancelled') return t(task.status)
  return ''
}
