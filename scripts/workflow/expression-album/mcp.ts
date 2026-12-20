// Optional repository-side MCP tool. Its recipe, destination and identity are bound by
// the owner at server launch; tool calls cannot choose paths, binaries, URLs or secrets.
import { row } from './plan.ts'
export const tool = { name:'huiyu_expression_album',
  description:'预览或执行机主启动时选定的本地表情相册。仅在用户同意该预览后传入 approval；查不清的提交不会重发。',
  inputSchema:{type:'object',additionalProperties:false,properties:{
    approval:{type:'string',pattern:'^[a-f0-9]{64}$',description:'省略仅预览；执行须提供经用户确认的完整计划摘要。'},
    retryStep:{type:'string',pattern:'^(draw-[1-4]|voice)$',description:'仅重试网关已确认失败的一步；必须提供 approval。'}
  }} }
type Runner = (v:{approval?:string,retryStep?:string})=>Promise<unknown>
export async function dispatch(input:unknown, run:Runner) {
  const v=row(input), id=v.id
  if (v.jsonrpc !== '2.0' || typeof v.method !== 'string') return {jsonrpc:'2.0',id:id??null,error:{code:-32600,message:'Invalid request'}}
  if (id === undefined) return null
  const ok=(result:unknown)=>({jsonrpc:'2.0',id,result})
  if (v.method === 'initialize') {
    const requested=row(v.params).protocolVersion
    return ok({protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(String(requested))?requested:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'huiyu-expression-album',version:'1.0.0'}})
  }
  if (v.method === 'ping') return ok({})
  if (v.method === 'tools/list') return ok({tools:[tool]})
  if (v.method !== 'tools/call') return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}
  const p=row(v.params), a=row(p.arguments)
  if (p.name !== tool.name || p.arguments !== undefined && p.arguments !== a || Object.keys(a).some(k=>!Object.hasOwn(tool.inputSchema.properties,k)) || a.approval !== undefined && !(typeof a.approval === 'string' && /^[a-f0-9]{64}$/.test(a.approval)) || a.retryStep !== undefined && !(typeof a.retryStep === 'string' && /^(draw-[1-4]|voice)$/.test(a.retryStep))) return {jsonrpc:'2.0',id,error:{code:-32602,message:'Invalid tool arguments'}}
  let result
  try { result=await run(a) } catch(e) { result={ok:false,code:row(e).code||'WORKFLOW_ERROR',message:e instanceof Error?e.message:String(e)} }
  return ok({content:[{type:'text',text:JSON.stringify(result)}],isError:row(result).ok===false,structuredContent:result})
}
export async function serve(run:Runner) {
  let pending=Buffer.alloc(0)
  const send=(r:unknown)=>process.stdout.write(JSON.stringify(r)+'\n')
  for await (const chunk of process.stdin) {
    const b=Buffer.from(chunk)
    let start=0
    for (let i=0;i<=b.length;i++) if (i===b.length || b[i]===10) {
      if (pending.length+i-start>64*1024) throw new Error('MCP envelope too large')
      pending=Buffer.concat([pending,b.subarray(start,i)])
      if (i===b.length) break
      if (pending.length) {
        let v
        try { v=JSON.parse(pending.toString('utf8')) } catch { send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}}); pending=Buffer.alloc(0); start=i+1; continue }
        const reply=await dispatch(v,run)
        if (reply) send(reply)
      }
      pending=Buffer.alloc(0); start=i+1
    }
  }
}
