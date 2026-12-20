import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { context, defaultRecipe, nativeCli, check, Fault } from './expression-album/plan.ts'
import { execute } from './expression-album/run.ts'
import { serve } from './expression-album/mcp.ts'

async function main() {
  const {values:v}=parseArgs({options:{run:{type:'string'},recipe:{type:'string'},approve:{type:'string'},'retry-step':{type:'string'},interactive:{type:'boolean'},mcp:{type:'boolean'}}})
  check(typeof v.run === 'string','INVALID_RUN_ID','请指定 --run <可复用的工作流 ID>。')
  const c=context(v.run)
  if (v.recipe) check(fs.statSync(v.recipe).size <= 32*1024,'INVALID_RECIPE','配方超过 32 KiB。')
  const recipe=v.recipe?JSON.parse(fs.readFileSync(v.recipe,'utf8').replace(/^\uFEFF/,'')):defaultRecipe
  const exe=process.env.HUIYU_WORKFLOW_CLI
  check(!exe || path.isAbsolute(exe),'INVALID_CLI','HUIYU_WORKFLOW_CLI 必须是可信原生 CLI 的绝对路径。')
  const call=nativeCli(exe || 'cli-anything-huiyu')
  const run=(opts:{approval?:string,retryStep?:string})=>execute(c,recipe,opts,call)
  if (v.mcp) {
    check(!v.interactive && v.approve === undefined && !v['retry-step'],'INVALID_OPTIONS','MCP 启动仅绑定 --run 和 --recipe，不隐式执行。')
    return serve(run)
  }
  let approval=v.approve
  if (v.interactive) {
    check(process.stdin.isTTY && !approval,'INTERACTIVE_REQUIRED','交互确认需要终端；自动化请使用预览回执的 --approve。')
    const preview=await run({})
    check(preview.plan,'NO_PREVIEW','没有可确认的预览。')
    process.stderr.write(JSON.stringify(preview.plan,null,2)+'\n')
    const terminal=createInterface({input:process.stdin,output:process.stderr})
    try {
      const expected=preview.plan.approval.slice(0,8)
      if ((await terminal.question('将占用本机推理并写入上述目录。确认请输入 '+expected+'：')).trim() !== expected) return {ok:true,status:'cancelled'}
      approval=preview.plan.approval
    } finally { terminal.close() }
  }
  return run({approval,retryStep:v['retry-step']})
}
try {
  const result=await main()
  if (result) { console.log(JSON.stringify(result)); if (!result.ok) process.exitCode=1 }
} catch(e) {
  console.log(JSON.stringify({ok:false,code:e instanceof Fault?e.code:'WORKFLOW_ERROR',message:e instanceof Error?e.message:String(e)})); process.exitCode=1
}
