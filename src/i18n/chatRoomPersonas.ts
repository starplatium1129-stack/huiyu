import { createLocaleBook } from './runtime'

const messages = {
  title: "我的马甲与用户档案",
  close: "关闭用户档案",
  switcher: "多用户马甲切换",
  saved: "已保存的用户马甲",
  exclusive: "专属",
  active: "当前",
  newPersona: "+ 新建马甲",
  copy: "复制",
  deleteAction: "删除",
  bound: "「{value}」当前使用专属马甲：",
  globalPersona: "「{value}」当前跟随全局默认马甲",
  thisCharacter: "此角色",
  bind: "设为{value}专属",
  unbind: "解除专属绑定",
  name: "马甲名称",
  nameHint: "例如：工坊主人 / 旅人",
  callName: "角色对你的称呼",
  callNameHint: "留空时仍称呼“你”",
  relationship: "关系定位",
  background: "身份设定与背景偏好",
  backgroundHint: "例如：我是刚来镇上的炼金术士，习惯夜间工作，说话时喜欢略带吐槽口吻。",
  clear: "清空当前表单",
  saving: "保存中…",
  save: "保存并设为当前马甲",
  currentPersona: "当前马甲",
  character: "该角色",
  assigned: "已将「{value}」绑定为 {value2} 的专属马甲。",
  unassigned: "已取消 {value} 的专属马甲绑定。",
  unconfirmed: "用户档案保存尚未确认，当前修改已保留，请重试。",
  newEdits: "提交时的档案已保存；当前修改尚未保存，请再次保存。",
  atelier_owner: "工坊主人",
  friend: "朋友",
  confidant: "知己",
  lover: "恋人",
} as const

export type ChatRoomPersonasMessageKey = keyof typeof messages
export const chatRoomPersonasText = createLocaleBook('chatRoomPersonas', messages, {
  en: () => import('./en/chatRoomPersonas'),
  ja: () => import('./ja/chatRoomPersonas'),
})
