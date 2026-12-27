import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { crc32 as nativeCrc32, createDeflateRaw, deflateRawSync } from 'node:zlib';

const LFH_SIG = 0x04034b50;
const DATA_DESC_SIG = 0x08074b50;
const CD_SIG = 0x02014b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const EOCD_SIG = 0x06054b50;

const FLAG_UTF8 = 0x0800;
const FLAG_DATA_DESCRIPTOR = 0x0008;
// Deterministic DOS timestamp: 2022-01-01 00:00:00 (matches pack-media-packs.ts).
const DOS_MOD_TIME = 0;
const DOS_MOD_DATE = 0x5421;
const ZIP32_MAX_U32 = 0xffffffffn;
const ZIP32_MAX_U16 = 0xffffn;
// Leave headroom for DEFLATE worst-case expansion when deciding 64-bit data descriptor size.
const ZIP32_STREAM_SAFE_UNCOMPRESSED = 0xffff_0000n;

/** Already-compressed media/binary formats that should be stored without re-compression. */
export const INCOMPRESSIBLE_ZIP_EXTS = /\.(?:png|jpe?g|webp|avif|gif|mp3|ogg|m4a|mp4|webm|flac|moc3)$/i;

export type ZipCompressionMode = 'auto' | 'store' | 'deflate';

export interface StreamingZip64Options {
  /** Write stream open flags. Defaults to `'wx'` (fail if file already exists). */
  flags?: 'wx' | 'w';
  /** Force ZIP64 extra fields and EOCD records even for small archives (for testing). */
  forceZip64?: boolean;
  /** Optional zlib deflate level (1–9). Defaults to zlib default (6). */
  deflateLevel?: number;
}

export interface ZipEntryOptions {
  compression?: ZipCompressionMode;
  signal?: AbortSignal;
}

export interface ZipStreamEntryOptions extends ZipEntryOptions {
  /** Known uncompressed byte size when streaming files from disk (enables ZIP64 descriptor sizing). */
  expectedUncompressedSize?: bigint;
}

export interface ZipEntrySummary {
  method: 0 | 8;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
}

export interface ZipStreamEntryHandle {
  write(chunk: Uint8Array): Promise<void>;
  end(): Promise<ZipEntrySummary>;
  abort(): void;
}

export interface FinalizedZipResult {
  bytes: number;
  exactBytes: bigint;
  sha256: string;
  entryCount: number;
}

interface CentralRecord {
  nameBuf: Buffer;
  flags: number;
  method: 0 | 8;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localOffset: bigint;
}

export function shouldCompressZipEntry(archivePath: string): boolean {
  return !INCOMPRESSIBLE_ZIP_EXTS.test(archivePath);
}

/** Validate strict POSIX relative ZIP entry path matching install-offline-resources.ps1 & huiyu-core. */
export function assertValidZipEntryPath(archivePath: string): void {
  if (
    !archivePath
    || /[\\:%\x00-\x1f\x7f<>"|?*]/.test(archivePath)
    || archivePath.startsWith('/')
    || archivePath.endsWith('/')
  ) {
    throw new Error(`Unsafe ZIP entry path: ${archivePath}`);
  }
  for (const part of archivePath.split('/')) {
    if (
      !part
      || part === '.'
      || part === '..'
      || /[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    ) {
      throw new Error(`Unsafe ZIP entry path segment: ${archivePath}`);
    }
  }
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('CANCELLED');
}

function resolveMethod(archivePath: string, mode: ZipCompressionMode = 'auto'): 0 | 8 {
  if (mode === 'store') return 0;
  if (mode === 'deflate') return 8;
  return shouldCompressZipEntry(archivePath) ? 8 : 0;
}

/**
 * Zero-dependency streaming ZIP64 writer using Node's hardware-accelerated `zlib.crc32`
 * and `createDeflateRaw` / `deflateRawSync`, computing outer archive SHA-256 inline in one pass.
 */
export class StreamingZip64Writer {
  private readonly out: fs.WriteStream;
  private readonly archiveHash = createHash('sha256');
  private readonly centralRecords: CentralRecord[] = [];
  private readonly seenPaths = new Set<string>();
  private readonly forceZip64: boolean;
  private readonly deflateLevel?: number;
  private offset = 0n;
  private activeEntry = false;
  private finalizing = false;
  private finalized = false;
  private aborted = false;
  private outError: Error | null = null;

  constructor(destinationPath: string, options: StreamingZip64Options = {}) {
    this.forceZip64 = Boolean(options.forceZip64);
    this.deflateLevel = options.deflateLevel;
    this.out = fs.createWriteStream(destinationPath, { flags: options.flags ?? 'wx' });
    this.out.on('error', (error: Error) => {
      this.outError = error;
    });
  }

  private assertOpen(signal?: AbortSignal): void {
    checkAborted(signal);
    if (this.outError) throw this.outError;
    if (this.aborted) throw new Error('ZIP writer has been aborted');
    if (this.finalized) throw new Error('ZIP writer has already been finalized');
  }

  private assertAcceptingEntries(signal?: AbortSignal): void {
    this.assertOpen(signal);
    if (this.finalizing) throw new Error('ZIP writer is finalizing');
  }

  private async writeRaw(buf: Buffer, signal?: AbortSignal): Promise<void> {
    this.assertOpen(signal);
    if (buf.length === 0) return;
    this.archiveHash.update(buf);
    this.offset += BigInt(buf.length);
    if (this.out.write(buf)) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.out.off('drain', onDrain);
        this.out.off('error', onError);
        this.out.off('close', onClose);
      };
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(this.outError ?? new Error('ZIP output stream closed unexpectedly')); };
      this.out.once('drain', onDrain);
      this.out.once('error', onError);
      this.out.once('close', onClose);
    });
    this.assertOpen(signal);
  }

  private reservePath(archivePath: string): Buffer {
    assertValidZipEntryPath(archivePath);
    if (this.activeEntry) throw new Error('Cannot start a new ZIP entry before ending the active stream entry');
    const key = archivePath.toLowerCase();
    if (this.seenPaths.has(key)) throw new Error(`Duplicate ZIP entry path: ${archivePath}`);
    this.seenPaths.add(key);
    return Buffer.from(archivePath, 'utf8');
  }

  /**
   * Add a buffered entry (in-memory JSON or <=16 MiB file).
   * Automatically falls back to STORE (method 0) if DEFLATE output is not smaller than raw bytes.
   */
  async addBuffer(archivePath: string, data: Uint8Array, options: ZipEntryOptions = {}): Promise<ZipEntrySummary> {
    this.assertAcceptingEntries(options.signal);
    const nameBuf = this.reservePath(archivePath);
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const crc = nativeCrc32(raw) >>> 0;
    const requestedMethod = resolveMethod(archivePath, options.compression);

    let method: 0 | 8 = 0;
    let payload: Buffer = raw;
    if (requestedMethod === 8 && raw.length > 0) {
      const deflated = deflateRawSync(raw, this.deflateLevel !== undefined ? { level: this.deflateLevel } : undefined);
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const uncompressedSize = BigInt(raw.length);
    const compressedSize = BigInt(payload.length);
    const localOffset = this.offset;
    const needsZip64Local = this.forceZip64 || uncompressedSize >= ZIP32_MAX_U32 || compressedSize >= ZIP32_MAX_U32;

    const extra = needsZip64Local ? Buffer.alloc(20) : Buffer.alloc(0);
    if (needsZip64Local) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(uncompressedSize, 4);
      extra.writeBigUInt64LE(compressedSize, 12);
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(needsZip64Local ? 45 : 20, 4);
    lfh.writeUInt16LE(FLAG_UTF8, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_MOD_TIME, 10);
    lfh.writeUInt16LE(DOS_MOD_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(needsZip64Local ? 0xffffffff : Number(compressedSize), 18);
    lfh.writeUInt32LE(needsZip64Local ? 0xffffffff : Number(uncompressedSize), 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extra.length, 28);

    await this.writeRaw(lfh, options.signal);
    await this.writeRaw(nameBuf, options.signal);
    if (extra.length) await this.writeRaw(extra, options.signal);
    if (payload.length) await this.writeRaw(payload, options.signal);

    this.centralRecords.push({
      nameBuf,
      flags: FLAG_UTF8,
      method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localOffset,
    });
    return { method, crc32: crc, compressedSize, uncompressedSize };
  }

  /**
   * Begin a chunked streaming entry using a trailing Data Descriptor (flag 0x0808) so large files
   * stream directly to disk and outer SHA-256 without buffering the full payload in memory.
   */
  async beginStreamEntry(archivePath: string, options: ZipStreamEntryOptions = {}): Promise<ZipStreamEntryHandle> {
    this.assertAcceptingEntries(options.signal);
    const nameBuf = this.reservePath(archivePath);
    const method = resolveMethod(archivePath, options.compression);
    const flags = FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
    const zip64Descriptor = this.forceZip64
      || (options.expectedUncompressedSize !== undefined && options.expectedUncompressedSize >= ZIP32_STREAM_SAFE_UNCOMPRESSED);
    const localOffset = this.offset;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(zip64Descriptor ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_MOD_TIME, 10);
    lfh.writeUInt16LE(DOS_MOD_DATE, 12);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(0, 18);
    lfh.writeUInt32LE(0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    this.activeEntry = true;
    try {
      await this.writeRaw(lfh, options.signal);
      await this.writeRaw(nameBuf, options.signal);
    } catch (error) {
      this.activeEntry = false;
      throw error;
    }

    let crc = 0;
    let uncompressedSize = 0n;
    let compressedSize = 0n;
    let ended = false;
    let pumpError: Error | null = null;

    const deflater = method === 8
      ? createDeflateRaw(this.deflateLevel !== undefined ? { level: this.deflateLevel } : undefined)
      : null;

    const pumpPromise = deflater
      ? (async () => {
        for await (const chunk of deflater) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          compressedSize += BigInt(buf.length);
          await this.writeRaw(buf, options.signal);
        }
      })().catch((err: unknown) => {
        pumpError = err instanceof Error ? err : new Error(String(err));
        deflater.destroy();
      })
      : null;

    const abortEntry = () => {
      if (ended) return;
      ended = true;
      this.activeEntry = false;
      if (deflater) deflater.destroy();
    };

    return {
      write: async (chunk: Uint8Array) => {
        if (ended) throw new Error('ZIP stream entry already ended');
        this.assertAcceptingEntries(options.signal);
        if (pumpError) throw pumpError;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (buf.length === 0) return;
        crc = nativeCrc32(buf, crc) >>> 0;
        uncompressedSize += BigInt(buf.length);
        if (!deflater) {
          compressedSize += BigInt(buf.length);
          await this.writeRaw(buf, options.signal);
          return;
        }
        if (!deflater.write(buf)) {
          await new Promise<void>((resolve, reject) => {
            if (pumpError) { reject(pumpError); return; }
            const cleanup = () => {
              deflater.off('drain', onDrain);
              deflater.off('error', onError);
              deflater.off('close', onClose);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onError = (err: Error) => { cleanup(); reject(err); };
            const onClose = () => { cleanup(); if (pumpError) reject(pumpError); else resolve(); };
            deflater.once('drain', onDrain);
            deflater.once('error', onError);
            deflater.once('close', onClose);
          });
        }
        if (pumpError) throw pumpError;
      },
      end: async (): Promise<ZipEntrySummary> => {
        if (ended) throw new Error('ZIP stream entry already ended');
        ended = true;
        try {
          if (deflater && pumpPromise) {
            deflater.end();
            await pumpPromise;
            if (pumpError) throw pumpError;
          }
          if (!zip64Descriptor && (uncompressedSize >= ZIP32_MAX_U32 || compressedSize >= ZIP32_MAX_U32)) {
            throw new Error(`Streaming ZIP entry exceeded 4 GiB without ZIP64 descriptor reservation: ${archivePath}`);
          }
          const desc = Buffer.alloc(zip64Descriptor ? 24 : 16);
          desc.writeUInt32LE(DATA_DESC_SIG, 0);
          desc.writeUInt32LE(crc, 4);
          if (zip64Descriptor) {
            desc.writeBigUInt64LE(compressedSize, 8);
            desc.writeBigUInt64LE(uncompressedSize, 16);
          } else {
            desc.writeUInt32LE(Number(compressedSize), 8);
            desc.writeUInt32LE(Number(uncompressedSize), 12);
          }
          await this.writeRaw(desc, options.signal);
          this.centralRecords.push({
            nameBuf,
            flags,
            method,
            crc32: crc,
            compressedSize,
            uncompressedSize,
            localOffset,
          });
          return { method, crc32: crc, compressedSize, uncompressedSize };
        } finally {
          this.activeEntry = false;
        }
      },
      abort: abortEntry,
    };
  }

  /** Write Central Directory, ZIP64 EOCD/Locator when required, EOCD, flush stream, and return archive SHA-256. */
  async finalize(signal?: AbortSignal): Promise<FinalizedZipResult> {
    this.assertAcceptingEntries(signal);
    if (this.activeEntry) throw new Error('Cannot finalize ZIP while a stream entry is still open');
    this.finalizing = true;

    const centralStart = this.offset;
    for (const rec of this.centralRecords) {
      const needsUncomp64 = this.forceZip64 || rec.uncompressedSize >= ZIP32_MAX_U32;
      const needsComp64 = this.forceZip64 || rec.compressedSize >= ZIP32_MAX_U32;
      const needsOffset64 = this.forceZip64 || rec.localOffset >= ZIP32_MAX_U32;
      const extraFields: bigint[] = [];
      if (needsUncomp64) extraFields.push(rec.uncompressedSize);
      if (needsComp64) extraFields.push(rec.compressedSize);
      if (needsOffset64) extraFields.push(rec.localOffset);

      const extra = extraFields.length ? Buffer.alloc(4 + extraFields.length * 8) : Buffer.alloc(0);
      if (extra.length) {
        extra.writeUInt16LE(0x0001, 0);
        extra.writeUInt16LE(extraFields.length * 8, 2);
        extraFields.forEach((value, idx) => extra.writeBigUInt64LE(value, 4 + idx * 8));
      }

      const header = Buffer.alloc(46);
      const version = extra.length ? 45 : 20;
      header.writeUInt32LE(CD_SIG, 0);
      header.writeUInt16LE(version, 4); // version made by (MS-DOS host = 0)
      header.writeUInt16LE(version, 6); // version needed to extract
      header.writeUInt16LE(rec.flags, 8);
      header.writeUInt16LE(rec.method, 10);
      header.writeUInt16LE(DOS_MOD_TIME, 12);
      header.writeUInt16LE(DOS_MOD_DATE, 14);
      header.writeUInt32LE(rec.crc32, 16);
      header.writeUInt32LE(needsComp64 ? 0xffffffff : Number(rec.compressedSize), 20);
      header.writeUInt32LE(needsUncomp64 ? 0xffffffff : Number(rec.uncompressedSize), 24);
      header.writeUInt16LE(rec.nameBuf.length, 28);
      header.writeUInt16LE(extra.length, 30);
      header.writeUInt16LE(0, 32); // file comment length
      header.writeUInt16LE(0, 34); // disk number start
      header.writeUInt16LE(0, 36); // internal file attributes
      header.writeUInt32LE(0, 38); // external file attributes = 0
      header.writeUInt32LE(needsOffset64 ? 0xffffffff : Number(rec.localOffset), 42);

      await this.writeRaw(header, signal);
      await this.writeRaw(rec.nameBuf, signal);
      if (extra.length) await this.writeRaw(extra, signal);
    }

    const centralSize = this.offset - centralStart;
    const count = BigInt(this.centralRecords.length);
    const needsZip64Eocd = this.forceZip64
      || count >= ZIP32_MAX_U16
      || centralSize >= ZIP32_MAX_U32
      || centralStart >= ZIP32_MAX_U32;

    if (needsZip64Eocd) {
      const zip64EocdOffset = this.offset;
      const z64 = Buffer.alloc(56);
      z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
      z64.writeBigUInt64LE(44n, 4);
      z64.writeUInt16LE(45, 12);
      z64.writeUInt16LE(45, 14);
      z64.writeUInt32LE(0, 16);
      z64.writeUInt32LE(0, 20);
      z64.writeBigUInt64LE(count, 24);
      z64.writeBigUInt64LE(count, 32);
      z64.writeBigUInt64LE(centralSize, 40);
      z64.writeBigUInt64LE(centralStart, 48);
      await this.writeRaw(z64, signal);

      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(ZIP64_LOCATOR_SIG, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(zip64EocdOffset, 8);
      locator.writeUInt32LE(1, 16);
      await this.writeRaw(locator, signal);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(EOCD_SIG, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.forceZip64 || count >= ZIP32_MAX_U16 ? 0xffff : Number(count), 8);
    eocd.writeUInt16LE(this.forceZip64 || count >= ZIP32_MAX_U16 ? 0xffff : Number(count), 10);
    eocd.writeUInt32LE(this.forceZip64 || centralSize >= ZIP32_MAX_U32 ? 0xffffffff : Number(centralSize), 12);
    eocd.writeUInt32LE(this.forceZip64 || centralStart >= ZIP32_MAX_U32 ? 0xffffffff : Number(centralStart), 16);
    eocd.writeUInt16LE(0, 20);
    await this.writeRaw(eocd, signal);
    this.finalized = true;

    await new Promise<void>((resolve, reject) => {
      if (this.outError) { reject(this.outError); return; }
      const cleanup = () => {
        this.out.off('finish', onFinish);
        this.out.off('error', onError);
      };
      const onFinish = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      this.out.once('finish', onFinish);
      this.out.once('error', onError);
      this.out.end();
    });

    return {
      bytes: Number(this.offset),
      exactBytes: this.offset,
      sha256: this.archiveHash.digest('hex'),
      entryCount: this.centralRecords.length,
    };
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.out.destroy();
  }
}
