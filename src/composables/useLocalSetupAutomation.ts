import { computed, onMounted, onScopeDispose, onUnmounted, ref, shallowRef, watch, type Ref } from 'vue'
import type { LocalSetupDownloadProgress, LocalSetupModel, LocalSetupResponse, LocalSetupDownloadResult } from '../../types/local-setup'
import type { ControlActionResult } from '../types/api'
import { downloadLocalSetupBatch, localSetupApi } from '@/api/localSetupApi'
import { controlApi } from '../api/controlApi'
import { inferenceSettingsApi } from '../api/inferenceSetupApi'
import { waitLocalSetupOperation } from '../api/localSetupOperation'
import { LOCAL_SETUP_DRAFT_SETTING, clearSetupOperation, readSetupDraft, setupOperationKind, type SetupDraft } from '../storage/inferenceSetupRecovery'

interface DownloadRow {
  model: LocalSetupModel
  phase: LocalSetupDownloadProgress['phase'] | 'queued' | 'ready' | 'failed'
  bytesRead: number
  expectedBytes: number
  source?: string
  bytesPerSecond?: number | null
  message?: string
}

function useLocalSetupBatchDownload(workspace: Ref<string>, onResult: (result: LocalSetupDownloadResult) => void) {
  const rows = shallowRef<DownloadRow[]>([])
  let controller: AbortController | undefined
  const cancel = () => { controller?.abort() }

  async function run(models: LocalSetupModel[], confirmedWorkspace: string) {
    if (!models.length) return
    if (controller || confirmedWorkspace !== workspace.value) throw new Error('AI 工作区或下载状态已改变，请重新检查')
    const request = new AbortController()
    controller = request
    rows.value = models.map(model => ({
      model, phase: 'queued', bytesRead: 0, expectedBytes: model.preparation!.expectedBytes,
    }))
    const update = (id: string, value: Partial<DownloadRow>) => {
      request.signal.throwIfAborted()
      rows.value = rows.value.map(row => row.model.id === id ? { ...row, ...value } : row)
    }
    const manifest = new Map(models.map(model => [model.id, model]))
    try {
      await downloadLocalSetupBatch(models.map(model => model.id), {
        workspacePath: confirmedWorkspace,
        signal: request.signal,
        onProgress(event) {
          if (event.expectedBytes !== manifest.get(event.modelId)?.preparation?.expectedBytes) {
            throw new Error('下载进度与固定清单不一致，请重新检查')
          }
          update(event.modelId, {
            phase: event.phase, bytesRead: event.bytesRead, source: event.source,
            bytesPerSecond: event.bytesPerSecond, message: event.message,
          })
        },
        onResult(event) {
          const model = manifest.get(event.modelId)!
          if (event.path !== model.path || workspace.value !== confirmedWorkspace) {
            throw new Error('下载结果与当前工作区不一致，请重新检查')
          }
          const failed = event.state === 'failed'
          if (!failed && (event.bytes !== model.preparation?.expectedBytes || event.sha256 !== model.preparation.sha256)) {
            throw new Error('下载完整性结果与固定清单不一致，请重新检查')
          }
          update(model.id, {
            phase: failed ? 'failed' : 'ready', bytesRead: event.bytes ?? 0,
            source: undefined, bytesPerSecond: undefined, message: failed ? event.message : undefined,
          })
          onResult(event)
        },
      })
      const failures = rows.value.filter(row => row.phase === 'failed')
      if (failures.length) {
        throw new Error(failures.map(row => `${row.model.label} · ${row.message}`).join('；'))
      }
    } finally {
      controller = undefined
      rows.value = []
    }
  }

  watch(workspace, cancel, { flush: 'sync' })
  onScopeDispose(cancel)
  return { rows, run, cancel }
}
function localChatRecommendation(hardware: import('../../types/local-setup').LocalSetupResponse['hardware']) {
  if (hardware.devices.some(device => /Radeon.*(?:880M|890M)/i.test(device.name)) && (hardware.ramBytes ?? 0) >= 24 * 1024 ** 3) {
    return { modelId: 'chat-qwen-4b', label: '核显轻量 · Qwen3.5 4B', note: 'Vulkan 候选；核显共享系统内存，先使用较短上下文，绘图时释放聊天模型。' }
  }
  const device = hardware.devices.filter(device => device.type === 'cuda').sort((a, b) => (b.vramBytes ?? 0) - (a.vramBytes ?? 0))[0]
  const gib = (device?.vramBytes ?? 0) / 1024 ** 3
  if (gib < 6) return { modelId: '', label: '优先使用 API', note: '显存较少或设备尚未确认，填写服务商密钥即可聊天。' }
  if (gib < 10) return { modelId: 'chat-qwen-4b', label: '轻量 · Qwen3.5 4B', note: '6–8 GB 档候选，优先保留运行余量。' }
  if (gib < 16) return { modelId: 'chat-qwen-9b', label: '平衡 · Qwen3.5 9B', note: '10–12 GB 档候选；绘图时释放聊天模型。' }
  if (gib < 24) return { modelId: 'chat-qwen-27b-iq3', label: '性能 · Qwen3.8 27B IQ3', note: '16 GB 档候选；较紧张时可改选 9B。' }
  return { modelId: 'chat-qwen-27b-q4', label: '高精度 · Qwen3.8 27B Q4', note: '24 GB 及以上候选；实际余量、上下文和速度仍以本机为准。' }
}
import { modelPreparationState, drawingSetupReadiness } from '../utils/localSetupPreparation'
import { useChatStorage } from './chat/useChatStorage'
import { settingsRepository, DRAW_ENGINE_SETTING, STARTER_MODEL_SETTING } from '../storage/settingsRepository'

function parseDriverMajor(version?: string): number | null {
  if (!version) return null
  const match = version.trim().match(/^(\d+)/)
  return match ? Number(match[1]) : null
}

function nvidiaNeedsCu126(devices: LocalSetupResponse['hardware']['devices']): boolean {
  const nvidia = devices.filter(device => /nvidia/i.test(device.name))
  if (!nvidia.length) return false
  const legacyCard = nvidia.every(device => /\b(?:GTX|GT)\s+(?:\d{3}|10\d{2})\b/i.test(device.name))
  const oldDriver = nvidia.some(device => {
    const major = parseDriverMajor(device.driverVersion)
    return major !== null && major < 580
  })
  return legacyCard || oldDriver
}

function suggestedComfy(snapshot: LocalSetupResponse): SetupDraft['environment'] {
  if (snapshot.comfy.installation !== 'missing') return ''
  const nvidia = snapshot.hardware.devices.filter(device => /nvidia/i.test(device.name))
  if (nvidia.length) {
    return nvidiaNeedsCu126(snapshot.hardware.devices) ? 'comfy-cu126' : 'comfy-nvidia'
  }
  if (snapshot.hardware.devices.some(device => /Radeon.*(?:880M|890M)/i.test(device.name))) return 'comfy-amd'
  return ''
}
const suggestedChat = (snapshot: LocalSetupResponse): SetupDraft['llamaEnvironment'] =>
  snapshot.hardware.devices.some(device => /Radeon/i.test(device.name)) ? 'llama-vulkan' : 'llama-cuda'

export function useLocalSetupAutomation(snapshot: Ref<LocalSetupResponse>, blocked: Ref<boolean>, onResult:(result:LocalSetupDownloadResult)=>void, refresh:()=>void, statusConfirmed:Ref<boolean>, onConfigured:()=>void) {
  const draft=readSetupDraft(snapshot.value.workspace.path)
  const savedModel=draft&&snapshot.value.models.some(model=>model.id===draft.modelId&&model.id.startsWith('anima-')&&model.preparation)?draft.modelId:undefined
  const modelId=ref(savedModel??snapshot.value.recommendedModel??snapshot.value.models.find(model=>model.required&&model.id.startsWith('anima-'))?.id??'anima-miaomiao-v1.6'),chatId=ref(draft&&snapshot.value.models.some(model=>model.id===draft.chatId&&model.kind==='chat')?draft.chatId:''), drawing=ref(draft?.drawing??true), loras=ref(draft?.loras??false), reviewed=ref(false)
  const installed=snapshot.value.comfy.managedEnvironment
  // Initialize from verified installation evidence once; later refreshes must preserve the user's choice.
  const environment=ref(installed?.state==='verified'?installed.environment:draft?.environment??suggestedComfy(snapshot.value)),llamaEnvironment=ref(draft?.llamaEnvironment??suggestedChat(snapshot.value))
  const recoveryPending=ref(!!draft?.operation)
  const recoveryNotice=ref('')
  const busy=ref(!!draft?.operation),message=ref(''),error=ref(''),completed=ref(false)
  const engineRestartRequired=ref(false)
  const workProgress=ref<{done:number;total:number}|null>(null)
  const cancelState=ref<'idle'|'pending'|'accepted'|'failed'>('idle'),operationUncertain=ref(false)
  const recommendation=computed(()=>localChatRecommendation(snapshot.value.hardware))
  const imageModels=computed(()=>snapshot.value.models.filter(model=>model.id.startsWith('anima-')&&model.preparation))
  const chatModels=computed(()=>snapshot.value.models.filter(model=>model.kind==='chat'))
  const workspace = computed(() => snapshot.value.workspace.path)
  const hasSelection = computed(() => drawing.value || !!chatId.value)
  const download=useLocalSetupBatchDownload(workspace,onResult)
  const chatStorage=useChatStorage(cause=>{error.value=cause})
  const hasComfy=computed(()=>snapshot.value.comfy.installation==='present')
  const rebuildComfy=ref(false)
  let disposed=false,cancelled=false
  let activeOperation:ControlActionResult|null=null
  let operationWorkspace=''
  let recoveryRequest:'reading'|'retry'|null=null
  let cancelRequest:Promise<void>|null=null
  // Hardware may be unknown until the service is started; absence of a report is not a negative GPU check.
  const unmanagedPortable=computed(()=>hasComfy.value&&snapshot.value.comfy.layout==='portable'&&snapshot.value.comfy.managedEnvironment?.state!=='verified')
  const externalEnvironment=computed(()=>!rebuildComfy.value&&hasComfy.value&&(!['portable','venv'].includes(snapshot.value.comfy.layout)||unmanagedPortable.value))
  const stage=ref<'environment'|'models'|'service'|'validation'|null>(null)
  let restoringDraft=false
  function saveDraft(operation=readSetupDraft(workspace.value)?.operation) {
    const value:SetupDraft={workspace:workspace.value,modelId:modelId.value,chatId:chatId.value,drawing:drawing.value,loras:loras.value,
      environment:environment.value,llamaEnvironment:llamaEnvironment.value,...(operation?{operation}:{})}
    return settingsRepository.set(LOCAL_SETUP_DRAFT_SETTING,disposed?{...(readSetupDraft(workspace.value)??value),...(operation?{operation}:{})}:value)
  }
  watch([modelId,chatId,drawing,loras,environment,llamaEnvironment,rebuildComfy],()=>{reviewed.value=false;completed.value=false;if(!restoringDraft)saveDraft()},{flush:'sync'})
  watch(workspace,()=>{
    recoveryNotice.value=''
    if(!busy.value)error.value=''
    reviewed.value=false;completed.value=false;restoringDraft=true;rebuildComfy.value=false
    const saved=readSetupDraft(workspace.value),value=snapshot.value,receipt=value.comfy.managedEnvironment
    modelId.value=saved&&value.models.some(model=>model.id===saved.modelId&&model.id.startsWith('anima-')&&model.preparation)?saved.modelId:value.recommendedModel??value.models.find(model=>model.required&&model.id.startsWith('anima-'))?.id??'anima-miaomiao-v1.6'
    chatId.value=saved&&value.models.some(model=>model.id===saved.chatId&&model.kind==='chat')?saved.chatId:''
    drawing.value=saved?.drawing??true;loras.value=saved?.loras??false
    environment.value=receipt?.state==='verified'?receipt.environment:saved?.environment??suggestedComfy(value)
    llamaEnvironment.value=saved?.llamaEnvironment??suggestedChat(value);restoringDraft=false
    if(recoveryRequest==='retry'||(!busy.value&&saved?.operation))void recoverOperation()
  },{flush:'sync'})
  const needsComfyPreparation=computed(()=>!externalEnvironment.value&&(rebuildComfy.value||!hasComfy.value))
  const serviceMustStop=computed(()=>drawing.value&&needsComfyPreparation.value&&snapshot.value.comfy.connection==='online')
  const canStartExisting=computed(()=>drawing.value&&!chatId.value&&hasComfy.value&&!rebuildComfy.value&&!externalEnvironment.value&&!serviceMustStop.value)
  const environmentRequired=computed(()=>drawing.value&&needsComfyPreparation.value&&!environment.value)
  function requireModel(id:string):LocalSetupModel {
    const model=snapshot.value.models.find(model=>model.id===id&&model.preparation)
    if(!model) throw new Error('准备清单缺少 '+id+'，请重新检查')
    return model
  }
  const runtimeIds=computed(()=>{
    const ids:string[]=[]
    if(drawing.value&&needsComfyPreparation.value){
      if(environment.value) ids.push('runtime-'+environment.value)
      ids.push('runtime-kjnodes','runtime-anima-teacache')
    }
    if(chatId.value&&!snapshot.value.chat?.runtimePresent){
      ids.push('runtime-'+llamaEnvironment.value)
      if(llamaEnvironment.value==='llama-cuda')ids.push('runtime-llama-cudart')
    }
    return ids
  })
  const weightIds=computed(()=>[
    ...(drawing.value?[modelId.value,'qwen-encoder','qwen-vae']:[]),
    ...(drawing.value&&loras.value?['L_NENE_V21_ANIMA','L_NAT_V21_ANIMA']:[]),
    ...(chatId.value?[chatId.value]:[]),
  ])
  const plan=computed(()=>[...runtimeIds.value,...weightIds.value].map(id=>requireModel(id)))
  const downloadBytes=computed(()=>plan.value.filter(model=>modelPreparationState(model)!=='bytes-match').reduce((sum,model)=>sum+(model.preparation?.expectedBytes??0),0))
  const nvidiaDriverBelow580 = computed(() =>
    snapshot.value.hardware.devices.some(device => {
      if (!/nvidia/i.test(device.name)) return false
      const major = parseDriverMajor(device.driverVersion)
      return major !== null && major < 580
    }),
  )
  const comfyDriverNote = computed(() => {
    if (!drawing.value || !needsComfyPreparation.value || !nvidiaDriverBelow580.value) return ''
    if (environment.value === 'comfy-cu126') {
      return '检测到当前 NVIDIA 驱动低于 580，已自动选用兼容性更好的 CUDA 12.6（cu126）运行包。'
    }
    if (environment.value === 'comfy-nvidia') {
      return '当前 NVIDIA 驱动低于 580，CUDA 12.8 可能无法正常加载；建议改选 CUDA 12.6（cu126）或先升级显卡驱动。'
    }
    return ''
  })
  const estimatedRequiredBytes = computed(() => {
    const headroom =
      (drawing.value && needsComfyPreparation.value ? 8 * 1024 * 1024 * 1024 : 0)
      + (chatId.value && !snapshot.value.chat?.runtimePresent ? 2 * 1024 * 1024 * 1024 : 0)
      + (hasSelection.value ? 512 * 1024 * 1024 : 0)
    return downloadBytes.value + headroom
  })
  const workspaceFreeBytes = computed(() => snapshot.value.workspace.freeBytes ?? null)
  const spaceEnough = computed(() =>
    workspaceFreeBytes.value == null || workspaceFreeBytes.value >= estimatedRequiredBytes.value,
  )
  const ready = computed(() => reviewed.value && !blocked.value && hasSelection.value && spaceEnough.value)
  function enterChatSetup() {
    drawing.value = false
    if (!chatId.value) {
      const candidate = recommendation.value.modelId || chatModels.value[0]?.id || ''
      chatId.value = chatModels.value.some(m => m.id === candidate) ? candidate : (chatModels.value[0]?.id ?? '')
    }
  }
  function checkpoint(){if(disposed||cancelled)throw new Error('准备已停止；已完成文件保留')}
  async function waitOperation(result:ControlActionResult,confirmedWorkspace=workspace.value){
    const id=result.operation?.id
    if(!id)throw new Error('准备操作尚未确认，请重新检查控制室')
    const kind=result.operation?.kind
    operationWorkspace=confirmedWorkspace
    const lateCancellation=cancelled&&!activeOperation&&!recoveryRequest
    activeOperation=result;operationUncertain.value=true
    // A recovered id is already persisted. Re-saving a mounted form here can
    // overwrite a newer selection or another window's draft.
    if(!recoveryRequest&&setupOperationKind(kind)&&confirmedWorkspace===workspace.value){
      if (!await saveDraft({id,kind})) throw new Error('准备操作已开始，恢复编号尚未保存；请先重试保存设置。')
      if(disposed)window.dispatchEvent(new Event('huiyu:setup-operation'))
    }
    if(disposed)checkpoint()
    operationUncertain.value=false
    try{
      // Cancellation can precede the server acknowledgement that gives us an operation ID.
      if(lateCancellation)void cancel()
      await waitLocalSetupOperation(result,{timeoutMs:60*60*1000,onOperation:operation=>{
        if(disposed)checkpoint()
        if(recoveryRequest&&result.operation){
          verifyReceipt(operation,result.operation,confirmedWorkspace)
        }
        workProgress.value=operation?.status==='running'?{done:operation.workDone??0,total:operation.workTotal??0}:null
        if(operation?.id!==id||operation.status==='failed'||operation.status==='completed'){
          activeOperation=null;clearSetupOperation(confirmedWorkspace,id)
        }
      },onMessage:value=>{
        if(disposed)checkpoint()
        message.value=cancelState.value==='accepted'&&activeOperation?'已请求取消，等待当前步骤结束：'+value:value
      }})
      if(cancelled)throw new Error('当前步骤已完成；后续准备已停止，已完成文件保留')
    }catch(cause){
      if(!disposed&&activeOperation){
        operationUncertain.value=true
        throw new Error('当前准备状态尚未确认，请重新检查状态；后台操作可能仍在运行。' + (cause instanceof Error ? cause.message : ''), { cause })
      }
      throw cause
    }finally{
      // A late cancellation receipt must settle before another preparation can start.
      if(!activeOperation)await cancelRequest
    }
  }
  async function checkDrawing(confirmedWorkspace:string,selectedModel:string,externalDrawing=false){
    stage.value='validation'
    message.value='正在检查所选模型、服务连接与工作流节点…'
    const checked=await localSetupApi.getStatus({modelId:selectedModel})
    checkpoint()
    if(blocked.value||checked.workspace.path!==confirmedWorkspace)throw new Error('AI 工作区尚未确认或已改变，请重新检查后继续准备。')
    if(externalDrawing&&checked.comfy.connection!=='online')throw new Error('模型文件已保留。此环境由外部管理，请从原入口启动，再回到绘遇重新检查；不会另装或接管该环境。')
    const readiness=drawingSetupReadiness(checked,selectedModel)
    if(!readiness.complete)throw new Error('绘图准备尚未完成：'+readiness.nextStep)
    const engine=await inferenceSettingsApi.getStatus()
    checkpoint()
    if(engine.environmentOverrides.includes('engine')&&engine.active.engine!=='comfy')throw new Error('启动配置锁定了原生引擎，请在「原生绘图」的高级设置中核对启动配置，再启用 ComfyUI。模型文件已保留。')
    const activated=engine.configured.engine==='comfy'?engine:await inferenceSettingsApi.save({...engine.configured,engine:'comfy'})
    checkpoint()
    engineRestartRequired.value=activated.active.engine!=='comfy'||activated.restartRequired
    const saved = await Promise.all([settingsRepository.set(DRAW_ENGINE_SETTING,'anima'), settingsRepository.set(STARTER_MODEL_SETTING,selectedModel)])
    if (saved.some(ok => !ok)) throw new Error('模型已准备，绘图偏好尚未保存，请重试保存设置。')
    onConfigured()
  }
  function beginRun(){
    recoveryNotice.value=''
    workProgress.value=null;message.value='';stage.value=null
    busy.value=true;cancelled=false;cancelState.value='idle';operationUncertain.value=false;completed.value=false;engineRestartRequired.value=false;error.value=''
  }
  async function startExisting(){
    if(busy.value||!statusConfirmed.value||blocked.value||!canStartExisting.value)return
    beginRun()
    const confirmedWorkspace=workspace.value,selectedModel=modelId.value
    try{
      stage.value='service';message.value='正在启动现有环境，不下载或切换运行包…'
      await waitOperation(await controlApi.serviceAction('comfy','start'),confirmedWorkspace)
      await checkDrawing(confirmedWorkspace,selectedModel)
      completed.value=true;message.value='现有绘图服务已连接，基础检查完成；可生成第一张图片验证实际效果。'
    }catch(cause){if(!disposed)error.value=cause instanceof Error?cause.message:'启动未完成，请重试'}
    finally{if(!disposed){busy.value=!!activeOperation;if(!activeOperation&&!cancelled)refresh()}}
  }
  async function run(){
    if(busy.value||!statusConfirmed.value||environmentRequired.value||serviceMustStop.value||!ready.value||(!drawing.value&&!chatId.value))return
    beginRun()
    const prepareComfy=drawing.value&&needsComfyPreparation.value
    const prepareLlama=!!chatId.value&&!snapshot.value.chat?.runtimePresent,selectedChat=chatId.value,confirmedWorkspace=workspace.value
    const prepareDrawing=drawing.value,selectedModel=modelId.value,externalDrawing=externalEnvironment.value
    const selectedEnvironment=environment.value,selectedLlamaEnvironment=llamaEnvironment.value
    try{
      const runtime=runtimeIds.value.map(requireModel),weights=weightIds.value.map(requireModel)
      stage.value='environment'
      await download.run(runtime,confirmedWorkspace)
      checkpoint()
      if(prepareComfy){
        await waitOperation(await localSetupApi.prepareEnvironment(selectedEnvironment,confirmedWorkspace),confirmedWorkspace)
        rebuildComfy.value=false
      }
      if(prepareLlama)await waitOperation(await localSetupApi.prepareEnvironment(selectedLlamaEnvironment,confirmedWorkspace),confirmedWorkspace)
      stage.value='models'
      await download.run(weights,confirmedWorkspace)
      checkpoint()
      if(prepareDrawing){
        stage.value='service'
        if(!externalDrawing)await waitOperation(await controlApi.serviceAction('comfy','start'),confirmedWorkspace)
        await checkDrawing(confirmedWorkspace,selectedModel,externalDrawing)
      }
      if(selectedChat){
        stage.value='service'
        checkpoint()
        const result=await localSetupApi.startLlama(selectedChat,confirmedWorkspace)
        await waitOperation(result,confirmedWorkspace)
        checkpoint()
        await chatStorage.load()
        checkpoint()
        await chatStorage.setApiSettings({baseUrl:result.baseUrl,model:result.model,apiKey:''})
        checkpoint()
        chatStorage.setProvider('api')
      }
      stage.value='validation'
      checkpoint()
      completed.value=true
      message.value=prepareDrawing
        ? '绘图服务已连接，所选模型与节点检查已完成。前往绘图画室生成第一张图片，确认实际效果。'
        : '聊天环境与文件已准备。进入角色房间发送一条短消息，确认本机实际效果。'
    }catch(cause){
      if(!disposed)error.value=cancelled&&!activeOperation
        ? '准备已停止。已完成的文件保留，重新开始时会尝试续传。'
        : cause instanceof Error?cause.message:'准备未完成，请重试'
    }
    finally{if(!disposed){busy.value=!!activeOperation;if(!activeOperation)refresh()}}
  }
  async function cancel(){
    if(disposed||!busy.value||recoveryPending.value)return
    cancelled=true;download.cancel()
    if(cancelRequest)return cancelRequest
    const operation=activeOperation,id=operation?.operation?.id
    if(!id||operationWorkspace!==workspace.value||cancelState.value==='accepted')return
    cancelState.value='pending'
    cancelRequest=(async()=>{
      try{
        await localSetupApi.cancelEnvironment(id)
        if(!disposed&&activeOperation===operation){cancelState.value='accepted';error.value='';message.value='已请求取消，等待当前步骤结束…'}
      }catch{
        if(!disposed&&activeOperation===operation){cancelState.value='failed';error.value='取消结果尚未确认，后台操作可能仍在运行；请重试取消。'}
      }finally{cancelRequest=null}
    })()
    await cancelRequest
  }
  function verifyReceipt(op:ControlActionResult['operation'],owned:{id:string;kind:string},path:string){
    const latest=readSetupDraft(path)?.operation
    if(!latest&&!activeOperation)return false
    const draftMatches=latest?.id===owned.id&&latest.kind===owned.kind
    const replyMatches=!op||(op.id===owned.id&&op.kind===owned.kind&&(!('workspacePath' in op)||op.workspacePath===path))
    if(workspace.value!==path||!draftMatches||!replyMatches){
      // Do not let a mismatched reply enable cancellation or settle another step.
      activeOperation=null
      recoveryPending.value=true
      throw new Error('准备记录或工作区已变化，请重新核对进度。')
    }
    return true
  }
  async function recoverOperation(){
    if(disposed||recoveryRequest==='reading'||(activeOperation&&recoveryRequest!=='retry'))return
    const confirmedWorkspace=workspace.value
    const owned=readSetupDraft(confirmedWorkspace)?.operation
    if(!activeOperation||operationWorkspace!==confirmedWorkspace||activeOperation.operation?.id!==owned?.id){
      cancelled=false;cancelState.value='idle'
    }
    if(recoveryRequest==='retry'){
      activeOperation=null;operationUncertain.value=false;error.value='';recoveryRequest=null
    }
    if(!owned){recoveryPending.value=false;busy.value=false;return}
    recoveryRequest='reading';recoveryPending.value=true;busy.value=true;operationUncertain.value=false;error.value=''
    recoveryNotice.value=''
    message.value='正在核对上次准备步骤…'
    try{
      const result=await localSetupApi.getOperation(undefined,owned.id)
      // A manual recheck must neither resubmit cancellation nor unlock the
      // form while the previous cancellation acknowledgement is still pending.
      if(cancelRequest)await cancelRequest
      if(disposed||workspace.value!==confirmedWorkspace)return
      const op=result.operation
      const current=verifyReceipt(op,owned,confirmedWorkspace)
      recoveryPending.value=false
      if(!current)return
      if(!op){
        clearSetupOperation(confirmedWorkspace,owned.id)
        recoveryNotice.value='上次步骤已结束或改变，请确认当前检查与清单后继续。'
        return
      }
      stage.value=owned.kind==='prepare-environment'?'environment':'service'
      // Keep observing running and legacy replies, but never turn a complete
      // journal receipt back into an uncertain result by reading it twice.
      if('workspacePath' in op&&Number.isSafeInteger(op.startedAt)&&Number.isSafeInteger(op.finishedAt)
        &&op.startedAt>0&&op.finishedAt>=op.startedAt&&typeof op.message==='string'&&typeof op.error==='string'
        &&(op.status==='completed'||op.status==='failed')){
        clearSetupOperation(confirmedWorkspace,owned.id)
        if(op.status==='failed')throw new Error(op.error||op.message||'上次准备未完成，请重新检查。')
        if(cancelled)throw new Error('当前步骤已完成；后续准备已停止，已完成文件保留')
      }else{
        await waitOperation(result,confirmedWorkspace)
      }
      if(!disposed&&workspace.value===confirmedWorkspace){
        recoveryNotice.value='上次准备步骤已完成。请核对当前清单，确认后再继续。'
      }
    }catch(cause){
      if(!disposed&&workspace.value===confirmedWorkspace){
        operationUncertain.value=recoveryPending.value||!!activeOperation
        error.value=cause instanceof Error?cause.message:'准备状态尚未确认'
      }
    }finally{
      recoveryRequest=operationUncertain.value?'retry':null
      if(!disposed){
        if(workspace.value!==confirmedWorkspace){
          activeOperation=null;recoveryPending.value=false;operationUncertain.value=false;recoveryRequest=null
          void recoverOperation()
        }else{
          busy.value=recoveryPending.value||!!activeOperation
          if(!busy.value)refresh()
        }
      }
    }
  }
  async function retryOperation(){
    if(recoveryRequest==='retry'){await recoverOperation();return}

    if(disposed||!operationUncertain.value||!activeOperation)return
    error.value=''
    try{await waitOperation(activeOperation);message.value='当前步骤已完成，请重新检查后继续准备。'}
    catch(cause){if(!disposed)error.value=cause instanceof Error?cause.message:'准备状态尚未确认'}
    finally{if(!disposed){busy.value=!!activeOperation;if(!busy.value)refresh()}}
  }
  function recoverLateOperation(){if(!busy.value)void recoverOperation()}
  onMounted(()=>{window.addEventListener('huiyu:setup-operation',recoverLateOperation);void recoverOperation()})
  onUnmounted(()=>{disposed=true;download.cancel();window.removeEventListener('huiyu:setup-operation',recoverLateOperation)})
  return {modelId,chatId,drawing,loras,reviewed,environment,llamaEnvironment,rebuildComfy,busy,message,error,completed,engineRestartRequired,workProgress,recommendation,imageModels,chatModels,plan,downloadBytes,estimatedRequiredBytes,workspaceFreeBytes,spaceEnough,comfyDriverNote,enterChatSetup,download,hasSelection,ready,externalEnvironment,canStartExisting,environmentRequired,serviceMustStop,stage,startExisting,run,cancel,cancelState,operationUncertain,recoveryPending,recoveryNotice,retryOperation}
}
