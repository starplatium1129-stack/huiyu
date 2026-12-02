export interface CompanionDrawingDraft {
  path: string
  character: string
  description: string
}

/** Originals live in the media repository; messages only retain references. */
export interface CompanionChatImage {
  path: string
  name: string
  imageId?: string
  taskId?: string
  artworkId?: string
}

export interface CompanionChatSendOptions {
  image?: CompanionChatImage
  /** Current relay admission only; never persisted with message references. */
  imageAuthority?: string
  action?: 'generate-from-image'
}

export type ChatStoryAction =
  | { kind: 'regenerate' | 'fork' | 'delete' | 'truncate' | 'continue'; messageId: string }
  | { kind: 'edit'; messageId: string; content: string }
  | { kind: 'select-variant'; messageId: string; variantId: string }
  | { kind: 'switch-branch'; branchId: string }

export interface CompanionChatCommand extends CompanionChatSendOptions {
  command: 'send' | 'stop' | 'switch-character' | 'story-action'
  text?: string
  imageUrl?: string
  character?: string
  requestId?: string
  branchId?: string
  storyAction?: ChatStoryAction
}

export interface MuseChatStatus {
  available: boolean
  receiving: boolean
  transport: 'tailscale' | 'relay' | null
}

export interface ChatGptAccount {
  clientId: string
  label: string
  email: string | null
  name: string | null
  hasSession: boolean
  planEnabled: boolean
  selectedModel: string
  selectedModelName: string
  active: boolean
}

export interface ChatGptAuthFlow {
  status: 'idle' | 'pending' | 'completed' | 'error'
  error: string | null
  errorCode: string | null
  startedAt: number | null
  retryRegistration: boolean
}

export interface ChatGptStatus {
  supported: boolean
  signedIn: boolean
  planEnabled: boolean
  usagePaused: boolean
  activeClientId: string | null
  selectedModel: string
  selectedModelName: string
  welcomeConfirmed: boolean
  accounts: ChatGptAccount[]
  authFlow: ChatGptAuthFlow
}

export interface ChatGptModel {
  slug: string
  displayName: string
}

export interface ChatGptModelsResult {
  ok: true
  clientId: string
  models: ChatGptModel[]
  selectedModel: string
  selectedModelName: string
}

export interface ChatGptSignOutResult {
  ok: true
  remoteRevoked: boolean
  status: ChatGptStatus
}
