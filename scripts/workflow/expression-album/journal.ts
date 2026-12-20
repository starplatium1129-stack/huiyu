import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { check, Fault, hash, type Plan } from './plan.ts'

/** Never follow links or reuse another workflow's directory. Separate SQLite lock and
 * journal let us durably commit a request intent while holding a crash-released OS lock. */
function safePaths(name: string, leaf: 'file'|'dir'): fs.Stats | undefined {
  const parent = path.dirname(name)
  if (parent !== name) safePaths(parent, 'dir')
  const s = fs.lstatSync(name, {throwIfNoEntry:false})
  check(!s || (leaf === 'dir' ? s.isDirectory() : s.isFile() && s.nlink === 1), 'UNSAFE_PATH', '工作目录不能包含链接或特殊文件。')
  return s
}
function inspectDb(dir: string, name: string) {
  const p = path.join(dir,name)
  for (const tail of ['', '-journal','-wal','-shm']) safePaths(p + tail,'file')
  return p
}
export function existingPlan(dir: string): Plan | undefined {
  const file = inspectDb(dir,'receipts.sqlite')
  if (!fs.existsSync(file)) return
  const db = new DatabaseSync(file, {readOnly:true})
  try {
    const result = db.prepare("SELECT json FROM records WHERE name='plan'").get()
    check(result && typeof result.json === 'string','CHECKPOINT_INVALID','缺少原计划；保留目录，不发送任务。')
    return JSON.parse(result.json)
  } finally { db.close() }
}
export type Media = {file:string, bytes:number, sha256:string, requestKey:string}
export function verifyFile(dir: string, receipt: Media) {
  const file = path.join(dir,receipt.file)
  check(path.dirname(file) === dir && /^(expression-[1-4]\.png|voice\.wav)$/.test(receipt.file), 'CHECKPOINT_INVALID','非法作品文件名。')
  const s = safePaths(file,'file')
  check(s && s.size === receipt.bytes && s.size > 0 && s.size <= 32*1024*1024 && hash(fs.readFileSync(file)) === receipt.sha256, 'ARCHIVE_INTEGRITY','归档文件丢失或已改变，不覆盖、不重新推理：' + receipt.file)
}
export function publish(dir: string, name: string, bytes: Buffer) {
  const dest = path.join(dir,name)
  const s = safePaths(dest,'file')
  if (s) {
    check(s.size === bytes.length && hash(fs.readFileSync(dest)) === hash(bytes),'OUTPUT_EXISTS','现有文件不同，不覆盖：' + name)
    return
  }
  const temp = path.join(dir, '.pending-' + randomUUID())
  const fd = fs.openSync(temp,'wx',0o600)
  try {
    try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.linkSync(temp, dest) // atomic no-replace on supported local filesystems, including NTFS
  } finally { fs.unlinkSync(temp) }
}
export class Journal {
  db: DatabaseSync
  lock: DatabaseSync
  constructor(dir: string, plan: Plan) {
    safePaths(dir,'dir')
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const guard = inspectDb(dir,'guard.sqlite'), ledger = inspectDb(dir,'receipts.sqlite')
    this.lock = new DatabaseSync(guard)
    try {
      try { this.lock.exec('BEGIN EXCLUSIVE') } catch { throw new Fault('RUN_BUSY','该 run 已由另一个进程执行，稍后查回执。') }
      if (!fs.existsSync(ledger)) {
        check(fs.readdirSync(dir).every(n => n === 'guard.sqlite' || n === 'guard.sqlite-journal'),'UNOWNED_DIRECTORY','目标不为空且没有工作流回执；不接管已有文件。')
      }
      this.db = new DatabaseSync(ledger)
      try {
        this.db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS records(name TEXT PRIMARY KEY, json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events(step TEXT NOT NULL, state TEXT NOT NULL, requestKey TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP);')
        const saved = this.get<Plan>('plan')
        if (saved) check(JSON.stringify(saved) === JSON.stringify(plan),'RUN_CONFLICT','同一 run 已绑定另一份计划。')
        else this.set('plan',plan)
        this.db.exec('COMMIT')
      } catch (e) { this.db.close(); throw e }
    } catch(e) { this.lock.close(); throw e }
  }
  get<T>(name: string): T | undefined {
    const s = this.db.prepare('SELECT json FROM records WHERE name=?').get(name)
    return s ? JSON.parse(s.json as string) as T : undefined
  }
  set(name: string, value: unknown) {
    this.db.prepare('INSERT INTO records VALUES(?,?) ON CONFLICT(name) DO UPDATE SET json=excluded.json').run(name,JSON.stringify(value))
  }
  step<T extends {phase:string, key:string}>(name: string, value: T) {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.set(name,value); this.db.prepare('INSERT INTO events(step,state,requestKey) VALUES(?,?,?)').run(name,value.phase,value.key); this.db.exec('COMMIT') }
    catch (e) { this.db.exec('ROLLBACK'); throw e }
  }
  history() { return this.db.prepare('SELECT step,state,requestKey,at FROM events ORDER BY rowid').all() }
  close() { try { this.db.close() } finally { this.lock.close() } }
}
