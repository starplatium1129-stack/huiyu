import type { StartupMode as DesktopStartupMode, ReadyKind as CompanionReadyKind,
  OverlayRect as CompanionRect, AlphaMaskSnapshot as CompanionAlphaMask } from '../../types/runtime.generated'
export type { DesktopStartupMode, CompanionReadyKind, CompanionRect, CompanionAlphaMask }

interface DesktopAiWorkspace {
  root: string
  exists: boolean
  activeRoot: string
  restartRequired: boolean
  isDefaultLocation?: boolean
  suggestedRoot?: string | null
  suggestedFreeBytes?: number | null
}

interface CompanionViewportPoint { x: number; y: number }
export type CompanionWindowMove =
  | { kind: 'menu' }
  | { kind: 'pointer'; grab?: CompanionViewportPoint }
  | { kind: 'released'; grab: CompanionViewportPoint; end: CompanionViewportPoint }

export interface CompanionDesktopBridge {
  readChatCredential?(endpoint: string): Promise<string | null>
  writeChatCredential?(endpoint: string, secret: string): Promise<void>
  startDragging?(request?: CompanionWindowMove): Promise<boolean>
  hide(): void
  openAtelier(pathname?: string): void
  openChat(): Promise<unknown>
  hideChatWindow(): Promise<unknown>
  setChatDocked?(docked: boolean): Promise<boolean>
  getChatDocked?(): Promise<boolean>
  chatRelay(payload: import('./companion').CompanionChatCommand): Promise<unknown>
  onChatCommand(listener: (payload: import('./companion').CompanionChatCommand) => void): number
  offChatCommand(subscriptionId: number): void
  setIgnoreMouseEvents(ignore: boolean): void
  setLive2dEnabled(enabled: boolean): void
  getState(): Promise<{
    alwaysOnTop: boolean
    ignoreMouseEvents: boolean
    visible: boolean
    preparing: boolean
    startupFailed: boolean
    chatVisible: boolean
    onBatteryPower: boolean
    live2dEnabled: boolean | null
    bounds?: { x: number; y: number; width: number; height: number }
  }>
  getStartupMode(): Promise<DesktopStartupMode>
  setStartupMode(mode: DesktopStartupMode): Promise<void>
  toggleAlwaysOnTop(): Promise<boolean>
  isPackaged(): Promise<boolean>
  saveImage(payload: { data: Uint8Array; name?: string }): Promise<{ saved: boolean; filePath?: string; error?: string }>
  pickExportDirectory?(): Promise<{ picked: boolean; token?: string; dirPath?: string; error?: string }>
  saveImageToExportDir?(payload: { token: string; data: Uint8Array; name: string }): Promise<{ saved: boolean; filePath?: string; error?: string }>
  finishExportDirectory?(token: string): Promise<void>
  openWorkspace(): Promise<boolean>
  getWorkspace(): Promise<DesktopAiWorkspace>
  setWorkspace(root: string): Promise<DesktopAiWorkspace>
  restartForSetup?(): Promise<void>
  pickWorkspace(root?: string): Promise<string | null>
  notify(title: string, body: string): void
  onResume(listener: () => void): number
  offResume(subscriptionId: number): void
  onShown(listener: () => void): number
  offShown(subscriptionId: number): void
  onVisibilityChanged(listener: (visible: boolean) => void): number
  offVisibilityChanged(subscriptionId: number): void
  onWindowBoundsChanged?(listener: (bounds: { x: number; y: number; width: number; height: number }) => void): number
  offWindowBoundsChanged?(subscriptionId: number): void
  onPowerModeChanged(listener: (onBatteryPower: boolean) => void): number
  offPowerModeChanged(subscriptionId: number): void
  onInteractionModeChanged(listener: (ignoreMouseEvents: boolean) => void): number
  offInteractionModeChanged(subscriptionId: number): void
  onClipboardImage(listener: (png: Uint8Array) => void): number
  offClipboardImage(subscriptionId: number): void
  onClipboardText(listener: (text: string) => void): number
  offClipboardText(subscriptionId: number): void
  onGlobalMouse(listener: (state: { x: number; y: number; inWindow: boolean; bounds: { x: number; y: number; width: number; height: number } }) => void): number
  offGlobalMouse(subscriptionId: number): void
  minimizeWindow(): Promise<void>
  toggleMaximizeWindow(): Promise<void>
  closeWindow(): Promise<void>
  getWindowState(): Promise<{ maximized: boolean; focused: boolean }>
  onMaximizedChanged(listener: (maximized: boolean) => void): number
  offMaximizedChanged(subscriptionId: number): void
}

export {}
