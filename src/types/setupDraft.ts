export type SetupOperationKind = 'prepare-environment' | 'comfy-start' | 'llama-start'
export interface SetupDraft {
  workspace: string
  modelId: string
  chatId: string
  drawing: boolean
  loras: boolean
  environment: '' | 'comfy-nvidia' | 'comfy-cu126' | 'comfy-amd'
  llamaEnvironment: 'llama-cuda' | 'llama-vulkan'
  operation?: { id: string; kind: SetupOperationKind }
}
