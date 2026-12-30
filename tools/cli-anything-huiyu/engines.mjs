import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('./engine-manifest.json', import.meta.url), 'utf8'))

export const imageEngines = Object.values(manifest.engines).filter(e => e.kind === 'image')
export const videoEngines = Object.values(manifest.engines).filter(e => e.kind === 'video')
export const parameterMapping = manifest.parameterMapping
const ranges = p => `步数 ${p.steps.min}–${p.steps.max}，CFG ${p.cfg.min}–${p.cfg.max}`
export const imageParameterHelp = `Anima / Krea 2：${ranges(manifest.parameters.anima)}；Qwen / MOSS：${ranges(manifest.parameters.nativeImage)}。固定采样由具体模型决定。`
export const videoParameterHelp = `常用画幅：${Object.values(manifest.parameters.video.legacy.ASPECTS).map(p => p.label).join('、')}；${Object.keys(manifest.parameters.video.legacy.DURATIONS).join('、')} 秒为基础档，其他画幅、时长与步数由已安装模型决定。`

export function describeMcpEngineParameters(tool) {
  const isImage = tool.name === 'huiyu_draw'
  if (!isImage && tool.name !== 'huiyu_media') return tool
  const props = { ...tool.inputSchema.properties }
  for (const key of isImage ? ['steps', 'cfg'] : ['duration', 'aspectRatio', 'steps']) {
    const name = parameterMapping[key].mcp
    props[name] = {
      ...props[name],
      description: [props[name]?.description, isImage ? imageParameterHelp : videoParameterHelp].filter(Boolean).join(' '),
    }
  }
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: props } }
}
