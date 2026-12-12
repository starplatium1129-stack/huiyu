export type ProfileDomain = 'settings' | 'chat' | 'draft'
export interface ProfileRecord { key: string; value: unknown; revision: number; version?: string }
export interface ProfileSnapshot { records: ProfileRecord[]; revision: number; resetRevision: string; version?: string; unchanged?: boolean; unchangedArchive?: string; archiveVersion?: string }

export interface ProfilePort {
  cacheEpoch?(): string
  readSettings(ifVersion?: string): Promise<ProfileSnapshot>
  saveSetting(input: { operationId: string; key: string; value: string | null; expectedRevision: number | null }): Promise<ProfileRecord>
  readChat(ifVersion?: string, ifArchiveVersion?: string, projection?: 'bootstrap' | 'history'): Promise<ProfileSnapshot>
  readChatArchive(ifVersion?: string): Promise<ProfileSnapshot>
  saveChatRecord(input: { operationId: string; key: string; value: unknown; baseValue?: unknown; changedCharacters?: readonly string[]; expectedRevision: number | null; expectedReset: string }): Promise<ProfileRecord>
  resetChat(input: { operationId: string; expectedReset: string }): Promise<ProfileSnapshot>
  readDrafts(windowId: string, ifVersion?: string): Promise<ProfileSnapshot>
  saveDraft(input: { operationId: string; key: string; value: string | null; windowId?: string; expectedRevision: number | null; expectedReset: string }): Promise<ProfileRecord>
}
