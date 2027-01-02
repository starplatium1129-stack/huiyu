import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { writeBytesAtomic } from './atomic-files.ts';
import { object, readJson } from './resource-install-fs.ts';

const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress = promisify(zlib.gzip);
const brotliDecompress = promisify(zlib.brotliDecompress);
const gunzip = promisify(zlib.gunzip);
export const COMPRESSIBLE = /\.(?:js|css|html|json|svg|txt|map)$/i;
/** Small files rarely benefit from separate compressed artifacts. */
export const MIN_BYTES = 1024;

function brotliOptions(size: number, fast = false): zlib.BrotliOptions {
  return { params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: fast ? 5 : 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size,
  } };
}
const GZIP_OPTIONS: zlib.ZlibOptions = { level: 9 };
const GZIP_FAST_OPTIONS: zlib.ZlibOptions = { level: 6 };

/** Existing sidecars are reusable only when both decode to the current bytes.
 * Bound decompression by the source size; missing/corrupt/stale output rebuilds. */
function reuseArtifacts(file: string, raw: Buffer) {
  try {
    const brotli = fs.readFileSync(file + '.br'), gzip = fs.readFileSync(file + '.gz');
    if (brotli.length >= raw.length || gzip.length >= raw.length) return null;
    const options = { maxOutputLength: raw.length };
    if (!zlib.brotliDecompressSync(brotli, options).equals(raw)
      || !zlib.gunzipSync(gzip, options).equals(raw)) return null;
    return { raw: raw.length, brotli: brotli.length, gzip: gzip.length, reused: true };
  } catch { return null; }
}

export function compress(file: string, fast = false) {
  const raw = fs.readFileSync(file);
  if (raw.length < MIN_BYTES) return null;
  const reused = reuseArtifacts(file, raw);
  if (reused) return reused;

  const brotli = zlib.brotliCompressSync(raw, brotliOptions(raw.length, fast));
  const gzip = zlib.gzipSync(raw, fast ? GZIP_FAST_OPTIONS : GZIP_OPTIONS);

  return writeArtifacts(file, raw, brotli, gzip);
}

function writeArtifacts(file: string, raw: Buffer, brotli: Buffer, gzip?: Buffer) {
  // 压不小就别留，免得服务端发出比原文更大的响应
  if (brotli.length < raw.length) fs.writeFileSync(file + '.br', brotli);
  else if (fs.existsSync(file + '.br')) fs.unlinkSync(file + '.br');
  if (gzip && gzip.length < raw.length) fs.writeFileSync(file + '.gz', gzip);
  else if (fs.existsSync(file + '.gz')) fs.unlinkSync(file + '.gz');

  return { raw: raw.length, brotli: brotli.length, gzip: gzip?.length ?? 0, reused: false };
}

// Vite empties dist, including valid sidecars, before each build. Retain only
// the last release's pairs, never output paths or raw files from the workspace.
export function distCompressionCache(root: string) {
  const file = path.join(root, '.cache', 'dist-precompression-v1.json');
  const codec = JSON.stringify([process.version, process.versions.brotli, process.versions.zlib,
    process.platform, process.arch, GZIP_OPTIONS]);
  type Pair = [string, string, string];
  const previous = new Map<string, Pair>(), next = new Map<string, Pair>();
  let loaded = false;
  const checksum = (key: string, br: string, gz: string) =>
    createHash('sha256').update(key).update(br).update(':').update(gz).digest('hex');

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      const stored = readJson(fs, file);
      if (object(stored)) for (const [key, pair] of Object.entries(stored)) {
        if (/^[a-f0-9]{64}$/.test(key) && Array.isArray(pair) && pair.length === 3
          && pair.every(item => typeof item === 'string') && pair[2] === checksum(key, pair[0], pair[1])) {
          previous.set(key, pair as Pair);
        }
      }
    } catch { /* Missing, unreadable or malformed cache: encode normally. */ }
  }

  // Match the bounded JSON reader. Account for two SHA-256 hex strings and
  // punctuation before allocating base64 for a potentially very large chunk.
  const limit = 16 * 1024 * 1024, overhead = 144;
  let bytes = 2;
  function retain(key: string, pair?: Pair) {
    ensureLoaded();
    const resolved = pair ?? previous.get(key);
    if (!resolved || next.has(key)) return;
    const size = overhead + resolved[0].length + resolved[1].length;
    if (bytes + size > limit) return;
    bytes += size;
    next.set(key, resolved);
  }
  return {
    key: (raw: Buffer) => createHash('sha256').update(codec)
      .update(JSON.stringify(brotliOptions(raw.length))).update(raw).digest('hex'),
    retain: (key: string) => retain(key),
    get(key: string) {
      ensureLoaded();
      const pair = previous.get(key);
      return pair && { brotli: Buffer.from(pair[0], 'base64'), gzip: Buffer.from(pair[1], 'base64') };
    },
    add(key: string, brotli: Buffer, gzip: Buffer) {
      ensureLoaded();
      if (bytes + overhead + 4 * (Math.ceil(brotli.length / 3) + Math.ceil(gzip.length / 3)) > limit) return;
      const br = brotli.toString('base64'), gz = gzip.toString('base64');
      retain(key, [br, gz, checksum(key, br, gz)]);
    },
    commit() {
      if (!loaded) return;
      if (next.size === previous.size && [...next].every(([key, pair]) => previous.get(key) === pair)) return;
      try { writeBytesAtomic(file, JSON.stringify(Object.fromEntries(next))); }
      catch { /* Cache I/O must not invalidate a successful build. */ }
    },
  };
}

async function matches(raw: Buffer, brotli: Buffer, gzip?: Buffer) {
  if (brotli.length >= raw.length || (gzip && gzip.length >= raw.length)) return false;
  try {
    const options = { maxOutputLength: raw.length };
    const [decompressedBr, decompressedGz] = await Promise.all([
      brotliDecompress(brotli, options),
      gzip ? gunzip(gzip, options) : undefined,
    ]);
    return decompressedBr.equals(raw) && (!decompressedGz || decompressedGz.equals(raw));
  } catch { return false; }
}

async function reuseArtifactsAsync(file: string, raw: Buffer, fast: boolean) {
  try {
    const [brotli, gzip] = await Promise.all([
      fs.promises.readFile(file + '.br'),
      fast ? undefined : fs.promises.readFile(file + '.gz'),
    ]);
    if (!await matches(raw, brotli, gzip)) return null;
    return { raw: raw.length, brotli: brotli.length, gzip: gzip?.length ?? 0, reused: true };
  } catch { return null; }
}

export function verifiedSidecarCache(root: string) {
  const file = path.join(root, '.cache', 'precompress-verified-v1.json');
  type Entry = [string, string, string, string, string, string];
  const previous = new Map<string, Entry>();
  const next = new Map<string, Entry>();
  try {
    const stored = readJson(fs, file);
    if (object(stored)) {
      for (const [rel, entry] of Object.entries(stored)) {
        if (Array.isArray(entry) && entry.length === 6 && entry.every(v => typeof v === 'string')) {
          previous.set(rel, entry as Entry);
        }
      }
    }
  } catch { /* Missing or malformed cache: verify normally. */ }

  function stampFromStats(raw: fs.BigIntStats, br: fs.BigIntStats, gz: fs.BigIntStats): Entry | null {
    if (br.size >= raw.size || gz.size >= raw.size) return null;
    return [
      raw.size.toString(), raw.mtimeNs.toString(),
      br.size.toString(), br.mtimeNs.toString(),
      gz.size.toString(), gz.mtimeNs.toString(),
    ];
  }

  function stampOf(target: string, rawStat?: fs.BigIntStats): Entry | null {
    try {
      const raw = rawStat ?? fs.statSync(target, { bigint: true });
      const br = fs.statSync(target + '.br', { bigint: true });
      const gz = fs.statSync(target + '.gz', { bigint: true });
      return stampFromStats(raw, br, gz);
    } catch {
      return null;
    }
  }

  async function stampOfAsync(target: string, rawStat?: fs.BigIntStats): Promise<Entry | null> {
    try {
      const [raw, br, gz] = await Promise.all([
        rawStat ? Promise.resolve(rawStat) : fs.promises.stat(target, { bigint: true }),
        fs.promises.stat(target + '.br', { bigint: true }),
        fs.promises.stat(target + '.gz', { bigint: true }),
      ]);
      return stampFromStats(raw, br, gz);
    } catch {
      return null;
    }
  }

  function matchEntry(rel: string, prev: Entry, current: Entry | null) {
    if (!current || prev.some((v, i) => v !== current[i])) return null;
    next.set(rel, current);
    return {
      raw: Number(current[0]),
      brotli: Number(current[2]),
      gzip: Number(current[4]),
      reused: true,
    };
  }

  async function recordAsync(target: string, rawStat?: fs.BigIntStats) {
    const rel = path.relative(root, target).replace(/\\/g, '/');
    const current = await stampOfAsync(target, rawStat);
    if (current) next.set(rel, current);
  }

  return {
    tryReuse(target: string, rawStat?: fs.BigIntStats) {
      const rel = path.relative(root, target).replace(/\\/g, '/');
      const prev = previous.get(rel);
      if (!prev) return null;
      return matchEntry(rel, prev, stampOf(target, rawStat));
    },
    async tryReuseAsync(target: string, rawStat?: fs.BigIntStats) {
      const rel = path.relative(root, target).replace(/\\/g, '/');
      const prev = previous.get(rel);
      if (!prev) return null;
      return matchEntry(rel, prev, await stampOfAsync(target, rawStat));
    },
    record(target: string) {
      const rel = path.relative(root, target).replace(/\\/g, '/');
      const current = stampOf(target);
      if (current) next.set(rel, current);
    },
    recordAsync,
    commit() {
      if (next.size === previous.size && [...next].every(([k, v]) => {
        const p = previous.get(k);
        return p && p.every((item, i) => item === v[i]);
      })) return;
      try { writeBytesAtomic(file, JSON.stringify(Object.fromEntries(next))); }
      catch { /* Cache I/O must not invalidate a successful build. */ }
    },
  };
}

async function writeArtifactsAsync(file: string, raw: Buffer, brotli: Buffer, gzip?: Buffer) {
  const ops: Promise<unknown>[] = [];
  if (brotli.length < raw.length) ops.push(fs.promises.writeFile(file + '.br', brotli));
  else ops.push(fs.promises.unlink(file + '.br').catch(() => {}));
  if (gzip && gzip.length < raw.length) ops.push(fs.promises.writeFile(file + '.gz', gzip));
  else ops.push(fs.promises.unlink(file + '.gz').catch(() => {}));
  await Promise.all(ops);
  return { raw: raw.length, brotli: brotli.length, gzip: gzip?.length ?? 0, reused: false };
}

export async function compressAsync(
  file: string,
  fast = false,
  cache?: ReturnType<typeof distCompressionCache>,
  verified?: ReturnType<typeof verifiedSidecarCache>,
  skipVerifiedPrecheck = false,
) {
  if (!fast && verified && !skipVerifiedPrecheck) {
    const fastReused = await verified.tryReuseAsync(file);
    if (fastReused) return fastReused;
  }
  const raw = await fs.promises.readFile(file);
  if (raw.length < MIN_BYTES) return null;
  const key = !fast && cache ? cache.key(raw) : '';
  const reused = !key || fs.existsSync(file + '.br') ? await reuseArtifactsAsync(file, raw, fast) : null;
  if (reused) {
    if (key) cache?.retain(key);
    if (!fast && verified) await verified.recordAsync(file);
    return reused;
  }
  // A cache hit is only a candidate: decode both streams against the exact
  // current input, with the same size limits as in-place sidecars.
  const hit = key && cache?.get(key);
  if (hit && await matches(raw, hit.brotli, hit.gzip)) {
    cache?.retain(key);
    const result = { ...(await writeArtifactsAsync(file, raw, hit.brotli, hit.gzip)), reused: true };
    if (!fast && verified) await verified.recordAsync(file);
    return result;
  }
  const [brotli, gzip] = await Promise.all([
    brotliCompress(raw, brotliOptions(raw.length, fast)),
    fast ? undefined : gzipCompress(raw, GZIP_OPTIONS),
  ]);
  if (key && gzip && brotli.length < raw.length && gzip.length < raw.length) cache?.add(key, brotli, gzip);
  const result = await writeArtifactsAsync(file, raw, brotli, gzip);
  if (!fast && verified) await verified.recordAsync(file);
  return result;
}
