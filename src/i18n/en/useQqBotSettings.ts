import type { UseQqBotSettingsMessageKey } from '../useQqBotSettings'

export default {
  invalidAppId: "Enter the numeric AppID from the QQ developer platform.",
  invalidSecret: "Check that you copied the entire AppSecret.",
  unconfigured: "Not configured",
  botSummary: "Configured: {length} · Online: {online}",
  readFailed: "Could not read QQ bot settings.",
  saveFailed: "Connection settings could not be saved.",
} satisfies Readonly<Record<UseQqBotSettingsMessageKey, string>>
