import { createLocaleBook } from './runtime'

const messages = {
  reopen: "重新打开桌宠",
  retry: "桌宠暂未加载，重试",
  timeout: "桌宠未就绪，重新打开",
} as const

export const roomStartupText = createLocaleBook('roomStartup', messages, {
  en: () => import('./en/roomStartup'),
  ja: () => import('./ja/roomStartup'),
})
