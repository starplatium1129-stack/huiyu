import type { ChatArchive } from './chatArchive'
import type { ChatBranch } from '@/composables/chat/chatStorageState'
import { getCompanionCharacter } from './companionRegistry'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

export function exportChatArchiveMarkdown(archive: ChatArchive, characterIds: string[], branches: (id: string) => Pick<ChatBranch, 'id' | 'name'>[]): string {
  const names = Object.fromEntries(characterIds.map(id => [id, getCompanionCharacter(id)?.name || id]))
  for (const char of characterIds) for (const branch of branches(char)) names[branch.id === 'main' ? char : `${char}::${branch.id}`] = `${getCompanionCharacter(char)?.name || char} · ${branch.name}`
  return chatArchiveToMarkdown(archive, names)
}

function chatArchiveToMarkdown(
  archive: ChatArchive,
  characterNames: Record<string, string>,
): string {
  const lines: string[] = [tUtilsChatCompanion('archiveMdTitle'), '', tUtilsChatCompanion('archiveMdSubtitle'), '']
  for (const [characterId, messages] of Object.entries(archive.archived)) {
    const name = characterNames[characterId] || characterId
    lines.push(tUtilsChatCompanion('archiveMdSectionHeading', { name, count: messages.length }), '')
    if (!messages.length) {
      lines.push(tUtilsChatCompanion('archiveMdEmpty'), '')
      continue
    }
    for (const message of messages) {
      const speaker = message.role === 'user' ? tUtilsChatCompanion('archiveMdYou') : name
      const suffix = message.stopped ? tUtilsChatCompanion('archiveMdStoppedSuffix') : ''
      lines.push(`**${speaker}**${suffix}：${message.content}`, '')
      for (const variant of message.variants || []) if (variant.mid !== message.mid) lines.push(variant.stopped ? tUtilsChatCompanion('archiveMdVariantStopped', { content: variant.content }) : tUtilsChatCompanion('archiveMdVariant', { content: variant.content }), '')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}
