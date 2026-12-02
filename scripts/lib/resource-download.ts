import { errorCode as runtimeErrorCode } from './runtime-errors.ts';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { ManifestEntry } from './resource-manifest-types.ts';

import path from 'node:path';
import https from 'node:https';
import { context, locked, access, child, mkdir, noLinks, readJson, writeJson, writeAtomic, unlink, ensureSpace, writeAll, yieldForCancellation, cancelled, fail, object, digest, flushDir, ResourceError, cleanAtomicTemps, relativePath } from './resource-install-fs.ts';
import { releasePolicy, decodePack, readPack, verifyTree } from './resource-install-policy.ts';
import { fileMatches } from './resource-install-copy.ts';
type Context = ReturnType<typeof context>;
type Release = ReturnType<typeof releasePolicy>;
type RequestOptions = { headers?: OutgoingHttpHeaders; signal?: AbortSignal; timeoutMs?: number };

function sourceUrl(release: Release, relative: string) {
  const source = release.source;
  if (source.kind !== 'http' || typeof source.baseUrl !== 'string') throw fail('SOURCE_REQUIRED', 'A valid configured source baseUrl is required');
  let base;
  try { base = new URL(source.baseUrl); } catch { fail('SOURCE_REQUIRED', 'A valid configured source baseUrl is required'); }
  if (base!.username || base!.password || base!.search || base!.hash || !base!.pathname.endsWith('/')) {
    fail('UNSAFE_SOURCE', 'Source URL must have a directory path and no credentials/query/fragment');
  }
  if (base!.protocol !== 'https:') fail('UNSAFE_SOURCE', 'HTTPS is required');
  if (base!.pathname !== '/') relativePath(decodeURIComponent(base!.pathname.slice(1, -1)));
  relativePath(release.path);
  relativePath(relative);
  const url = new URL([release.path, relative].join('/').split('/').map(encodeURIComponent).join('/'), base);
  if (url.origin !== base!.origin || !url.pathname.startsWith(base!.pathname)) fail('UNSAFE_SOURCE', 'URL left its approved source directory');
  return url;
}
function response(url: URL, { headers = {}, signal, timeoutMs = 30000 }: RequestOptions = {}): Promise<IncomingMessage> {
  cancelled(signal);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) fail('CONFIG_REQUIRED', 'timeoutMs must be 1..60000');
  return new Promise((resolve, reject) => {
    let activeResponse: IncomingMessage | undefined;
    const request = https.get(url, { headers: { 'accept-encoding': 'identity', ...headers }, agent: false }, incoming => {
      activeResponse = incoming;
      incoming.on('error', () => {});
      if (incoming.statusCode! >= 300 && incoming.statusCode! < 400) {
        incoming.destroy();
        reject(new ResourceError('REDIRECT_REJECTED', 'Resource redirects are not followed'));
      } else if (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity') {
        incoming.destroy();
        reject(new ResourceError('HTTP_ENCODING', 'Encoded response cannot be checked against resource byte ranges'));
      } else resolve(incoming);
    });
    const stop = (error: Error) => { activeResponse?.destroy(error); request.destroy(error); };
    const abort = () => stop(new ResourceError('CANCELLED', 'Download cancelled; partial bytes are retained'));
    signal?.addEventListener('abort', abort, { once: true });
    request.once('close', () => signal?.removeEventListener('abort', abort));
    request.setTimeout(timeoutMs, () => stop(new ResourceError('HTTP_TIMEOUT', 'Resource source timed out')));
    request.on('error', error => reject(signal?.aborted
      ? new ResourceError('CANCELLED', 'Download cancelled; partial bytes are retained') : error));
    if (signal?.aborted) abort();
  });
}
function contentLength(res: IncomingMessage) {
  const length = res.headers['content-length'];
  if (length === undefined) return null;
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) fail('HTTP_SIZE', 'Invalid Content-Length');
  return Number(length);
}
async function fetchMetadata(url: URL, options: RequestOptions & { maxBytes?: number } = {}) {
  const maxBytes = options.maxBytes || 16 * 1024 * 1024;
  const res = await response(url, options);
  try {
    if (res.statusCode !== 200) fail('HTTP_STATUS', 'Metadata request failed: ' + res.statusCode);
    const declared = contentLength(res);
    if (declared !== null && declared > maxBytes) fail('HTTP_SIZE', 'Metadata exceeds size limit');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res) {
      if (!Buffer.isBuffer(chunk)) throw fail('HTTP_ENCODING', 'Expected an undecoded byte response');
      cancelled(options.signal);
      total += chunk.length;
      if (total > maxBytes) fail('HTTP_SIZE', 'Metadata exceeds size limit');
      chunks.push(chunk);
    }
    if (declared !== null && declared !== total) fail('HTTP_SIZE', 'Metadata response is incomplete');
    return Buffer.concat(chunks);
  } finally { res.destroy(); }
}
function rangeStart(res: IncomingMessage, offset: number, total: number, previousEtag: string | null) {
  const length = contentLength(res);
  if (res.statusCode === 200) {
    if (length !== null && length !== total) fail('HTTP_SIZE', 'Full response length differs from manifest');
    return 0;
  }
  if (res.statusCode !== 206) fail('HTTP_STATUS', 'Resource request failed: ' + res.statusCode);
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers['content-range'] || '');
  if (!match || Number(match[1]) !== offset || Number(match[2]) !== total - 1 || Number(match[3]) !== total
    || (length !== null && length !== total - offset)) fail('HTTP_RANGE', 'Response range differs from requested approved resource');
  if (previousEtag && res.headers.etag !== previousEtag) fail('HTTP_RANGE', 'ETag changed during partial response');
  return offset;
}

async function downloadEntry(ctx: Context, release: Release, pack: string, parts: string, entry: ManifestEntry, signal: AbortSignal | undefined, timeoutMs: number) {
  const target = child(pack, entry.path);
  if (fileMatches(ctx, target, entry)) {
    await yieldForCancellation(signal);
    return;
  }
  const partial = child(parts, digest(entry.path) + '.part');
  const checkpoint = child(parts, digest(entry.path) + '.json');
  const saved = readJson(ctx.io, checkpoint, true);
  let stat = noLinks(ctx.io, partial, { missing: true });
  if (stat && (!stat.isFile() || stat.size > entry.bytes)) fail('PARTIAL_INVALID', 'Invalid partial resource');
  // A checkpoint is only a resume hint. Final bytes always have to match the approved hash.
  if (stat && (!object(saved) || saved.sha256 !== entry.sha256 || saved.bytes !== entry.bytes)) {
    unlink(ctx.io, partial);
    stat = null;
  }
  let offset = stat?.size || 0;
  if (stat && offset === entry.bytes) {
    if (fileMatches(ctx, partial, entry)) return publishEntry(ctx, partial, target, signal);
    unlink(ctx.io, partial);
    offset = 0;
  }
  ensureSpace(ctx, entry.bytes - offset + 65536);
  const etag = object(saved) && typeof saved.etag === 'string' && /^"[^\r\n]*"$/.test(saved.etag) ? saved.etag : null;
  const headers = offset ? { range: 'bytes=' + offset + '-', ...(etag ? { 'if-range': etag } : {}) } : {};
  const res = await response(sourceUrl(release, entry.path), { signal, headers, timeoutMs });
  let fd;
  try {
    const start = rangeStart(res, offset, entry.bytes, offset ? etag : null);
    ensureSpace(ctx, entry.bytes - start + 65536);
    const strongEtag = /^"[^\r\n]*"$/.test(res.headers.etag || '') ? res.headers.etag : null;
    writeJson(ctx.io, checkpoint, { schemaVersion: 1, sha256: entry.sha256, bytes: entry.bytes, etag: strongEtag });
    noLinks(ctx.io, partial, { missing: true });
    fd = ctx.io.openSync(partial, start ? 'a' : 'w', 0o600);
    noLinks(ctx.io, partial);
    let received = start;
    for await (const chunk of res) {
      if (!Buffer.isBuffer(chunk)) throw fail('HTTP_ENCODING', 'Expected an undecoded byte response');
      cancelled(signal);
      access(ctx);
      if (received + chunk.length > entry.bytes) fail('HTTP_SIZE', 'Response exceeds approved resource length');
      noLinks(ctx.io, partial);
      writeAll(ctx.io, fd, chunk);
      received += chunk.length;
      await yieldForCancellation(signal);
    }
    if (received !== entry.bytes) fail('HTTP_SIZE', 'Resource response is incomplete');
    ctx.io.fsyncSync(fd);
  } finally {
    res.destroy();
    if (fd !== undefined) {
      try { ctx.io.fsyncSync(fd); } finally { ctx.io.closeSync(fd); }
    }
  }
  if (!fileMatches(ctx, partial, entry)) {
    unlink(ctx.io, partial);
    fail('CONTENT_INVALID', 'Downloaded bytes differ from the approved hash; retry starts this file again');
  }
  return publishEntry(ctx, partial, target, signal);
}
async function publishEntry(ctx: Context, partial: string, target: string, signal?: AbortSignal) {
  cancelled(signal);
  mkdir(ctx.io, path.dirname(target));
  noLinks(ctx.io, partial);
  noLinks(ctx.io, target, { missing: true });
  unlink(ctx.io, target);
  ctx.io.renameSync(partial, target);
  flushDir(ctx.io, path.dirname(target));
  await yieldForCancellation(signal);
}
function createResourceDownloader(options: NonNullable<Parameters<typeof context>[0]> & { timeoutMs?: number }) {
  const ctx = context(options);
  const timeoutMs = options.timeoutMs || 30000;
  return {
    root: ctx.store,
    async download({ releaseId, signal }: { releaseId?: string; signal?: AbortSignal } = {}) {
      const release = releasePolicy(ctx, releaseId);
      if (release.source.kind !== 'http') fail('SOURCE_REQUIRED', 'Download requires a configured HTTP source');
      sourceUrl(release, 'manifest.json'); // Validate transport before any disk/network mutation.
      cancelled(signal);
      return locked(ctx, async () => {
        const directory = child(ctx.store, 'downloads/' + release.packageIdentity);
        const pack = child(directory, 'pack');
        const parts = child(directory, 'parts');
        const complete = child(directory, 'complete.json');
        const done = readJson(ctx.io, complete, true);
        if (object(done) && done.packageIdentity === release.packageIdentity) {
          try {
            const existing = readPack(ctx, release);
            return { ok: true, kind: 'resource-download-result', action: 'already-downloaded', releaseId,
              packRoot: existing.root, installed: false, files: existing.manifest.entries.length };
          } catch (error) {
            if (!['CONTENT_INVALID', 'PACKAGE_UNAPPROVED', 'TARGET_MISMATCH', 'METADATA_INVALID'].includes(String(runtimeErrorCode(error)))) throw error;
            unlink(ctx.io, complete); // Re-fetch approved metadata and repair only corrupt cache files.
          }
        }
        const network = { signal, timeoutMs };
        const raw = await fetchMetadata(sourceUrl(release, 'manifest.json'), network);
        const delta = release.kind === 'delta' ? await fetchMetadata(sourceUrl(release, 'delta.json'), network) : null;
        const decoded = decodePack(raw, delta, release);
        access(ctx);
        ensureSpace(ctx, raw.length + (delta?.length || 0) + 65536);
        mkdir(ctx.io, pack);
        mkdir(ctx.io, parts);
        cleanAtomicTemps(ctx.io, pack, ['manifest.json', 'delta.json']);
        writeAtomic(ctx.io, child(pack, 'manifest.json'), raw);
        if (delta) writeAtomic(ctx.io, child(pack, 'delta.json'), delta);
        for (const entry of decoded.manifest.entries) {
          await downloadEntry(ctx, release, pack, parts, entry, signal, timeoutMs);
        }
        verifyTree(ctx, pack, decoded.manifest, delta ? ['manifest.json', 'delta.json'] : ['manifest.json']);
        access(ctx);
        cancelled(signal);
        writeJson(ctx.io, complete, { schemaVersion: 1, packageIdentity: release.packageIdentity });
        return { ok: true, kind: 'resource-download-result', action: 'downloaded', releaseId,
          packRoot: pack, installed: false, files: decoded.manifest.entries.length };
      }).catch(error => {
        if (signal?.aborted) throw new ResourceError('CANCELLED', 'Download cancelled; partial bytes are retained');
        throw error;
      });
    },
  };
}
export { createResourceDownloader };
