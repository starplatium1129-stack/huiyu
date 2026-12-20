import { createLocaleBook } from './runtime'

const messages = {
  localImport: "本地导入",
  chooseChatCharacter: "选择聊天角色",
  closeCharacterPicker: "关闭角色选择",
  switchCharacter: "切换角色",
  chooseCharacter: "选择角色",
  currentCharacter: "{label}，当前{name}",
  readingLocalCharacters: "正在读取本地角色…",
  retryLocalCharacters: "重试读取本地角色",
} as const

export type CompanionCharactersMessageKey = keyof typeof messages
export const companionCharactersText = createLocaleBook('companionCharacters', messages, {
  en: () => import('./en/companionCharacters'),
  ja: () => import('./ja/companionCharacters'),
})
