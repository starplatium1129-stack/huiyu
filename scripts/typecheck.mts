import { spawn } from 'node:child_process'
import { once } from 'node:events'

const npm = process.env.npm_execpath
if (!npm) throw new Error('Run via npm run typecheck')

await Promise.all(['app', 'node', 'browser-tools'].map(async project => {
  const child = spawn(process.execPath, [npm, 'run', 'typecheck:' + project], {
    stdio: 'inherit', windowsHide: true,
  })
  const [code] = await once(child, 'close')
  if (code !== 0) process.exitCode = 1
}))
