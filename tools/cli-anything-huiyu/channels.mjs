import { randomUUID } from 'node:crypto'
import { api, checkPlainObject, intRange, readFileBytes, readJsonInput, readStdin, requestKey, sniffMime, uuidKey } from './muse.mjs'

const QQ_LIMIT = 3 * 1024 * 1024
const FORBIDDEN_DRAW = new Set(['requestKey', 'action', 'preview'])

const convId = raw => {
  if (typeof raw !== 'string' || !raw.trim() || [...raw].length > 256 || /[\p{Cc}/\\]/u.test(raw)) throw new Error('conversationId 格式无效。')
  return raw.trim()
}
const isMp3 = b => {
  let off = 0
  while (off + 3 <= b.length && b[off] === 0x49 && b[off + 1] === 0x44 && b[off + 2] === 0x33) {
    if (off + 10 > b.length || b[off + 3] < 2 || b[off + 3] > 4) return false
    const [s0, s1, s2, s3] = [b[off + 6], b[off + 7], b[off + 8], b[off + 9]]
    if ((s0 | s1 | s2 | s3) & 0x80) return false
    off += 10 + ((s0 << 21) | (s1 << 14) | (s2 << 7) | s3) + (b[off + 3] === 4 && (b[off + 5] & 0x10) ? 10 : 0)
    if (off > b.length) return false
  }
  return off + 4 <= b.length && b[off] === 0xff && (b[off + 1] & 0xe0) === 0xe0
    && ((b[off + 1] >> 3) & 3) !== 1 && ((b[off + 1] >> 1) & 3) === 1 && (b[off + 2] >> 4) !== 15 && ((b[off + 2] >> 2) & 3) !== 3
}

async function encodeQqMedia(file, isAudio) {
  const data = await readFileBytes(file, QQ_LIMIT, isAudio ? 'QQ 语音' : 'QQ 图片')
  if (!data.length) throw new Error(isAudio ? 'QQ 语音文件为空。' : 'QQ 图片文件为空。')
  if (isAudio) {
    if (!isMp3(data)) throw new Error('QQ 语音仅支持 MP3 格式（audio/mpeg），且不超过 3 MiB。')
    return { mimeType: 'audio/mpeg', data: data.toString('base64') }
  }
  const mimeType = sniffMime(data)
  if (!['image/png', 'image/jpeg'].includes(mimeType)) throw new Error('QQ 图片仅支持 JPEG 或 PNG 格式，且不超过 3 MiB。')
  return { mimeType, data: data.toString('base64') }
}

const pollInbox = (path, waitRaw) => {
  const wait = waitRaw === undefined ? undefined : intRange(waitRaw, 0, 30, '--wait')
  return api('GET', wait === undefined ? path : `${path}?wait=${wait}`, undefined, { timeoutMs: Math.max(45_000, ((wait ?? 0) + 20) * 1000) })
}

async function desktopReply(opts, args) {
  const key = uuidKey(args[0], '桌面来信 requestKey')
  if ((args.length > 1) === (opts.file !== undefined)) throw new Error('请提供回复文字（或 -），或使用 --file 传入 JSON 文件，两者二选一。')
  if (opts['drawing-ids'] !== undefined && opts['drawing-file'] !== undefined) throw new Error('--drawing-ids 和 --drawing-file 请只选一个。')
  let body
  if (opts.file !== undefined) {
    const f = checkPlainObject(await readJsonInput(opts.file), '桌面回复 JSON')
    if (f.requestKey !== undefined && f.requestKey !== key) throw new Error('JSON 文件中的 requestKey 须与命令参数一致。')
    body = { ...f, requestKey: key }
  } else body = { requestKey: key, text: args[1] === '-' ? await readStdin(64 * 1024, '桌面回复文字') : args[1] }
  if (opts['drawing-ids'] !== undefined) {
    const ids = opts['drawing-ids'].flatMap(v => v.split(',').map(s => s.trim()))
    if (!ids.length || ids.some(s => !s)) throw new Error('--drawing-ids 中的每个目录 ID 都不能为空。')
    body.drawing = { ids }
  } else if (opts['drawing-file'] !== undefined) body.drawing = await readJsonInput(opts['drawing-file'])
  const trimmed = typeof body.text === 'string' ? body.text.trim() : ''
  if ([...trimmed].length < 1 || [...trimmed].length > 12000) throw new Error('桌面回复文字须为 1–12000 字。')
  body.text = trimmed
  if (body.drawing !== undefined) {
    const ks = Object.keys(checkPlainObject(body.drawing, 'drawing'))
    if (!ks.length || ks.some(k => FORBIDDEN_DRAW.has(k))) throw new Error('drawing 须为非空批次参数对象，且不能包含 requestKey、action 或 preview。')
  }
  if (Object.keys(body).some(k => !['requestKey', 'text', 'drawing'].includes(k))) throw new Error('桌面回复只接受 requestKey、text 和可选的 drawing 字段。')
  try { return await api('POST', '/api/muse/desktop/reply', body) } catch (e) { e.requestKey = key; throw e }
}

async function sendQq(endpoint, key, base, opts, strictOne) {
  const textRaw = opts.text === undefined ? undefined : (opts.text === '-' ? await readStdin(64 * 1024, 'QQ 文字') : opts.text)
  const count = [textRaw !== undefined, opts.image !== undefined, opts.audio !== undefined].filter(Boolean).length
  if (strictOne && count !== 1) throw new Error('QQ 主动发送须在 --text、--image、--audio 中严格选一项。')
  if (!strictOne && (opts.image !== undefined && opts.audio !== undefined || count === 0)) {
    throw new Error(count === 0 ? '请提供 --text、--image、--audio 中的至少一项，或传 --skip 跳过。' : '一次 QQ 回复只能附带一张图片或一段语音。')
  }
  if (opts.mention !== undefined && (textRaw === undefined || !opts.mention.trim())) throw new Error('--mention 须配合 --text 且提供有效 senderId。')
  const body = { ...base, requestKey: key }
  if (textRaw !== undefined) {
    const text = textRaw.trim()
    if ([...text].length < 1 || [...text].length > 1600) throw new Error('QQ 文字须为 1–1600 字。')
    body.text = text
    if (opts.mention !== undefined) body.mentionSenderId = opts.mention.trim()
  }
  if (opts.image !== undefined) body.image = await encodeQqMedia(opts.image, false)
  if (opts.audio !== undefined) body.audio = await encodeQqMedia(opts.audio, true)
  try { return await api('POST', endpoint, body, { timeoutMs: 90_000 }) } catch (e) { e.requestKey = key; throw e }
}

export const runDesktop = (sub, opts, args) => sub === 'inbox' ? pollInbox('/api/muse/desktop/inbox', opts.wait)
  : sub === 'reply' ? desktopReply(opts, args)
  : (() => { throw new Error(`未知 desktop 子命令：${sub}`) })()

export async function runQq(sub, opts, args) {
  if (sub === 'inbox') return pollInbox('/api/muse/qq/inbox', opts.wait)
  if (sub === 'targets') return api('GET', '/api/muse/qq/targets')
  if (sub === 'context') return api('GET', `/api/muse/qq/context/${encodeURIComponent(convId(args[0]))}`)
  if (sub === 'send') return sendQq('/api/muse/qq/send', opts.key === undefined ? randomUUID() : uuidKey(opts.key, 'QQ 主动发送 --key'), { conversationId: convId(args[0]) }, opts, true)
  if (sub === 'reply') {
    const key = requestKey(args[0])
    if (opts.skip) {
      if (opts.text !== undefined || opts.image !== undefined || opts.audio !== undefined || opts.mention !== undefined) throw new Error('--skip 时不能同时传 --text、--image、--audio 或 --mention。')
      try { return await api('POST', '/api/muse/qq/reply', { requestKey: key, skip: true }) } catch (e) { e.requestKey = key; throw e }
    }
    return sendQq('/api/muse/qq/reply', key, {}, opts, false)
  }
  if (sub === 'search') {
    const query = args[0].trim()
    if ([...query].length < 1 || [...query].length > 400) throw new Error('搜索关键词须为 1–400 字。')
    const body = { query }
    let key
    if (opts.conversation !== undefined) {
      body.conversationId = convId(opts.conversation)
      key = opts.key === undefined ? randomUUID() : uuidKey(opts.key, '主动检索 --key')
    } else if (opts.key !== undefined) key = requestKey(opts.key)
    else throw new Error('请传 --key 来信编号，或传 --conversation 会话 ID。')
    try { return await api('POST', '/api/muse/qq/search', { ...body, requestKey: key }, { timeoutMs: 45_000 }) } catch (e) { e.requestKey = key; throw e }
  }
  throw new Error(`未知 qq 子命令：${sub}`)
}
