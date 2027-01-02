import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  FAMILY_ROUTES, PNG_HEADER, SHA256_RE, TRANSIENT_HTTP, bytes, combineSignals, connection, digest,
  exchange, problem, requestKey, runPool, sleepAbortable,
} from './muse.mjs'

const RANGE_MIN = 1024 * 1024
const PART_BYTES = 128 * 1024
const LINK_UNSUPPORTED = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'])
const RESULT_PATH = new RegExp(`^/api/(?:${FAMILY_ROUTES.join('|')}|muse|remote/v1)/jobs/[A-Za-z0-9._-]{1,128}/(?:result|lineart)$`)
const MEDIA_PATH = /^\/api\/muse\/(?:video\/(?:jobs|batches)\/[A-Za-z0-9_-]{1,160}\/result|gallery\/[^/?#\\]{1,512}\/file(?:\?idType=(?:string|number))?)$/
const CACHED_PART = /^\d+\.([0-9a-f]{64})$/

const invalidOriginal = () => problem('RESULT_INTEGRITY_MISMATCH', '原图与回执不一致，请重新查询任务后取图。')
const removeFile = p => unlink(p).catch(e => { if (e.code !== 'ENOENT') throw e })
const statIfPresent = async p => { try { return await lstat(p) } catch (e) { if (e.code !== 'ENOENT') throw e } }

async function moveWithoutReplacing(source, target) {
  if (process.platform !== 'win32') throw problem('ATOMIC_SAVE_UNAVAILABLE', '目标文件系统不支持原子保存，请选择支持硬链接的目录。')
  const [{ execFile }, { promisify }] = await Promise.all([import('node:child_process'), import('node:util')])
  const root = process.env.SystemRoot || 'C:\\Windows'
  await promisify(execFile)(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    'try { [IO.File]::Move($env:HUIYU_SAVE_SOURCE, $env:HUIYU_SAVE_TARGET) } catch { exit 1 }',
  ], { env: { SystemRoot: root, HUIYU_SAVE_SOURCE: source, HUIYU_SAVE_TARGET: target }, windowsHide: true, timeout: 15_000 })
}

async function hashHandle(handle, size, requirePng = false) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(Math.min(size, 256 * 1024))
  let off = 0
  while (off < size) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - off), off)
    if (!bytesRead) return null
    if (requirePng && off === 0 && (bytesRead < 8 || !buf.subarray(0, 8).equals(PNG_HEADER))) return null
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead))
    off += bytesRead
  }
  return hash.digest('hex')
}

async function verifyExisting(filePath, size, sha256, requirePng = false) {
  const info = await statIfPresent(filePath)
  if (!info) return false
  const mismatch = () => problem('OUTPUT_EXISTS', `目标文件已存在且内容不同：${filePath}`)
  if (!info.isFile() || info.size !== size) throw mismatch()
  let h
  try {
    h = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const st = await h.stat()
    if (!st.isFile() || st.size !== size || st.dev !== info.dev || st.ino !== info.ino) throw mismatch()
    const got = await hashHandle(h, size, requirePng)
    const after = await statIfPresent(filePath)
    if (!after?.isFile() || after.size !== size || after.dev !== st.dev || after.ino !== st.ino || got !== sha256) throw mismatch()
    return true
  } catch (e) {
    if (e.code === 'ENOENT') return false
    if (e.code === 'ELOOP') throw problem('OUTPUT_EXISTS', `目标路径不是普通文件：${filePath}`)
    throw e
  } finally { await h?.close() }
}

async function publishNoReplace(tmp, targetPath, size, sha256, requirePng) {
  try { await link(tmp, targetPath) } catch (e) {
    if (await verifyExisting(targetPath, size, sha256, requirePng)) return
    if (!LINK_UNSUPPORTED.has(e.code)) throw e
    try { await moveWithoutReplacing(tmp, targetPath) } catch (m) {
      if (await verifyExisting(targetPath, size, sha256, requirePng)) return
      throw m.code === 'ATOMIC_SAVE_UNAVAILABLE' ? m : problem('ATOMIC_SAVE_UNAVAILABLE', '无法原子保存到目标目录，请检查写入权限。')
    }
  }
}

async function retryPart(fn, signal) {
  for (let i = 0; ; i++) {
    try { return await fn() } catch (e) {
      const ok = !e.httpStatus || TRANSIENT_HTTP.has(e.httpStatus) || e.code === 'MUSE_RESULT_TRANSFERRING'
      const wait = e.retryAfterSeconds ?? 2
      if (signal?.aborted || i >= 2 || !ok || wait > 60) throw e
      await sleepAbortable(Math.max(1, wait) * 1000, signal)
    }
  }
}

async function streamWhole(url, meta, file, { requirePng, signal }) {
  const res = await exchange('GET', url, undefined, { signal, timeoutMs: 180_000 })
  const mime = res.headers['content-type']?.split(';', 1)[0]?.trim() || null
  if (res.statusCode !== 200 || (requirePng && mime !== 'image/png')
      || (res.headers['x-result-sha256'] !== undefined && res.headers['x-result-sha256'] !== meta.sha256)) {
    res.destroy(); throw problem('RESULT_RESPONSE_INVALID', '媒体下载响应与回执不符。')
  }
  const hash = createHash('sha256')
  const head = requirePng ? Buffer.allocUnsafe(8) : null
  let headFilled = 0
  const batchLimit = 256 * 1024
  let written = 0, pendingBytes = 0
  const pending = []
  const flush = async () => {
    while (pendingBytes) {
      signal?.throwIfAborted()
      const { bytesWritten } = await file.writev(pending, written)
      if (!bytesWritten) throw invalidOriginal()
      written += bytesWritten
      pendingBytes -= bytesWritten
      if (!pendingBytes) { pending.length = 0; break }
      let consumed = bytesWritten
      while (consumed >= pending[0].length) consumed -= pending.shift().length
      if (consumed) pending[0] = pending[0].subarray(consumed)
    }
  }
  for await (const chunk of res) {
    if (written + pendingBytes + chunk.length > meta.size) { res.destroy(); throw invalidOriginal() }
    if (head && headFilled < 8) {
      const take = Math.min(8 - headFilled, chunk.length)
      chunk.copy(head, headFilled, 0, take)
      headFilled += take
      if (headFilled === 8 && !head.equals(PNG_HEADER)) { res.destroy(); throw invalidOriginal() }
    }
    hash.update(chunk)
    pending.push(chunk)
    pendingBytes += chunk.length
    if (pendingBytes >= batchLimit) await flush()
  }
  if (written + pendingBytes !== meta.size) throw invalidOriginal()
  if (head && (headFilled < 8 || !head.equals(PNG_HEADER))) throw invalidOriginal()
  await flush()
  if (hash.digest('hex') !== meta.sha256) throw invalidOriginal()
  return { method: 'whole', mimeType: meta.mimeType || mime }
}

async function writeRange(res, file, off, len, signal) {
  const batchLimit = 256 * 1024
  let written = 0, pendingBytes = 0
  const pending = []
  const flush = async () => {
    while (pendingBytes) {
      signal?.throwIfAborted()
      const { bytesWritten } = await file.writev(pending, off + written)
      if (!bytesWritten) throw invalidOriginal()
      written += bytesWritten
      pendingBytes -= bytesWritten
      if (!pendingBytes) { pending.length = 0; break }
      let consumed = bytesWritten
      while (consumed >= pending[0].length) consumed -= pending.shift().length
      if (consumed) pending[0] = pending[0].subarray(consumed)
    }
  }
  for await (const chunk of res) {
    if (written + pendingBytes + chunk.length > len) throw invalidOriginal()
    pending.push(chunk)
    pendingBytes += chunk.length
    if (pendingBytes >= batchLimit) await flush()
  }
  if (written + pendingBytes !== len) throw invalidOriginal()
  await flush()
}

async function streamRanges(url, meta, file, { requirePng, chunkSize, signal }) {
  const etag = `"${meta.sha256}"`
  const ranges = []
  for (let off = 0; off < meta.size; off += chunkSize) ranges.push({ off, end: Math.min(meta.size, off + chunkSize) - 1 })
  const controller = new AbortController()
  const attemptSignal = combineSignals(signal, controller.signal)
  let failure
  let mime = meta.mimeType
  await runPool(ranges, 4, async ({ off, end }) => {
    if (attemptSignal.aborted) return
    try {
      const len = end - off + 1
      const res = await exchange('GET', url, undefined, { headers: { Range: `bytes=${off}-${end}`, 'If-Range': etag }, signal: attemptSignal, timeoutMs: 120_000 })
      const ctype = res.headers['content-type']?.split(';', 1)[0]?.trim() || null
      if (res.statusCode !== 206 || res.headers['content-range'] !== `bytes ${off}-${end}/${meta.size}`
          || (requirePng && ctype !== 'image/png')
          || (res.headers.etag !== undefined && res.headers.etag !== etag)
          || (res.headers['x-result-sha256'] !== undefined && res.headers['x-result-sha256'] !== meta.sha256)) {
        res.destroy(); throw problem('RESULT_RESPONSE_INVALID', '分范围下载响应头与回执不符。')
      }
      mime ??= ctype
      await writeRange(res, file, off, len, attemptSignal)
    } catch (error) {
      if (!failure) failure = { error }
      controller.abort()
    }
  })
  // No other range may still be writing this attempt's temporary file when
  // it is closed, removed, or replaced by the segmented-download fallback.
  signal?.throwIfAborted()
  if (failure) throw failure.error
  if (await hashHandle(file, meta.size, requirePng) !== meta.sha256) throw invalidOriginal()
  return { method: 'range', mimeType: mime }
}

async function streamParts(url, meta, file, { partBytes = PART_BYTES, maxPartCount = 16, singleConnection, cacheDir, requirePng, signal }) {
  const total = Math.ceil(meta.size / partBytes)
  const sep = url.includes('?') ? '&' : '?'
  let batchSize = cacheDir ? 1 : Math.max(1, Math.min(8, maxPartCount))
  let mime = meta.mimeType
  const cachedByPart = new Map()
  if (cacheDir) {
    await mkdir(cacheDir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
    if (!(await statIfPresent(cacheDir))?.isDirectory()) throw problem('RESULT_CACHE_INVALID', '原图分片缓存路径不是普通目录。')
    const cachedNames = await readdir(cacheDir).catch(() => [])
    for (const name of cachedNames) {
      const m = CACHED_PART.exec(name)
      if (!m) continue
      const idx = Number(name.slice(0, name.indexOf('.')))
      let list = cachedByPart.get(idx)
      if (!list) { list = []; cachedByPart.set(idx, list) }
      list.push({ name, hash: m[1] })
    }
  }
  const fetchWindow = async (partIndex, count) => {
    const off = partIndex * partBytes
    const len = Math.min(count * partBytes, meta.size - off)
    if (cacheDir && count === 1) {
      const candidates = cachedByPart.get(partIndex)
      if (candidates) {
        for (const { name, hash } of candidates) {
          try {
            const h = await open(join(cacheDir, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
            try {
              const buf = Buffer.allocUnsafe(len)
              const { bytesRead } = await h.read(buf, 0, len, 0)
              if (bytesRead === len && digest(buf) === hash) { await file.write(buf, 0, len, off); return }
            } finally { await h.close() }
          } catch {}
        }
      }
    }
    const qUrl = count > 1 ? `${url}${sep}part=${partIndex}&count=${count}` : `${url}${sep}part=${partIndex}`
    const { data, partSha } = await retryPart(async () => {
      const res = await exchange('GET', qUrl, undefined, { signal, timeoutMs: 90_000 })
      const sha = res.headers['x-part-sha256']
      if (res.statusCode !== 200 || res.headers['content-type']?.split(';', 1)[0]?.trim() !== 'application/octet-stream'
          || res.headers['x-result-offset'] !== String(off) || res.headers['x-result-bytes'] !== String(meta.size)
          || res.headers['x-result-sha256'] !== meta.sha256 || !SHA256_RE.test(sha ?? '')) {
        res.destroy(); throw invalidOriginal()
      }
      mime ??= res.headers['x-result-mime']?.split(';', 1)[0]?.trim() || null
      const body = await bytes(res, len)
      if (body.length !== len || digest(body) !== sha) throw invalidOriginal()
      return { data: body, partSha: sha }
    }, signal)
    if (cacheDir && count === 1) {
      const tmp = join(cacheDir, `.p-${randomUUID()}.tmp`)
      await open(tmp, 'wx', 0o600).then(async h => { try { await h.writeFile(data) } finally { await h.close() } })
        .then(() => rename(tmp, join(cacheDir, `${partIndex}.${partSha}`))).catch(() => removeFile(tmp))
    }
    await file.write(data, 0, len, off)
  }
  let start = 0
  if (!cacheDir && total > 0) {
    try { await fetchWindow(0, Math.min(batchSize, total)); start = Math.min(batchSize, total) } catch (e) {
      if ((e.httpStatus === 413 || e.httpStatus === 400) && batchSize > 1) { batchSize = 1; await fetchWindow(0, 1); start = 1 } else throw e
    }
  }
  const windows = []
  for (let p = start; p < total; p += batchSize) windows.push({ p, c: Math.min(batchSize, total - p) })
  await runPool(windows, singleConnection ? 1 : (cacheDir ? 4 : 3), ({ p, c }) => fetchWindow(p, c))
  if (await hashHandle(file, meta.size, requirePng) !== meta.sha256) throw invalidOriginal()
  return { method: 'parts', mimeType: mime }
}

async function downloadAndPublish({ url, meta, targetPath, singleConnection, requirePng, cacheDir, partBytes, maxPartCount, signal }) {
  await mkdir(dirname(targetPath), { recursive: true })
  if (await verifyExisting(targetPath, meta.size, meta.sha256, requirePng)) return { reused: true, mimeType: meta.mimeType }
  const run = fn => (async () => {
    const tmp = join(dirname(targetPath), `.huiyu-${randomUUID()}.tmp`)
    const handle = await open(tmp, 'wx+', 0o600)
    try {
      const info = await fn(handle)
      await handle.close()
      signal?.throwIfAborted()
      await publishNoReplace(tmp, targetPath, meta.size, meta.sha256, requirePng)
      return info
    } finally { await handle.close().catch(() => {}); await removeFile(tmp) }
  })()
  const useRanges = !singleConnection && meta.size >= RANGE_MIN
  const chunkSize = requirePng ? Math.ceil(meta.size / 4) : 4 * 1024 * 1024
  const preferParts = connection().mode === 'relay' && !requirePng || (cacheDir && Boolean((await statIfPresent(cacheDir))?.isDirectory()))
  if (preferParts) return run(h => streamParts(url, meta, h, { partBytes, maxPartCount, singleConnection, cacheDir, requirePng, signal }))
  try { return await run(h => useRanges ? streamRanges(url, meta, h, { requirePng, chunkSize, signal }) : streamWhole(url, meta, h, { requirePng, signal })) } catch (e) {
    if (signal?.aborted || [401, 403, 404, 410].includes(e.httpStatus) || e.code === 'OUTPUT_EXISTS') throw e
    try { return await run(h => streamParts(url, meta, h, { partBytes, maxPartCount, singleConnection, cacheDir, requirePng, signal })) } catch (e2) {
      if (!requirePng || !useRanges || ![400, 404, 405, 416, 501].includes(e2.httpStatus)) throw e2
      return run(h => streamWhole(url, meta, h, { requirePng, signal }))
    }
  }
}

export async function saveOriginal(receipt, itemNumber, filename, options = {}) {
  const item = receipt.items?.[itemNumber - 1]
  if (!item) throw new Error('批次中没有这一张图，请用 job 查看各项。')
  if (item.resultAvailable !== true) {
    throw problem(item.code || 'RESULT_UNAVAILABLE', item.error || `原图还不可用，任务状态为 ${item.status}。`, { deliveryStatus: item.deliveryStatus })
  }
  const { resultUrl: url, resultBytes: size, resultSha256: sha256 } = item
  if (typeof url !== 'string' || !RESULT_PATH.test(url) || !Number.isSafeInteger(size) || size < 8 || size > 32 * 1024 * 1024 || !SHA256_RE.test(sha256 ?? '')) {
    throw problem('RESULT_RECEIPT_INVALID', '原图回执的地址、大小或 SHA-256 无效。')
  }
  const targetPath = resolve(filename)
  const cacheDir = join(dirname(targetPath), `.huiyu-parts-${digest(`${basename(targetPath)}\n${sha256}`)}`)
  await downloadAndPublish({ url, meta: { size, sha256, mimeType: 'image/png' }, targetPath, singleConnection: Boolean(options.singleConnection), requirePng: true, cacheDir, signal: options.signal })
  if ((await statIfPresent(cacheDir))?.isDirectory()) {
    await Promise.all((await readdir(cacheDir).catch(() => [])).filter(n => CACHED_PART.test(n)).map(n => removeFile(join(cacheDir, n))))
    await rmdir(cacheDir).catch(() => {})
  }
  return { path: targetPath, bytes: size, sha256, batchKey: receipt.batchKey, item: itemNumber }
}

export async function saveAll(receipt, directory, options = {}, isTerminal) {
  if (!Array.isArray(receipt.items)) throw problem('CLI_RESPONSE_INVALID', '回执缺少任务列表。')
  const batchKey = requestKey(receipt.batchKey), result = { batchKey, saved: [], pending: [], failed: [] }, queue = []
  receipt.items.forEach((item, i) => {
    const row = { item: i + 1, status: item.status, deliveryStatus: item.deliveryStatus }
    if (item.resultAvailable === true) queue.push({ number: i + 1, row })
    else (isTerminal(item) ? result.failed : result.pending).push(isTerminal(item) ? { ...row, code: item.code || 'RESULT_UNAVAILABLE', error: item.error } : row)
  })
  const outcomes = await runPool(queue, options.singleConnection ? 1 : 4, async ({ number, row }) => {
    try { return [true, await saveOriginal(receipt, number, join(directory, `huiyu-${batchKey}-${number}.png`), options)] }
    catch (e) { return [false, { ...row, code: e.code ?? 'OUTPUT_FAILED', error: e.message }] }
  })
  for (const [ok, val] of outcomes) (ok ? result.saved : result.failed).push(val)
  return result
}

export async function saveVerifiedMedia({ url, bytes: expectedBytes, sha256: expectedSha256, mimeType, partBytes = PART_BYTES, maxPartCount = 16, outputPath, singleConnection = false, signal }) {
  if (typeof url !== 'string' || !MEDIA_PATH.test(url)) throw problem('RESULT_RECEIPT_INVALID', '媒体下载地址无效。')
  if (typeof outputPath !== 'string' || !outputPath.trim()) throw new Error('输出文件路径不能为空。')
  let meta
  if (Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && SHA256_RE.test(expectedSha256 ?? '')) meta = { size: expectedBytes, sha256: expectedSha256, mimeType: mimeType || null }
  else {
    const head = await exchange('HEAD', url, undefined, { signal, timeoutMs: 30_000 })
    head.resume()
    const size = Number(head.headers['x-result-bytes'] ?? head.headers['content-length']), sha256 = head.headers['x-result-sha256']
    if (!Number.isSafeInteger(size) || size < 1 || !SHA256_RE.test(sha256 ?? '')) throw problem('RESULT_RECEIPT_INVALID', '媒体回执缺少有效的大小或 SHA-256。')
    meta = { size, sha256, mimeType: mimeType || head.headers['content-type']?.split(';', 1)[0]?.trim() || null }
  }
  const targetPath = resolve(outputPath)
  const info = await downloadAndPublish({ url, meta, targetPath, singleConnection, requirePng: false, partBytes, maxPartCount, signal })
  return { path: targetPath, bytes: meta.size, sha256: meta.sha256, mimeType: info.mimeType ?? meta.mimeType, transport: info.method, reused: Boolean(info.reused) }
}
