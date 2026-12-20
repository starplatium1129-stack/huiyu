import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const tasks = [
  [path.join(ROOT, 'node_modules/vue-tsc/bin/vue-tsc.js'), '-p', 'tsconfig.app.json', '--noEmit'],
  [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.node.json', '--noEmit'],
  [path.join(ROOT, 'scripts/build-node.mts'), '--project', 'browser', '--check'],
]

await Promise.all(tasks.map(async args => {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
  const [code] = await once(child, 'close')
  if (code !== 0) process.exitCode = 1
}))
