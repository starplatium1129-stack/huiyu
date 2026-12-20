import { setImmediate as yieldTurn } from 'node:timers/promises'
import path from 'node:path'
import { array, check, Fault, hash, parseRecipe, preview, row, type Call, type Context, type Plan } from './plan.ts'
import { existingPlan, Journal, publish, verifyFile, type Media } from './journal.ts'

type Step = {phase:'sending'|'accepted'|'rejected'|'failed'|'audio'|'saved', key:string, media?:Media, data?:string}
type Lane = 'image'|'voice'|'archive'
type Options = {approval?:string, retryStep?:string}
export type YieldHook = (before: {from:Lane|null, to:Lane, step:string}) => Promise<void>
const uncertain = (key:string) => new Fault('SUBMISSION_UNKNOWN','未确认原提交结果；不重复提交。请用原编号核对。',key)
function begin(j:Journal, step:string, call:Call):Step {
  const k = call(['key']).requestKey
  check(typeof k === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(k), 'KEY_INVALID','CLI 未返回有效编号。')
  const s:Step = {phase:'sending',key:k}; j.step(step,s); return s
}
/** Local, authenticated Muse acknowledges this specific rejection before acquiring a synthesis slot. */
function voiceBusy(e:unknown) { return e instanceof Fault && e.code === 'MUSE_VOICE_BUSY' && e.status === 429 }
function isRetry(s:Step | undefined, step:string, retry?:string) {
  if (s?.phase !== 'rejected' && s?.phase !== 'failed') return false
  if (retry !== step) throw new Fault('STEP_RETRY_REQUIRED','已确认失败。显式指定 --retry-step ' + step + ' 仅重试这一步。',s.key)
  return true
}
function draw(j:Journal, c:Context, plan:Plan, i:number, call:Call, retry?:string) {
  const step = 'draw-' + (i+1), file = 'expression-' + (i+1) + '.png'
  let s = j.get<Step>(step)
  if (!s || isRetry(s,step,retry)) {
    // Refresh the gateway's recipe before a new job (but never before looking up a lost receipt).
    const rr = plan.drawings[i]
    const refreshed = call(['draw','--file','-','--dry-run'],JSON.stringify(rr.input))
    check(JSON.stringify(refreshed) === JSON.stringify(rr.compiled),'PLAN_CHANGED','网关编译结果已改变，请重新预览，不发送。')
    s = begin(j,step,call)
    try {
      const r = call(['draw','--file','-','--key',s.key],JSON.stringify(rr.input))
      if (r.batchKey !== s.key) throw uncertain(s.key)
    } catch { throw uncertain(s.key) }
    s.phase='accepted'; j.step(step,s)
  }
  if (s.phase === 'saved' && s.media) { verifyFile(c.dir,s.media); return s.media }
  // sending may already have been accepted; only ever wait/query by the ORIGINAL key.
  let r
  try { r = call(['wait',s.key,'--item','1','--timeout','300']) }
  catch (e) { throw new Fault('LOOKUP_UNRESOLVED','仅查询原批次，未重发：' + (e instanceof Fault ? e.code : 'CLI_FAILED'),s.key) }
  check(r.batchKey === s.key && r.timedOut !== true && array(r.items).length === 1, 'WAIT_INCOMPLETE','任务未结束或回执不完整；使用相同 run 继续：' + s.key)
  const item = row(array(r.items)[0])
  check(item.batchKey === s.key && item.family === 'anima' && item.modelId === plan.recipe.modelId && item.seed === plan.recipe.seed,
    'JOB_MISMATCH','原批次中的样张与请求的引擎、模型、种子不符；不归档。')
  if (['failed','cancelled','interrupted'].includes(String(item.status))) {
    s.phase='failed'; j.step(step,s); throw new Fault('IMAGE_TERMINAL','图像任务已明确终止：' + step,s.key)
  }
  check(item.status === 'succeeded' && item.resultAvailable === true, 'IMAGE_NOT_READY','原图未就绪；不要重新提交：' + s.key)
  const r2 = call(['save',s.key,path.join(c.dir,file),'--item','1'])
  check(r2.batchKey === s.key && r2.item === 1 && r2.bytes === item.resultBytes && typeof r2.bytes === 'number' && r2.sha256 === item.resultSha256 && typeof r2.sha256 === 'string' && path.resolve(String(r2.path)) === path.join(c.dir,file), 'SAVE_MISMATCH','原图归档回执与原任务不符。')
  const media = {file,bytes:r2.bytes,sha256:r2.sha256,requestKey:s.key}
  verifyFile(c.dir,media); j.step(step,{...s,phase:'saved',media}); return media
}
function voice(j:Journal,c:Context,plan:Plan,call:Call,retry?:string) {
  const name='voice', file='voice.wav'
  let s=j.get<Step>(name)
  if (!s || isRetry(s,name,retry)) {
    s=begin(j,name,call)
    let r
    try { r=call(['voice','say','-','--engine','irodori-tts','--voice',plan.voice.voice,'--format','wav','--base64','--key',s.key],plan.voice.text) }
    catch (e) {
      if (voiceBusy(e)) { s.phase='rejected'; j.step(name,s); throw new Fault('VOICE_BUSY','已确认未获语音槽位；可 --retry-step voice。',s.key) }
      throw uncertain(s.key)
    }
    const wav=Buffer.from(typeof r.data === 'string' ? r.data : '', 'base64')
    if (!(r.requestKey === s.key && r.verified === true && r.engineId === 'irodori-tts' && r.voice === plan.voice.voice && r.language === 'ja' && r.mimeType === 'audio/wav' && wav.length >= 12 && wav.length <= 1_400_000 && wav.subarray(0,4).toString() === 'RIFF' && wav.subarray(8,12).toString() === 'WAVE' && r.bytes === wav.length && r.sha256 === hash(wav))) throw uncertain(s.key)
    s={phase:'audio',key:s.key,data:wav.toString('base64'),media:{file,bytes:wav.length,sha256:hash(wav),requestKey:s.key}}
    j.step(name,s) // persist verified response before filesystem publication
  }
  if ((s.phase !== 'saved' && s.phase !== 'audio') || !s.media) throw uncertain(s.key)
  if (s.phase === 'audio') {
    publish(c.dir,file,Buffer.from(s.data || '', 'base64'))
    verifyFile(c.dir,s.media); j.step(name,{key:s.key,phase:'saved',media:s.media})
  } else verifyFile(c.dir,s.media)
  return s.media
}
export async function execute(c:Context, raw:unknown, options:Options, call:Call, yieldLane:YieldHook = async () => { await yieldTurn() }) {
  const recipe=parseRecipe(raw)
  check(!options.retryStep || options.approval && /^(draw-[1-4]|voice)$/.test(options.retryStep),'INVALID_RETRY','重试须获准并明确指定步骤。')
  const saved=existingPlan(c.dir)
  // Reuse an immutable checkpoint even if an engine is now offline. Authenticate the
  // stored plan against the current endpoint, principal, destination, recipe and run.
  let plan
  if (saved) {
    const {approval,...data}=saved
    check(data.version === 1 && data.directory === c.dir && data.run === c.run && data.target === c.endpoint && JSON.stringify(recipe) === JSON.stringify(data.recipe) && hash(JSON.stringify([c.principal,data])) === approval,'RUN_CONFLICT','现有 run 与当前身份、配方或目录不符。')
    plan=saved
  } else plan=preview(c,recipe,call)
  if (options.retryStep?.startsWith('draw-')) check(Number(options.retryStep.slice(5)) <= plan.drawings.length,'INVALID_RETRY','该计划没有此图像步骤。')
  if (options.approval === undefined) return {ok:true,status:'preview',plan}
  check(options.approval === plan.approval,'APPROVAL_MISMATCH','执行需要当前预览的完整 approval。未写入或启动任务。')
  const j=new Journal(c.dir,plan)
  try {
    const images:Media[]=[]
    let from:Lane|null=null
    for (let i=0;i<plan.drawings.length;i++) {
      await yieldLane({from,to:'image',step:'draw-'+(i+1)}); from='image'
      images.push(draw(j,c,plan,i,call,options.retryStep))
    }
    await yieldLane({from,to:'voice',step:'voice'})
    const audio=voice(j,c,plan,call,options.retryStep)
    await yieldLane({from:'voice',to:'archive',step:'album'})
    const album={schemaVersion:1,kind:'huiyu-local-expression-album',run:c.run,character:recipe.character,
      planId:plan.approval, expressions:images.map((item,i)=>({...item,expression:recipe.expressions[i]})), voice:{...audio,language:'ja',engine:'irodori-tts',line:recipe.line}}
    publish(c.dir,'album.json',Buffer.from(JSON.stringify(album,null,2)+'\n'))
    return {ok:true,status:'complete',directory:c.dir,album,receipts:j.history()}
  } catch(e) {
    const f=e instanceof Error?e:new Error(String(e))
    return {ok:false,status:'paused',code:e instanceof Fault?e.code:'STEP_FAILED',message:f.message,requestKey:e instanceof Fault?e.requestKey:undefined,run:c.run,approval:plan.approval,receipts:j.history()}
  } finally { j.close() }
}
