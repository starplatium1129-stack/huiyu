import type { TaskSummary } from '../../../types/tasks'

export function taskMessage(task: TaskSummary): string {
  if (task.deliveryState === 'discarded') return '结果已移出收件箱，已入册作品保留。'
  if (task.errorCode === 'PROVIDER_IDENTITY_CHANGED') return '推理服务或配置已更改，原任务已保留。请恢复原来的服务和配置，重启绘遇后重新核对。'
  if (task.errorCode === 'NATIVE_EXIT_UNCONFIRMED') return '尚未确认原生进程退出，请稍后重新核对。如仍无法确认，请重启电脑后尽快重新核对。确认退出前会保留原任务，不会自动重发。'
  if (task.errorCode === 'NATIVE_RESTART_INTERRUPTED') return task.kind === 'manga' || task.kind === 'lineart'
    ? '原生处理因重启中断，未自动重跑。核对结束后可用已保存的原图和参数重试。待主力机验证。'
    : '原生处理因重启中断，未自动重跑。请返回入口重新发起；适配待主力机验证。'
  if (task.errorCode === 'MANGA_RESULT_INCOMPLETE') return '重启前仅保存了部分结果；已保存图片仍可查看、导出或入册，其余未恢复。待主力机验证。'
  if (task.errorCode === 'TASK_RESUME_UNSAFE') return '恢复条件不足，原输入或运行环境不可用。请返回入口重新发起，或取消原任务。'
  if (task.errorCode === 'RESULT_COLLECTION_PENDING') return '处理已结束，结果保存等待重试；会继续收取同一结果，不会重新运行模型。'
  if ((task.kind === 'manga' || task.kind === 'lineart') && task.status === 'failed') {
    if (task.errorCode === 'MANGA_LINE_MODEL_MISSING') return '请在控制室准备 MangaLine ONNX 线稿与运行库。'
    if (task.errorCode === 'MANGA_REWRITE_MODEL_MISSING') return '请在控制室准备 QWEN-Manga Turbo INT8 和 sd.cpp 原生核心。'
    if (task.errorCode === 'MANGA_REWRITE_MODEL_UNSUPPORTED') return '请在漫画编辑器改选 QWEN-Manga Turbo INT8 后重新提交。'
    return `漫画或线稿任务未完成${task.errorCode ? `（${task.errorCode}）` : ''}，请核对任务详情后重试。`
  }
  if (task.errorCode === 'WEBUI_STOP_CONFIRMED') return task.resultState === 'available'
    ? '你已确认 WebUI 已停止或重启，任务占用已解除。已保存结果仍可查看和入册。'
    : '你已确认 WebUI 已停止或重启，任务占用已解除。原任务已保留，未取回的结果仍未确认。'
  if (task.recoveryState === 'unknown') return task.errorCode === 'BATCH_AWAITING_EXPLICIT_CONTINUE' ? '已发镜头已核对，等待你继续剩余分镜。' : '状态尚未确认，已保留任务和输出。可重新核对，不会自动重发。'
  if (task.recoveryState === 'interrupted') return '尚未提交，等待你确认继续。'
  if (task.status === 'cancelling') return '取消意图已记录，正在等待上游结束。'
  if (task.resultState === 'available') return task.deliveryState === 'saved' ? '结果已入册。' : '结果已保存在收件箱，尚未入册。'
  if (task.resultState === 'unavailable') return '生成已经结束，结果暂时无法取回，可重新核对。'
  if (task.status === 'failed') return '任务未完成，请检查生成环境后重新发起。'
  return ({ queued: '任务已接收。', submitting: '正在提交生成。', running: '正在生成，可切换页面。', succeeded: '正在收取结果。', cancelled: '任务已取消。' } as Record<string, string>)[task.status] || ''
}
