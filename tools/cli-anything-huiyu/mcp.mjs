import { readFileSync } from 'node:fs'
import { chatReceipt } from './diagnostics.mjs'
import { describeMcpEngineParameters } from './engines.mjs'
import { CLI_VERSION } from './muse.mjs'

const mcpTools = JSON.parse(readFileSync(new URL('./mcp-tools.json', import.meta.url), 'utf8'))

const TOOL_ACTIONS = new Map(mcpTools.map(t => [t.name, new Set(t.inputSchema.properties.action.enum)]))
const SCOPED_ACTIONS = new Set(['status', 'key', 'catalog', 'detail', 'models', 'draw', 'draw_preview', 'batch', 'upscale', 'job', 'errors', 'cancel'])
const UNPAGED_ACTIONS = new Set(['preview', 'memory_search', 'studio_projects', 'studio_project', 'card_list', 'card_show', 'storyboard'])

export function normalizeToolCall(toolName, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数须为 JSON 对象。')
  if (toolName === 'huiyu_drawing') return args
  const allowed = TOOL_ACTIONS.get(toolName)
  if (!allowed) throw new Error(`未知工具：${toolName}`)
  const { action, batchKey, item, ...rest } = args
  if (typeof action !== 'string' || !allowed.has(action)) throw new Error(`工具 ${toolName} 不支持 action=${String(action)}。`)
  const out = { action }
  if (batchKey !== undefined) out.batchKey = batchKey
  if (item !== undefined) out.item = item
  if (Object.keys(rest).length) out.params = rest
  return out
}

export function toolTextReceipt(receipt, action) {
  if (Array.isArray(receipt?.__mcpImages)) {
    const { __mcpImages, ...metadata } = receipt
    receipt = metadata
  }
  // Keep the full primary receipt with an explicitly requested preview, including its availability.
  if (UNPAGED_ACTIONS.has(action) || (['job', 'gallery_show', 'save'].includes(action) && typeof receipt?.preview?.available === 'boolean')) return receipt
  const summary = chatReceipt(receipt)
  return summary?.truncated && typeof receipt.preview?.available === 'boolean' ? { ...summary, preview: receipt.preview } : summary
}

function visibleMcpTools() {
  const scoped = Boolean(process.env.HUIYU_CLI_SCOPE)
  const described = mcpTools.map(describeMcpEngineParameters)
  if (!scoped) return described
  return described.flatMap(tool => {
    const allowed = tool.inputSchema.properties.action.enum.filter(a => SCOPED_ACTIONS.has(a))
    if (!allowed.length) return []
    return [{
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, action: { type: 'string', enum: allowed } },
      },
    }]
  })
}

// Zero-dependency stdio MCP Server (supports both NDJSON and Content-Length framing).
export async function runMcpServer(dispatch, formatFailure) {
  // Some Windows hosts terminate their direct stdio child without closing
  // the inherited stdin pipe. Exit when our own launcher has gone away.
  const parent = Number(process.env.HUIYU_MCP_PARENT_PID)
  if (process.platform === 'win32' && parent === process.ppid && parent > 0) {
    setInterval(() => {
      try { process.kill(parent, 0) }
      catch (error) { if (error.code === 'ESRCH') process.exit(0) }
    }, 1000).unref()
  }
  let framed = false
  const send = msg => {
    const body = JSON.stringify(msg)
    process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}` : `${body}\n`)
  }
  const handleMessage = async msg => {
    if (!msg || typeof msg !== 'object') return
    const { id, method, params } = msg
    const hasId = id !== undefined && id !== null
    try {
      if (method === 'initialize') {
        return hasId && send({
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'cli-anything-huiyu', version: CLI_VERSION },
          },
        })
      }
      if (method === 'notifications/initialized') return
      if (method === 'ping') return hasId && send({ jsonrpc: '2.0', id, result: {} })
      if (method === 'tools/list') return hasId && send({ jsonrpc: '2.0', id, result: { tools: visibleMcpTools() } })
      if (method === 'tools/call') {
        const name = params?.name
        const toolArgs = params?.arguments ?? {}
        try {
          const payload = normalizeToolCall(name, toolArgs)
          const receipt = await dispatch(payload, { mcp: true })
          const cleanReceipt = toolTextReceipt(receipt, payload.action)
          const content = [{ type: 'text', text: JSON.stringify(cleanReceipt) }]
          if (Array.isArray(receipt?.__mcpImages)) {
            for (const { data, mimeType } of receipt.__mcpImages) content.push({ type: 'image', data, mimeType })
          }
          return hasId && send({
            jsonrpc: '2.0', id,
            result: {
              content, structuredContent: cleanReceipt, isError: receipt?.ok === false,
            },
          })
        } catch (err) {
          const issue = formatFailure(err, err.command ?? name)
          return hasId && send({
            jsonrpc: '2.0', id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(issue) }],
              structuredContent: issue,
              isError: true,
            },
          })
        }
      }
      if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    } catch (err) {
      if (hasId) send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } })
    }
  }

  let buf = Buffer.alloc(0)
  for await (const chunk of process.stdin) {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3)
      let start = 0
      while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) start++
      if (start > 0) buf = buf.subarray(start)
      if (!buf.length) break
      if (buf[0] === 0x7b) {
        const nl = buf.indexOf(0x0a)
        if (nl < 0) break
        const line = buf.subarray(0, nl).toString('utf8').trim()
        buf = buf.subarray(nl + 1)
        if (!line) continue
        try { await handleMessage(JSON.parse(line)) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
      } else {
        const sep = buf.indexOf('\r\n\r\n')
        if (sep < 0) break
        const header = buf.subarray(0, sep).toString('ascii')
        const m = /content-length:\s*(\d+)/i.exec(header)
        if (!m) { buf = buf.subarray(sep + 4); continue }
        const len = Number(m[1])
        if (buf.length < sep + 4 + len) break
        framed = true
        const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8')
        buf = buf.subarray(sep + 4 + len)
        try { await handleMessage(JSON.parse(body)) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
      }
    }
  }
  const tail = buf.toString('utf8').replace(/^\uFEFF/, '').trim()
  if (tail.startsWith('{')) {
    try { await handleMessage(JSON.parse(tail)) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
  }
}
