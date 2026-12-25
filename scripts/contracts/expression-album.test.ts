import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { context, defaultRecipe, hash, Fault, type Call, type Row } from '../workflow/expression-album/plan.ts'
import { execute } from '../workflow/expression-album/run.ts'
import { Journal } from '../workflow/expression-album/journal.ts'
import { dispatch } from '../workflow/expression-album/mcp.ts'

// Response shapes from Muse's models, jobs/preview, batches, voice/status + synthesize,
// and the native CLI's verified save. No real host, credential, GPU or voice reference.
function fixture(t: TestContext) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'huiyu-album-contract-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const env={HUIYU_WORKFLOW_HOME:tmp,HUIYU_CLI_TOKEN:'1'.repeat(64)}
  const c=context('contract',env), calls:string[]=[]
  const r=defaultRecipe, lora={id:'fixture-lora',character:r.character,available:true,compatibleModels:[r.modelId]}
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const wav=Buffer.alloc(46); wav.write('RIFF');wav.writeUInt32LE(38,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(48000,24);wav.writeUInt32LE(96000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(2,40)
  const server=new Set<string>()
  let next=0
  const call:Call=(args,input)=>{
    const action=(args[0]==='draw' && args.includes('--dry-run'))?'preview':args.slice(0,args[0]==='voice'?2:1).join(' ')
    calls.push(action)
    switch(action) {
      case 'models': return {models:[{id:r.modelId,family:'anima',available:true}],loras:[lora],characterDefaultLora:{character:r.character,loraId:lora.id}}
      case 'voice status':return {ok:true,engines:{'irodori-tts':{engineId:'irodori-tts',available:true,voices:{nene:true}}}}
      case 'preview':return { ...JSON.parse(input!),family:'anima',preview:true }
      case 'key':return { requestKey:'fixture-'+(++next)}
      case 'draw':{const key=args.at(-1)!; assert.ok(!server.has(key));server.add(key);return {batchKey:key}}
      case 'wait':if (!server.has(args[1])) throw new Fault('MUSE_BATCH_NOT_FOUND','not found')
        return {batchKey:args[1],items:[{batchKey:args[1],family:'anima',modelId:r.modelId,seed:r.seed,status:'succeeded',resultAvailable:true,resultBytes:png.length,resultSha256:hash(png)}]}
      case 'save':fs.writeFileSync(args[2],png,{flag:'wx'});return {batchKey:args[1],item:1,path:args[2],bytes:png.length,sha256:hash(png)}
      case 'voice say':return {requestKey:args.at(-1),verified:true,engineId:'irodori-tts',mimeType:'audio/wav',voice:r.character,language:'ja',data:wav.toString('base64'),bytes:wav.length,sha256:hash(wav)}
      default: throw new Error('unexpected action '+action)
    }
  }
  const preview=async()=>{const p=await execute(c,r,{},call); assert.ok(p.plan);return p.plan}
  return {c,r,call,calls,env,preview}
}
test('default preview, scope and plan identity: no writes; wrong LoRA, MOSS, changed plan or principal cannot execute', async t=>{
  const {c,r,call,calls,env,preview}=fixture(t)
  const p=await preview()
  assert.deepEqual(calls,['models','voice status','preview','preview']); assert.equal(fs.existsSync(c.dir),false)
  assert.throws(()=>context('contract',{...env,HUIYU_CLI_SCOPE:'room'}),/仅限机主/)
  assert.throws(()=>context('contract',{...env,HUIYU_CLI_URL:'https://example.invalid'}),/本机/)
  await assert.rejects(execute(c,{...r,loraId:'wrong'},{},call),/LoRA/)
  await assert.rejects(execute(c,{...r,expressions:['one']},{},call),/2–4/)
  await assert.rejects(execute(c,{...r,modelId:'moss'},{},call),/Anima/)
  await assert.rejects(execute(c,{...r,seed:7},{approval:p.approval},call),/approval/)
  await assert.rejects(execute(context('contract',{...env,HUIYU_CLI_TOKEN:'2'.repeat(64)}),r,{approval:p.approval},call),/approval/)
  assert.equal(fs.existsSync(c.dir),false)
})
test('two expressions, one Japanese WAV, archive hash checks and no side effects on replay', async t=>{
  const {c,r,call,calls,preview}=fixture(t), plan=await preview(), opts={approval:plan.approval}
  calls.length=0
  const lanes:string[]=[]
  const result=await execute(c,r,opts,call,async s=>{lanes.push(s.to)})
  assert.equal(result.status,'complete'); assert.equal(result.album!.expressions.length,2)
  assert.deepEqual(lanes,['image','image','voice','archive'])
  assert.deepEqual(calls.filter(x=>['draw','wait','save','voice say'].includes(x)),['draw','wait','save','draw','wait','save','voice say'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c.dir,'album.json'),'utf8')),result.album)
  const offline:Call=()=>{throw Error('Completed run must be entirely offline')}
  assert.equal((await execute(c,r,opts,offline)).status,'complete')
  fs.appendFileSync(path.join(c.dir,'expression-1.png'),'changed')
  assert.equal((await execute(c,r,opts,offline)).code,'ARCHIVE_INTEGRITY')
  assert.equal(fs.readFileSync(path.join(c.dir,'expression-1.png')).subarray(-7).toString(),'changed')
})
test('lost submit queries same accepted key; missing receipt does not trigger a new job', async t=>{
  const {c,r,call,calls,preview}=fixture(t), opts={approval:(await preview()).approval}
  const lost:Call=(a,i)=>{const result=call(a,i);if(a[0]==='draw'&&!a.includes('--dry-run')) throw Error('response lost');return result}
  const paused=await execute(c,r,opts,lost)
  assert.equal(paused.code,'SUBMISSION_UNKNOWN')
  const missing:Call=(a,i)=>{if(a[0]==='wait')throw new Fault('MUSE_BATCH_NOT_FOUND','no receipt');return call(a,i)}
  assert.equal((await execute(c,r,opts,missing)).code,'LOOKUP_UNRESOLVED');assert.equal(calls.filter(x=>x==='draw').length,1)
  assert.equal((await execute(c,r,opts,call)).status,'complete');assert.equal(calls.filter(x=>x==='draw').length,2)
})
test('unknown voice submission stops permanently; explicit retry only for verified pre-admission busy',async t=>{
  for (const busy of [false,true]) {
    const {c,r,call,calls,preview}=fixture(t), opts={approval:(await preview()).approval}
    const fail:Call=(a,i)=>{if (a[0]==='voice'&&a[1]==='say') throw busy?new Fault('MUSE_VOICE_BUSY','busy',undefined,429):Error('lost audio'); return call(a,i)}
    assert.equal((await execute(c,r,opts,fail)).code,busy?'VOICE_BUSY':'SUBMISSION_UNKNOWN')
    assert.equal((await execute(c,r,opts,call)).code,busy?'STEP_RETRY_REQUIRED':'SUBMISSION_UNKNOWN')
    assert.equal((await execute(c,r,{...opts,retryStep:'voice'},call)).status,busy?'complete':'paused')
    assert.equal(calls.filter(x=>x==='voice say').length,busy?1:0);assert.equal(calls.filter(x=>x==='draw').length,2)
  }
})
test('concurrent runner blocked; confirmed image failure retries only that step with a fresh ID',async t=>{
  const {c,r,call,calls,preview}=fixture(t), plan=await preview(),opts={approval:plan.approval}
  const lock=new Journal(c.dir,plan)
  try {await assert.rejects(execute(c,r,opts,call),/另一个进程/)} finally {lock.close()}
  const fail:Call=(a,i)=>a[0]==='wait'&&a[1]==='fixture-2'?{batchKey:a[1],items:[{batchKey:a[1],family:'anima',modelId:r.modelId,seed:r.seed,status:'failed'}]}:call(a,i)
  assert.equal((await execute(c,r,opts,fail)).code,'IMAGE_TERMINAL')
  assert.equal((await execute(c,r,opts,call)).code,'STEP_RETRY_REQUIRED')
  const done=await execute(c,r,{...opts,retryStep:'draw-2'},call)
  assert.equal(done.status,'complete');assert.deepEqual(done.album!.expressions.map(s=>s.requestKey),['fixture-1','fixture-3'])
  assert.equal(calls.filter(x=>x==='draw').length,3)
})
test('MCP exposes only the prebound recipe and never dispatches extra path/target arguments',async t=>{
  const {env}=fixture(t)
  const rpc=(params:Row)=>dispatch({jsonrpc:'2.0',id:1,method:'tools/call',params},async a=>({ok:true,status:a.approval?'executed':'preview'}))
  const reply=await rpc({name:'huiyu_expression_album',arguments:{}});assert.ok(reply && 'result' in reply)
  const bad=await rpc({name:'huiyu_expression_album',arguments:{path:'not-allowed'}});assert.ok(bad && 'error' in bad)
  const entry=new URL('../workflow/expression-album.ts',import.meta.url)
  const {fileURLToPath}=await import('node:url')
  const proc=spawnSync(process.execPath,[fileURLToPath(entry),'--mcp','--run','stdio'],{encoding:'utf8',env:{...process.env,HUIYU_CLI_URL:'',HUIYU_CLI_PORT:'',HUIYU_CLI_SCOPE:'',HUIYU_CLI_AGENT:'',...env},input:'{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n'})
  assert.equal(proc.status,0,proc.stderr);assert.equal(JSON.parse(proc.stdout).result.tools[0].name,'huiyu_expression_album')
})
