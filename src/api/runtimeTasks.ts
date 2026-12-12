// Stable entry point for task consumers. Internal modules import their dependencies directly.
export { isRuntimeResultPath } from '../application/artwork/taskResultIdentity'
export { hasRuntimeTasks, isRuntimeTaskId } from '../platform/desktop/runtime'
export type { TaskRecord, TaskSummary } from '../../types/tasks'

export { taskMessage } from './tasks/messages'
export * from './tasks/commands'
export * from './tasks/taskList'
export * from './tasks/observation'
export * from './tasks/results'
export * from './tasks/imageTasks'
