import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const forceArgs = process.argv.includes('--force') ? ['--force'] : []
const verifiedTypecheck = path.join(ROOT, 'scripts/lib/verified-typecheck.ts')
const tasks = [
  [verifiedTypecheck, '--project', 'app', ...forceArgs],
  [verifiedTypecheck, '--project', 'node', ...forceArgs],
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
