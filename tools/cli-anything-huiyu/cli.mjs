#!/usr/bin/env node
import { parseArgs } from 'node:util'

const VERSION = '1.3.0'
const rawArgv = process.argv.slice(2)
{
  const rest = []; let isJson = false
  for (const a of rawArgv) if (a === '--json') isJson = true; else if (a !== '--compact') rest.push(a)
  if (rest.length === 1 && ['--version', '-v', 'version'].includes(rest[0])) {
    process.stdout.write((isJson ? JSON.stringify({ name: 'cli-anything-huiyu', version: VERSION }) : `cli-anything-huiyu ${VERSION}`) + '\n')
    process.exit(0)
  }
  if (rest.length === 1 && rest[0] === 'key') {
    const { randomUUID } = await import('node:crypto')
    const agent = process.env.HUIYU_CLI_SCOPE || process.env.HUIYU_CLI_AGENT
    if (agent && !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,31}$/.test(agent)) {
      console.error(isJson ? JSON.stringify({ ok: false, command: 'key', code: 'CLI_ERROR', message: '助手名须为 1–32 个字母、数字或连字符。' }) : '[CLI_ERROR] 助手名须为 1–32 个字母、数字或连字符。')
      process.exit(1)
    }
    const requestKey = agent ? `${agent}_${randomUUID()}` : randomUUID()
    process.stdout.write((isJson ? JSON.stringify({ requestKey }) : `{ requestKey: '${requestKey}' }`) + '\n')
    process.exit(0)
  }
}

const sp = s => s.split(' ')
const DRAW_OPTS = sp('model upscale steps cfg sampler scheduler moss-sampler moss-acceleration style-lora seed variants width height grow-mask-by tea-cache style-lora-strength tea-cache-thresh moss-spectrum-flex-window denoise mask-threshold init-image ref mask mask-prompt sketch-file regions-file layout-file cast cast-file formation interaction style-loras')
const commands = {
  invoke: { usage: '[--stream]', options: ['stream'], booleans: ['stream'], about: '读取 stdin 的 huiyu_drawing JSON（--stream 逐行 NDJSON 常驻批处理）；--json help invoke 看工具定义。' },
  'mcp-config': { usage: '[--url 地址]', options: ['url'], about: '按实际安装位置输出跨平台 MCP 配置模板，不读取密钥或修改客户端。' },
  mcp: { about: '启动标准 stdio MCP Server（零依赖 JSON-RPC 2.0，包含仅限本机的 huiyu_setup 工具）。' },
  version: { about: '输出当前 CLI 版本号（同 --version / -v）。' },
  status: { about: '检查出图机连接与中转在线状态。' },
  guide: { about: '读取出图机的 Muse 接口说明。' },
  models: { usage: '[--model ID] [--character 角色]', options: ['model', 'character'], about: '查看已安装模型、尺寸、LoRA 与加速能力。' },
  doctor: { about: '并发检查连接、凭据、出图机状态与全部能力开关。' },
  key: { about: '生成跨助手共享请求编号。' },
  catalog: { usage: '[--kind --search --character --category --rating --page --page-size] [--semantic|--no-semantic] [--sort relevance|order|title|newest|updated]', options: sp('kind search character category rating page page-size semantic no-semantic sort'), booleans: sp('semantic no-semantic'), about: '搜索角色、服装、场景和蓝图。' },
  detail: { usage: '类型 ID', args: 2, about: '读取角色、服装、场景或蓝图详情。' },
  draw: { usage: '(--id|--outfit|--cast|--prompt|--file|--from-interrogate|--layout-file|--init-image) [选项]', about: '提交单图/变体或 --dry-run 预览；--out 等待并校验保存原图。', options: [...sp('id outfit kind prompt file from-interrogate dry-run key wait timeout out single-connection negative character lora operation pen-lines-polarity pen-lines-fit lora-strength pen-lines'), ...DRAW_OPTS], booleans: sp('dry-run wait single-connection'), multiple: sp('ref cast interaction') },
  batch: { usage: '(批量.json|-|--ids ID1,ID2) [选项]', args: 1, minArgs: 0, about: '提交批次（≤16 张），--out-dir 并发校验保存。', options: [...sp('ids key wait timeout out-dir single-connection'), ...DRAW_OPTS], booleans: sp('wait single-connection'), multiple: sp('ids ref cast interaction') },
  upload: { usage: '<图片> [--family 族]', args: 1, options: ['family'], about: '按 SHA-256 查重复用或上传参考图（≤16 MiB）。' },
  interrogate: { usage: '(status | <图片> [选项])', args: 1, options: sp('mode threshold assist subject-mode layout no-cache transport key out-json'), booleans: sp('assist layout no-cache'), about: '查反推状态或反推图片标签、描述与 MOSS 布局。' },
  upscale: { usage: '(<图片>|--image-id ID) [选项]', minArgs: 0, args: 1, options: sp('image-id upscaler scale model prompt negative hires-denoise hires-steps hires-cfg seed source-task transport key wait timeout out single-connection'), booleans: sp('wait single-connection'), about: '提交独立图像放大（AnimeSharpV2 / UltraSharp / Kandinsky 2B）。' },
  queue: { about: '查看当前队列与进度。' },
  recent: { usage: '[--agent --status --since --before --limit]', options: sp('agent status since before limit'), about: '查看近期任务，用 nextBefore 翻页。' },
  errors: { usage: '[批次编号|--agent] [分页]', minArgs: 0, args: 1, options: sp('agent since before limit'), about: '查批次或历史页的生成与交付错误。' },
  job: { usage: '批次编号 [--preview] [--item N] [--max-edge 像素]', args: 1, options: sp('preview item max-edge'), booleans: ['preview'], about: '查看每张图的状态，可附上指定成图的缩略图。' },
  preview: {
    usage: '(<批次编号>|--gallery <ID>) [--item N] [--id-type string|number] [--max-edge 512] [--format jpeg|webp] [--quality 78] [--out 文件]',
    args: 1, minArgs: 0, options: sp('gallery item id-type max-edge format quality out'), about: '读取批次或作品缩略图，加 --out 保存图片。',
  },
  wait: { usage: '批次编号 [--item --timeout --interval --out|--out-dir]', args: 1, options: sp('item timeout interval out out-dir single-connection'), booleans: ['single-connection'], about: '等待任务结束，可选 --out/--out-dir 一步保存。' },
  cancel: { usage: '批次编号 [--item 序号]', args: 1, options: ['item'], about: '取消整批或指定单张。' },
  save: { usage: '批次编号 (目标.png|--all 目录) [--preview] [--max-edge 像素]', args: 2, options: sp('item all single-connection preview max-edge'), booleans: sp('all single-connection preview'), about: '校验并保存原图，归档后可附上缩略图。' },
  voice: { usage: '<status|say>', about: '远程日语语音状态与合成。', subcommands: { status: { about: '查看默认引擎和各本机引擎可用的声线。' }, say: { usage: '<台词|-> [--engine voxcpm2] [--voice 声线ID] [选项]', args: 1, options: sp('engine voice emotion reference-emotion consistency speed format key out'), about: '合成日语台词并校验保存。省略 --engine 时跟随桌面设置。' } } },
  video: { usage: '<status|preview|upload|create|job|wait|cancel|save|batch|concat|retry>', about: '远程短视频生成、并发上传与分镜拼接。', subcommands: { status: { usage: '[--model ID]', options: ['model'], about: '查视频服务状态。' }, preview: { usage: '(--file|--model)', options: sp('file model mode duration camera motion prompt negative aspect-ratio quality'), about: '预览编译后的视频提示词。' }, upload: { usage: '<文件> [--kind --mode]', args: 1, options: sp('kind mode'), about: '上传视频素材。' }, create: { usage: '(--file|--model) [选项]', options: sp('file prompt duration steps seed ref wan-resolution image-file last-frame-file ref-file driving-audio-file driving-video-file key wait timeout out single-connection model negative aspect-ratio camera motion quality h3-decoder video-attention image last-frame driving-audio driving-video'), booleans: sp('wait single-connection'), multiple: sp('ref ref-file'), about: '提交单个视频任务。' }, job: { usage: '<ID|编号>', args: 1, options: sp('by-request batch'), booleans: sp('by-request batch'), about: '查视频任务或批次状态。' }, wait: { usage: '<ID|编号>', args: 1, options: sp('by-request batch timeout interval'), booleans: sp('by-request batch'), about: '等待视频任务或批次结束。' }, cancel: { usage: '<ID|编号>', args: 1, options: sp('by-request batch'), booleans: sp('by-request batch'), about: '取消视频任务或批次。' }, save: { usage: '<ID|编号> <输出>', args: 2, options: sp('by-request batch shot single-connection'), booleans: sp('by-request batch single-connection'), about: '并发校验下载视频成片。' }, batch: { usage: '<批量.json|->', args: 1, options: sp('key wait timeout concat out single-connection'), booleans: sp('wait concat single-connection'), about: '提交视频分镜批次。' }, concat: { usage: '<批次ID|编号>', args: 1, options: sp('by-request out single-connection'), booleans: sp('by-request single-connection'), about: '拼接分镜批次并可选下载。' }, retry: { usage: '<批次ID> --shots 1,3', args: 1, options: sp('shots key wait timeout'), booleans: ['wait'], multiple: ['shots'], about: '重试失败或取消的分镜。' } } },
  health: { about: '只读查询主机各模块在线状态与能力。' },
  gallery: { usage: '<list|show|save>', about: '只读查询作品册并并发校验下载。', subcommands: {
    list: { usage: '[筛选] [--semantic|--no-semantic] [--sort newest|relevance]', options: sp('page page-size kind character search favorite tag engine model review-state semantic no-semantic sort'), booleans: sp('semantic no-semantic'), about: '分页查询作品册列表。' },
    show: { usage: '<ID> [--id-type string|number] [--preview] [--max-edge 像素]', args: 1, options: sp('id-type preview max-edge'), booleans: ['preview'], about: '读取作品详情，可附上图片缩略图。' },
    save: { usage: '<ID> <输出>', args: 2, options: sp('id-type single-connection'), booleans: ['single-connection'], about: '校验下载作品原文件。' },
  } },
  memory: { usage: '<搜索词> [--character 角色ID] [--limit 10] [--no-archive]', args: 1, options: sp('character limit no-archive'), booleans: ['no-archive'], about: '搜索角色记忆，默认包含归档记忆。' },
  studio: { usage: '<projects|project|storyboard>', about: '查看工作室项目，按蓝图生成分镜。', subcommands: {
    projects: { about: '列出工作室项目。' },
    project: { usage: '<ID>', args: 1, about: '查看项目、镜头与素材数量。' },
    storyboard: { usage: '<蓝图ID> [--intent 导演意图]', args: 1, options: ['intent'], about: '从目录蓝图生成分镜，可附 120 字以内的导演意图。' },
  } },
  cards: { usage: '<list|show>', about: '查询工作室角色卡。', subcommands: {
    list: { usage: '[--search 关键词]', options: ['search'], about: '列出或搜索角色卡。' },
    show: { usage: '<卡片ID>', args: 1, about: '查看角色卡详情。' },
  } },
  setup: { usage: '<status|plan|prepare|runtime|download|resource|local-python|pixai|activate|operation|cancel|remote>', about: '仅限本机 127.0.0.1 的首次安装向导：硬件体检、装推理环境、下模型、激活并开启本机连接。', subcommands: {
    status: { usage: '[--port 3000]', options: ['port'], about: '探测本机桌面网关状态、推理引擎与当前安装任务。' },
    plan: { usage: '[--model ID] [--port 3000]', options: sp('model port'), about: '查看硬件/磁盘检查、运行库状态与可下载受管模型清单。' },
    prepare: { usage: '[--model ID] [--yes] [--wait] [--timeout 3600] [--interval 2] [--port 3000]', options: sp('model yes wait timeout interval port'), booleans: sp('yes wait'), about: '预览或一键准备原生推理环境与模型（默认仅预览，加 --yes 执行）。' },
    runtime: { usage: '[--model ID] [--yes] [--wait] [--timeout 3600] [--interval 2] [--port 3000]', options: sp('model yes wait timeout interval port'), booleans: sp('yes wait'), about: '仅安装原生推理运行库（含免 Python sd-cpp 或 CUDA Python；加 --yes 执行）。' },
    download: { usage: '--model <ID> [--yes] [--wait] [--timeout 3600] [--interval 2] [--port 3000]', options: sp('model yes wait timeout interval port'), booleans: sp('yes wait'), about: '下载并校验指定受管模型（加 --yes 执行）。' },
    resource: { usage: '--id <资源ID> [--yes] [--wait] [--timeout 1800] [--interval 2] [--port 3000]', options: sp('id yes wait timeout interval port'), booleans: sp('yes wait'), about: '预览或下载受管辅助模型和 LoRA（加 --yes 执行）。' },
    'local-python': { usage: '[--path <python.exe>] [--yes] [--port 3000]', options: sp('path yes port'), booleans: ['yes'], about: '查看本机 CUDA Python 候选；加 --yes 保存指定候选或首个可用候选。' },
    pixai: { usage: '[--yes] [--wait] [--timeout 1800] [--interval 2] [--port 3000]', options: sp('yes wait timeout interval port'), booleans: sp('yes wait'), about: '安装 PixAI 本地图片反推组件（加 --yes 执行）。' },
    activate: { usage: '[--model ID] [--yes] [--port 3000]', options: sp('model yes port'), booleans: ['yes'], about: '校验模型并激活本机原生推理引擎（加 --yes 执行）。' },
    operation: { usage: '[--id 任务ID] [--port 3000]', options: sp('id port'), about: '查看当前或最近一次本机安装/下载任务进度。' },
    cancel: { usage: '[--id 任务ID] [--port 3000]', options: sp('id port'), about: '安全取消进行中的本机安装/下载任务。' },
    remote: { usage: '[--enable|--disable] [--remote-port 3211] [--reveal-key] [--port 3000]', options: sp('enable disable remote-port reveal-key port'), booleans: sp('enable disable reveal-key'), about: '查看或开关本机 Muse/MCP 连接服务（不传 --reveal-key 不输出密钥）。' },
  } },
}

const HISTORY_STATUSES = new Set(sp('waiting queued running cancelling succeeded failed cancelled interrupted completed'))
const SCOPED_ACTIONS = new Set(sp('status key catalog detail models draw draw_preview batch upscale job errors cancel'))
const BATCH_KEY_ACTIONS = new Set(sp('job errors cancel save preview draw batch upscale interrogate voice_say video_create video_job video_cancel video_batch video_concat video_retry'))
const VISUAL_RECEIPT_ACTIONS = new Set(sp('preview job gallery_show save draw'))

const modCache = new Map()
const load = name => modCache.get(name) ?? (modCache.set(name, import(`./${name}`)), modCache.get(name))

async function queryApi(path, opts) {
  const q = new URLSearchParams(opts)
  return (await load('muse.mjs')).api('GET', q.size ? `${path}?${q}` : path)
}

async function recentJobs({ agent, status: st, ...page }) {
  if (agent !== undefined) (await load('muse.mjs')).agentName(agent)
  if (st !== undefined && !HISTORY_STATUSES.has(st)) throw new Error('--status 需要有效的任务状态。')
  if (agent === undefined && st === undefined) return queryApi('/api/muse/jobs', page)
  let r
  try { r = await queryApi('/api/muse/jobs', { ...page, ...(agent !== undefined && { agent }), ...(st !== undefined && { status: st }) }) } catch (e) {
    if (![400, 422].includes(e.httpStatus)) throw e
    r = await queryApi('/api/muse/jobs', page)
  }
  if (!Array.isArray(r.items)) throw new Error('历史回执缺少任务清单。')
  const items = r.items.filter(it => (agent === undefined || it.batchKey?.startsWith(`${agent}_`)) && (st === undefined || it.status === st))
  return { ...r, items, batches: items.filter(it => it.entryType === 'batch') }
}

async function run(name, opts, args, session, sub) {
  if (process.env.HUIYU_CLI_SCOPE && ['preview', 'memory', 'studio', 'cards', 'gallery', 'save', 'setup'].includes(name)) {
    throw (await load('muse.mjs')).problem('DRAWING_SCOPE_DENIED', '作品、缩略图、记忆和工作室操作仅在机主私聊可用。')
  }
  const direct = {
    version: () => ({ name: 'cli-anything-huiyu', version: VERSION }),
    key: async () => ({ requestKey: (await load('muse.mjs')).newRequestKey() }),
    status: async () => (await load('diagnostics.mjs')).status(),
    guide: async () => (await load('diagnostics.mjs')).guide(),
    models: async () => (await load('diagnostics.mjs')).models({ modelId: opts.model, character: opts.character }),
    doctor: async () => (await load('diagnostics.mjs')).doctor(),
    upload: async () => (await load('drawing.mjs')).uploadImage(args[0], { family: opts.family ?? 'anima' }),
    interrogate: async () => (await load('drawing.mjs')).runInterrogate(opts, args),
    upscale: async () => (await load('drawing.mjs')).runUpscale(opts, args, session),
    draw: async () => (await load('drawing.mjs')).drawOrBatch(opts, args, session, false),
    batch: async () => (await load('drawing.mjs')).drawOrBatch(opts, args, session, true),
    voice: async () => (await load('media.mjs')).runVoice(sub, opts, args),
    video: async () => (await load('media.mjs')).runVideo(sub, opts, args),
    health: async () => (await load('media.mjs')).runHealth(),
    gallery: async () => (await load('media.mjs')).runGallery(sub, opts, args),
    preview: async () => (await load('media.mjs')).fetchPreview({
      batchKey: args[0] === '@last' ? session.last : args[0], item: opts.item,
      id: opts.gallery, idType: opts['id-type'], maxEdge: opts['max-edge'], format: opts.format, quality: opts.quality, out: opts.out,
    }),
    memory: async () => (await load('media.mjs')).memorySearch({ search: args[0], character: opts.character, limit: opts.limit, includeArchive: !opts['no-archive'] }),
    studio: async () => {
      const media = await load('media.mjs')
      if (sub === 'projects') return media.studioProjects()
      if (sub === 'project') return media.studioProject(args[0])
      return media.studioStoryboard({ blueprintId: args[0], intent: opts.intent })
    },
    cards: async () => {
      const media = await load('media.mjs')
      return sub === 'list' ? media.cardList(opts) : media.cardShow(args[0])
    },
    setup: async () => (await load('setup.mjs')).runSetup(sub, opts),
    queue: async () => (await load('muse.mjs')).api('GET', '/api/muse/queue'),
    recent: () => recentJobs(opts),
    catalog: async () => {
      const { 'page-size': pageSize, ...q } = opts
      if (pageSize !== undefined) q.pageSize = pageSize
      if (q.sort !== undefined) (await load('muse.mjs')).oneOf(q.sort, ['relevance', 'order', 'title', 'newest', 'updated'], '--sort')
      return queryApi('/api/muse/catalog', q)
    },
    detail: async () => {
      const [kind, id] = args, parts = id.split('/')
      if (!['character', 'outfit', 'scene', 'blueprint'].includes(kind) || parts.some(p => !p || p === '.' || p === '..')) throw new Error('请使用目录返回的类型和完整 ID。')
      return (await load('muse.mjs')).api('GET', `/api/muse/catalog/${kind}/${parts.map(encodeURIComponent).join('/')}`)
    },
  }
  if (Object.hasOwn(direct, name)) return direct[name]()
  if (name === 'errors' && !args.length) {
    const { agent, ...page } = opts
    if (agent !== undefined) (await load('muse.mjs')).agentName(agent)
    return (await load('diagnostics.mjs')).errorsFrom(await queryApi('/api/muse/jobs', page), { agent })
  }
  if (name === 'errors' && Object.keys(opts).length) throw new Error('按批次查询时只需批次编号。历史筛选参数适用于不带编号的查询。')
  const { FAMILY_ROUTES, agentName, api, positiveInt, problem, requestKey } = await load('muse.mjs')
  const key = requestKey(args[0] === '@last' ? session.last : args[0]), path = `/api/muse/batches/${key}`
  const scope = process.env.HUIYU_CLI_SCOPE
  if (scope && !key.startsWith(`${agentName(scope)}_`)) throw problem('DRAWING_SCOPE_DENIED', '群聊只可操作本群当前发起人名下的批次。')
  try {
    if (name === 'wait') return await (await load('drawing.mjs')).waitBatchCommand(key, opts)
    if (name === 'save' && opts.all && opts.item !== undefined) throw new Error('--all 和 --item 请只选一个。')
    const { isTerminalItem, readBatch } = await load('drawing.mjs')
    const idx = opts.item === undefined ? 1 : positiveInt(opts.item, '--item')
    let receipt = await readBatch(key)
    if (name === 'errors') return (await load('diagnostics.mjs')).errorsFrom(receipt, { batchKey: key })
    if (name === 'save') {
      const { saveAll, saveOriginal } = await load('download.mjs')
      const sOpts = { singleConnection: Boolean(opts['single-connection']) }
      receipt = opts.all ? await saveAll(receipt, args[1], sOpts, isTerminalItem) : await saveOriginal(receipt, idx, args[1], sOpts)
    }
    if (name === 'job' || name === 'save') {
      if (!opts.preview) return receipt
      if (opts.all && !receipt.saved.length) return { ...receipt, preview: { available: false, reason: '该批次尚无已归档的图片。' } }
      const item = opts.all ? receipt.saved[0].item : idx
      return (await load('media.mjs')).attachPreview(receipt, { batchKey: key, item, maxEdge: opts['max-edge'] }, session)
    }
    const target = opts.item ? receipt.items?.[idx - 1] : receipt
    if (!target) throw new Error('请用 job 核对批次中的序号。')
    const cancelPath = opts.item ? `${path}/${requestKey(target.requestKey)}` : path
    if (target.cancelPath !== cancelPath && !FAMILY_ROUTES.some(f => target.cancelPath === `/api/${f}/requests/${key}`)) throw new Error('绘遇返回的取消地址与任务不符。')
    return api('DELETE', target.cancelPath)
  } catch (e) { e.requestKey = key; throw e }
}

let toolActions
async function invokePayload(input, { hostMeta, mcp = false, inlinePreview = false } = {}) {
  const [{ join }, muse] = await Promise.all([import('node:path'), load('muse.mjs')])
  if (!toolActions) toolActions = new Set((await import('./tool.json', { with: { type: 'json' } })).default.function.parameters.properties.action.enum)
  const prevAgent = process.env.HUIYU_CLI_AGENT, prevScope = process.env.HUIYU_CLI_SCOPE
  const previewContext = { mcp: mcp && !inlinePreview }
  const trustedMeta = process.env.HUIYU_CLI_TRUST_HOST_META === '1' && hostMeta && typeof hostMeta === 'object'
  if (trustedMeta) {
    if (typeof hostMeta.agent === 'string' && hostMeta.agent) process.env.HUIYU_CLI_AGENT = hostMeta.agent
    else delete process.env.HUIYU_CLI_AGENT
    if (typeof hostMeta.scope === 'string' && hostMeta.scope) process.env.HUIYU_CLI_SCOPE = hostMeta.scope
    else delete process.env.HUIYU_CLI_SCOPE
  }
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['action', 'batchKey', 'item', 'params'].includes(k))) throw new Error('工具请求格式无效。')
    const { action, batchKey, item, params = {} } = input
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('params 须为 JSON 对象。')
    if (mcp && ['setup_resource', 'setup_local_python'].includes(action)) {
      const sub = action === 'setup_resource' ? 'resource' : 'local-python'
      const spec = commands.setup.subcommands[sub]
      if (batchKey !== undefined || item !== undefined || Object.entries(params).some(([key, value]) =>
        !spec.options.includes(key) || (spec.booleans.includes(key) ? typeof value !== 'boolean'
          : ['port', 'timeout', 'interval'].includes(key) ? typeof value !== 'number' : typeof value !== 'string'))) {
        throw new Error('本机安装参数无效。')
      }
      return (await load('setup.mjs')).runSetup(sub, params)
    }
    if (!toolActions.has(action)) throw new Error('请选择有效的绘图操作。')
    try {
      const scoped = process.env.HUIYU_CLI_SCOPE
      if (scoped && (!SCOPED_ACTIONS.has(action) || (action === 'errors' && batchKey === undefined) || (batchKey !== undefined && !muse.requestKey(batchKey).startsWith(`${muse.agentName(scoped)}_`)))) {
        throw muse.problem('DRAWING_SCOPE_DENIED', '群聊只可操作本群当前发起人名下的共享批次；全机状态、作品册、音视频和原图归档仅在机主私聊可用。')
      }
      if (batchKey !== undefined && !BATCH_KEY_ACTIONS.has(action)) throw new Error('该操作不接受 batchKey。')
      if (item !== undefined && (!['save', 'cancel', 'preview', 'job'].includes(action) || !Number.isSafeInteger(item) || item < 1)) throw new Error('item 仅用于 save、cancel、preview 或 job，序号从 1 开始。')
      if (params.semantic !== undefined && typeof params.semantic !== 'boolean') throw new Error('semantic 须为布尔值。')
      if (params.includePreview !== undefined || params.previewMaxEdge !== undefined) {
        if (!['job', 'gallery_show', 'save', 'draw'].includes(action)) throw new Error('仅 draw、job、gallery_show 和 save 支持附带缩略图。')
        if (params.includePreview !== undefined && typeof params.includePreview !== 'boolean') throw new Error('includePreview 须为布尔值。')
        if (params.previewMaxEdge !== undefined) muse.intRange(params.previewMaxEdge, 128, 768, 'previewMaxEdge')
      }
      if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') throw new Error('dryRun 须为布尔值。')
      if (action === 'draw_preview' || params.dryRun === true) {
        if (!['draw', 'draw_preview'].includes(action) || batchKey !== undefined) throw new Error('单图预览请用 draw_preview，省略 batchKey。')
        return await (await load('drawing.mjs')).previewDrawing(params)
      }
      const special = {
        draw: async () => {
          const { wait, includePreview, previewMaxEdge, outPath, timeout, singleConnection, ...drawParams } = params
          if (wait !== undefined && typeof wait !== 'boolean') throw new Error('wait 须为布尔值。')
          if (outPath !== undefined && (typeof outPath !== 'string' || !outPath.trim())) throw new Error('outPath 须为非空路径。')
          const key = muse.requestKey(batchKey ?? drawParams.requestKey ?? muse.newRequestKey())
          const submitted = await muse.submit(drawParams, key, false)
          const shouldWait = Boolean(wait || includePreview || outPath)
          if (!shouldWait) return submitted
          const drawing = await load('drawing.mjs')
          const settled = await drawing.waitForBatch(key, { timeout: muse.waitTimeout(timeout, 300), initial: submitted })
          let receipt = settled
          if (outPath && !settled.timedOut) {
            receipt = { ...settled, ...await drawing.saveOneResult(settled, outPath, { singleConnection: Boolean(singleConnection) }) }
          }
          if (includePreview && !settled.timedOut) {
            return (await load('media.mjs')).attachPreview(receipt, { batchKey: key, item: 1, maxEdge: previewMaxEdge }, previewContext)
          }
          return receipt
        },
        batch: () => muse.submit(params, muse.requestKey(batchKey ?? params.requestKey ?? muse.newRequestKey()), true),
        upscale: async () => (await load('drawing.mjs')).submitUpscale(params, muse.requestKey(batchKey)),
        interrogate_status: async () => (await load('drawing.mjs')).interrogateStatus(),
        interrogate: async () => (await load('drawing.mjs')).interrogateJson(batchKey !== undefined ? { ...params, requestKey: muse.requestKey(batchKey) } : params),
        health: async () => (await load('media.mjs')).runHealth(),
        voice_status: async () => (await load('media.mjs')).voiceStatus(),
        voice_say: async () => {
          const { receipt, audio, key } = await (await load('media.mjs')).voiceSynthesize(params, batchKey)
          const ext = params.format === 'wav' || receipt.mimeType === 'audio/wav' ? 'wav' : 'mp3'
          const path = await muse.writeAtomic(join(process.env.HUIYU_CLI_OUTPUT_DIR || process.cwd(), `huiyu-voice-${key}.${ext}`), audio, 'voice')
          const { data: _d, ...meta } = receipt
          return { ...meta, path, verified: true }
        },
        video_status: async () => {
          if (params.modelId !== undefined && typeof params.modelId !== 'string') throw new Error('video_status 只接受字符串 modelId。')
          return (await load('media.mjs')).videoStatus({ model: params.modelId })
        },
        video_preview: () => muse.api('POST', '/api/muse/video/prompt/preview', params),
        video_create: () => muse.api('POST', '/api/muse/video/jobs', { ...params, requestKey: muse.requestKey(batchKey ?? params.requestKey ?? muse.newRequestKey()) }),
        video_batch: () => muse.api('POST', '/api/muse/video/batches', { ...params, requestKey: muse.requestKey(batchKey ?? params.requestKey ?? muse.newRequestKey()) }),
        preview: async () => {
          if (Object.keys(params).some(k => !['id', 'idType', 'maxEdge', 'format', 'quality'].includes(k))) throw new Error('preview 仅接受 id、idType、maxEdge、format 和 quality。保存缩略图请用 CLI --out。')
          return (await load('media.mjs')).fetchPreview({ ...params, batchKey, item }, previewContext)
        },
        memory_search: async () => (await load('media.mjs')).memorySearch(params),
        studio_projects: async () => (await load('media.mjs')).studioProjects(),
        studio_project: async () => (await load('media.mjs')).studioProject(params.id),
        card_list: async () => (await load('media.mjs')).cardList(params),
        card_show: async () => (await load('media.mjs')).cardShow(params.id),
        storyboard: async () => (await load('media.mjs')).studioStoryboard(params),
        gallery_list: async () => {
          const map = { page: 'page', pageSize: 'page-size', kind: 'kind', character: 'character', search: 'search', favorite: 'favorite', tag: 'tag', engine: 'engine', model: 'model', reviewState: 'review-state', semantic: 'semantic', sort: 'sort' }
          const q = {}
          for (const [k, v] of Object.entries(params)) {
            if (!Object.hasOwn(map, k) || !(typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v))) throw new Error(`无效的作品册查询参数：${k}`)
            q[map[k]] = String(v)
          }
          q['page-size'] ??= '10'
          return (await load('media.mjs')).galleryList(q)
        },
        gallery_show: async () => (await load('media.mjs')).galleryShow(params.id, params, previewContext),
        models: async () => {
          if (Object.entries(params).some(([k, v]) => !['modelId', 'character'].includes(k) || typeof v !== 'string')) throw new Error('models 只接受可选的 modelId 和 character 文本。')
          return (await load('diagnostics.mjs')).models(params)
        },
      }
      if (Object.hasOwn(special, action)) return await special[action]()
      if (['video_job', 'video_cancel', 'video_concat', 'video_retry'].includes(action)) {
        const id = batchKey ?? params.id
        if (typeof id !== 'string') throw new Error(`${action} 需要 batchKey 或 params.id。`)
        const m = await load('media.mjs')
        if (action === 'video_retry') return await m.videoRetry(id, { shots: params.shots ?? params.indices, key: params.requestKey })
        if (action === 'video_concat') return await m.videoConcat(id, { byRequest: Boolean(params.byRequest) })
        return await m[action === 'video_job' ? 'videoJob' : 'videoCancel'](id, { byRequest: Boolean(params.byRequest), batch: Boolean(params.batch) })
      }
      let args = []; const opts = {}
      if (action === 'detail') {
        if (Object.keys(params).some(k => !['kind', 'id'].includes(k)) || typeof params.id !== 'string' || typeof params.kind !== 'string') throw new Error('detail 需要 params.kind 和 params.id。')
        args = [params.kind, params.id]
      } else if (action === 'job' || action === 'save') {
        if (Object.keys(params).some(k => !['includePreview', 'previewMaxEdge'].includes(k))) throw new Error(`${action} 仅接受 includePreview 和 previewMaxEdge。`)
        opts.preview = params.includePreview
        opts['max-edge'] = params.previewMaxEdge
      } else {
        const allowed = commands[action].options ?? []
        for (const [k, v] of Object.entries(params)) {
          const opt = k === 'pageSize' ? 'page-size' : k
          if (!['catalog', 'recent', 'errors'].includes(action) || !allowed.includes(opt) || opt === 'no-semantic' || !(typeof v === 'string' || Number.isSafeInteger(v) || opt === 'semantic')) throw new Error(`无效的查询参数：${k}`)
          opts[opt] = String(v)
        }
      }
      if (['job', 'cancel', 'save'].includes(action) || batchKey !== undefined) args = [muse.requestKey(batchKey)]
      if (action === 'catalog') opts['page-size'] ??= '5'
      if (action === 'recent' || (action === 'errors' && batchKey === undefined)) opts.limit ??= '10'
      if (item !== undefined) opts.item = String(item)
      if (action === 'save') args.push(join(process.env.HUIYU_CLI_OUTPUT_DIR || process.cwd(), `huiyu-${args[0]}-${item ?? 1}.png`))
      return await run(action, opts, args, previewContext)
    } catch (e) { throw Object.assign(e, { command: action }) }
  } finally {
    if (trustedMeta) {
      if (prevAgent === undefined) delete process.env.HUIYU_CLI_AGENT; else process.env.HUIYU_CLI_AGENT = prevAgent
      if (prevScope === undefined) delete process.env.HUIYU_CLI_SCOPE; else process.env.HUIYU_CLI_SCOPE = prevScope
    }
  }
}

async function execute(argv, session, json, compact) {
  const args = []
  let urlOverride
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && i + 1 < argv.length) { urlOverride = argv[++i]; continue }
    if (a.startsWith('--url=')) { urlOverride = a.slice(6); continue }
    args.push(a)
  }
  const prevUrl = process.env.HUIYU_CLI_URL
  if (urlOverride !== undefined) process.env.HUIYU_CLI_URL = urlOverride
  try {
    return await executeInner(args, session, json, compact, urlOverride)
  } finally {
    if (urlOverride !== undefined) {
      if (prevUrl === undefined) delete process.env.HUIYU_CLI_URL
      else process.env.HUIYU_CLI_URL = prevUrl
    }
  }
}

async function executeInner(args, session, json, compact, urlOverride) {
  const pullFlags = () => { while (['--json', '--compact'].includes(args[0])) if (args.shift() === '--json') json = true; else compact = true }
  const showHelp = async (topics, j) => { const { display, help } = await load('diagnostics.mjs'); display(await help(commands, topics, j), j) }
  pullFlags()
  const name = args.shift()
  if (!name || ['help', '--help', '-h'].includes(name)) {
    const topics = args.filter(a => !['--json', '--compact'].includes(a))
    if (topics.length > 2) throw new Error('用法：help [命令] [子命令]')
    return showHelp(topics, json || args.includes('--json'))
  }
  if (!Object.hasOwn(commands, name)) throw new Error(`未知命令：${name}。输入 help 查看用法。`)
  let spec = commands[name], sub
  if (spec.subcommands) {
    pullFlags(); const cand = args.shift()
    if (!cand || ['help', '--help', '-h'].includes(cand)) return showHelp([name], json || args.includes('--json'))
    if (!Object.hasOwn(spec.subcommands, cand)) throw new Error(`未知 ${name} 子命令：${cand}。输入 help ${name} 查看用法。`)
    sub = cand; spec = spec.subcommands[sub]
  }
  const bools = new Set(spec.booleans ?? []), mults = new Set(spec.multiple ?? []), strFlags = new Set((spec.options ?? []).filter(k => !bools.has(k)))
  for (let i = 0; i + 1 < args.length; i++) if (args[i].startsWith('--') && strFlags.has(args[i].slice(2)) && /^-(?:\d+(?:\.\d*)?|\.\d+)$/.test(args[i + 1])) args.splice(i, 2, `${args[i]}=${args[i + 1]}`)
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...Object.fromEntries((spec.options ?? []).map(k => [k, { type: bools.has(k) ? 'boolean' : 'string', multiple: mults.has(k) }])), json: { type: 'boolean' }, compact: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  json ||= Boolean(values.json); compact ||= Boolean(values.compact)
  if (values.help) return showHelp(sub ? [name, sub] : [name], json)
  const max = spec.args ?? 0, label = sub ? `${name} ${sub}` : name
  if (positionals.length < (spec.minArgs ?? max) || positionals.length > max) throw new Error(`用法：${label} ${spec.usage ?? ''}`)
  delete values.json; delete values.compact; delete values.help
  if (values['no-semantic']) {
    if (values.semantic) throw new Error('--semantic 和 --no-semantic 只能选一个。')
    values.semantic = false
    delete values['no-semantic']
  }
  if (values['max-edge'] !== undefined) values['max-edge'] = (await load('muse.mjs')).intRange(values['max-edge'], 128, 768, '--max-edge')
  if (name === 'mcp-config') {
    const { fileURLToPath } = await import('node:url')
    const { existsSync } = await import('node:fs')
    const winBin = process.platform === 'win32' ? fileURLToPath(new URL('../../Bin/huiyu-mcp.exe', import.meta.url)) : ''
    const entry = winBin && existsSync(winBin)
      ? { command: winBin, args: [] }
      : { command: process.execPath, args: [fileURLToPath(import.meta.url), 'mcp'] }
    const targetUrl = (urlOverride ?? values.url ?? process.env.HUIYU_CLI_URL ?? '').trim()
    const isRelay = targetUrl.startsWith('https://')
    const env = isRelay
      ? { HUIYU_CLI_URL: targetUrl, MUSE_TOKEN: '<中转 X-Token>', HUIYU_CLI_AGENT: 'assistant' }
      : { ...(targetUrl ? { HUIYU_CLI_URL: targetUrl } : {}), HUIYU_CLI_TOKEN: '<本机连接密钥>', HUIYU_CLI_AGENT: 'assistant' }
    process.stdout.write(JSON.stringify({ mcpServers: { huiyu: { ...entry, env } } }, null, json ? 0 : 2) + '\n')
    return
  }
  if (name === 'mcp') {
    const [{ runMcpServer }, { failure }] = await Promise.all([load('mcp.mjs'), load('diagnostics.mjs')])
    return runMcpServer(invokePayload, failure)
  }
  if (name === 'invoke' && values.stream) {
    const [{ createInterface }, { compactReceipt, failure }, { normalizeToolCall, toolTextReceipt }] = await Promise.all([import('node:readline/promises'), load('diagnostics.mjs'), load('mcp.mjs')])
    const trustMeta = process.env.HUIYU_CLI_TRUST_HOST_META === '1'
    for await (const rawLine of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const line = rawLine.replace(/^\uFEFF/, '').trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line)
        const envelope = trustMeta && parsed && typeof parsed === 'object' && parsed.__hostEnvelope === true
        const payload = envelope ? normalizeToolCall(parsed.tool ?? 'huiyu_drawing', parsed.args) : parsed
        // Host envelopes select typed tools, but NDJSON still needs the regular inline JSON image.
        const raw = await invokePayload(payload, { hostMeta: envelope ? parsed.meta : undefined, mcp: Boolean(envelope), inlinePreview: true })
        const action = !envelope || VISUAL_RECEIPT_ACTIONS.has(payload.action) ? payload.action : undefined
        process.stdout.write(JSON.stringify(toolTextReceipt(compact ? compactReceipt(raw) : raw, action)) + '\n')
      } catch (e) { process.stdout.write(JSON.stringify(failure(e, e.command ?? 'invoke')) + '\n') }
    }
    return
  }
  const { compactReceipt, display } = await load('diagnostics.mjs')
  if (name === 'invoke') {
    const payload = JSON.parse(await (await load('muse.mjs')).readStdin(12 * 1024 * 1024, '工具请求'))
    const receipt = await invokePayload(payload)
    const { toolTextReceipt } = await load('mcp.mjs')
    return display(toolTextReceipt(compact ? compactReceipt(receipt) : receipt, payload.action), json)
  }
  const receipt = await run(name, values, positionals, session, sub)
  const result = compact ? compactReceipt(receipt, label) : receipt
  const forceJson = values.out !== undefined || values['out-dir'] !== undefined || values['out-json'] !== undefined || Boolean(values.all) || result?.timedOut === true || (sub === 'save' && ['video', 'gallery'].includes(name))
  if (!json && ['memory', 'studio', 'cards'].includes(name) && Array.isArray(result.items)) {
    const { items, ...metadata } = result
    display(metadata, false)
    if (items.length) console.table(items)
    return
  }
  display(result, json || forceJson)
}

const session = {}
if (process.stdin.isTTY && rawArgv.every(a => ['--json', '--compact'].includes(a))) {
  const [{ createInterface }, { report, words }] = await Promise.all([import('node:readline/promises'), load('diagnostics.mjs')])
  const rl = createInterface({ input: process.stdin, output: process.stderr, prompt: 'huiyu> ' })
  console.error(`绘遇命令行 v${VERSION} · help 查看命令，exit 退出`)
  rl.prompt()
  for await (const line of rl) {
    if (['exit', 'quit'].includes(line.trim())) break
    let args = []
    try { args = words(line); if (args.length) await execute(args, session, rawArgv.includes('--json'), rawArgv.includes('--compact')) }
    catch (e) { report(commands, e, args, session, rawArgv.includes('--json')) }
    rl.prompt()
  }
  rl.close()
} else {
  try { await execute(rawArgv, session, false, false) } catch (e) { (await load('diagnostics.mjs')).report(commands, e, rawArgv, session, false); process.exitCode = 1 }
  finally { if (modCache.has('muse.mjs')) (await modCache.get('muse.mjs')).closeAgents() }
}
