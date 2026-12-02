import { errorCode as runtimeErrorCode, errorMessage as runtimeErrorMessage } from './runtime-errors.ts';
import fs from 'node:fs';
import type { PathLike } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';

// Existing IDs keep their spelling; numbers beyond 999 simply gain digits.
function isSceneId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^sc(?:\d{3}|[1-9]\d{3,})$/.test(value)) return false;
  const number = Number(value.slice(2));
  return Number.isSafeInteger(number) && number > 0;
}

function formatSceneId(number: number) {
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) throw new Error('场景编号必须是正安全整数');
  return 'sc' + String(number).padStart(3, '0');
}

function missingSceneIdRanges(activeIds: readonly unknown[] = [], retiredIds: readonly unknown[] = []) {
  const numbers = [...new Set([...activeIds, ...retiredIds].filter(isSceneId).map(id => Number(id.slice(2))))].sort((a, b) => a - b);
  const missing = [];
  let expected = 1;
  for (const number of numbers) {
    if (number > expected) missing.push({ start: expected, end: number - 1, count: number - expected });
    expected = number + 1;
  }
  return missing;
}

const MAX_BYTES = 16 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.trim() === value;
const digest = (bytes: string|NodeJS.ArrayBufferView<ArrayBufferLike>) => createHash('sha256').update(bytes).digest('hex');

function safeRelative(file: string) {
  if (typeof file !== 'string' || !file || /[\\:\x00]/.test(file)
    || file.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Unsafe repository-relative path');
  }
  return file;
}

// Preflight before Git reads working files too: a safe leaf can have an unsafe
// junction parent. Missing/deleted paths are allowed; existing links are not.
function assertWorktreePaths(root: PathLike, files: string[]) {
  const base = fs.realpathSync(root);
  for (const file of files) {
    let current = base;
    for (const part of safeRelative(file).split('/')) {
      current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current); } catch (error) { if (runtimeErrorCode(error) === 'ENOENT' || runtimeErrorCode(error) === 'ENOTDIR') break; throw error; }
      const relative = path.relative(base, fs.realpathSync(current));
      if (stat.isSymbolicLink() || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
        throw new Error(`${file}: symbolic link/junction or path outside root; Git diff not executed`);
      }
    }
  }
}

function localReader(root: PathLike) {
  const base = fs.realpathSync(root);
  const inside = (file: string) => {
    const relative = path.relative(base, file);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  };
  const resolve = (file: string) => {
    safeRelative(file);
    let current = base;
    for (const part of file.split('/')) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      // Refuse even in-root symlinks: Git stores links, not their targets.
      if (stat.isSymbolicLink() || !inside(fs.realpathSync(current))) throw new Error(`${file}: symbolic link/junction or path outside root`);
    }
    return current;
  };
  return reader({
    side: 'working-tree',
    bytes(file: string) {
      const target = resolve(file);
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`${file}: not a regular file or exceeds ${MAX_BYTES} bytes`);
      return fs.readFileSync(target);
    },
    list(directory: string) {
      return fs.readdirSync(resolve(directory)).sort();
    },
  });
}

type ReadItem = { file: string; status: 'read'; raw: string; sha256: string; bytes: number; reason?: never }
  | { file: string; status: 'missing' | 'unknown'; reason: string; raw?: never; sha256?: never; bytes?: never };
type ReaderSource = { side: 'base' | 'working-tree'; bytes(file: string): Buffer; list(directory: string): string[] };
type ReadEvidence = { file: string; side: ReaderSource['side']; kind?: 'directory'; status: ReadItem['status']; sha256: string | null };

function reader(source: ReaderSource) {
  const cache = new Map<string, ReadItem>();
  const evidence = new Map<string, ReadEvidence>();
  const directories = new Map<string, string[]>();
  return {
    side: source.side,
    list(directory: string) {
      safeRelative(directory);
      if (!directories.has(directory)) {
        const names = source.list(directory).sort();
        directories.set(directory, names);
        evidence.set(`${directory}/`, { file: `${directory}/`, side: source.side, kind: 'directory', status: 'read', sha256: digest(JSON.stringify(names)) });
      }
      return [...directories.get(directory)!];
    },
    evidence,
    read(file: string): ReadItem {
      safeRelative(file);
      const cached = cache.get(file);
      if (cached) return cached;
      let item: ReadItem;
      try {
        const bytes = source.bytes(file);
        if (bytes.length > MAX_BYTES) throw new Error('Content exceeds read limit');
        const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        item = { file, status: 'read', raw, sha256: digest(bytes), bytes: bytes.length };
      } catch (error) {
        item = { file, status: runtimeErrorCode(error) === 'ENOENT' ? 'missing' : 'unknown', reason: runtimeErrorMessage(error) };
      }
      cache.set(file, item);
      evidence.set(file, { file, side: source.side, status: item.status, sha256: item.sha256 || null });
      return item;
    },
    json(file: string): unknown {
      const item = this.read(file);
      if (item.status !== 'read') throw new Error(`${file}: ${item.status}: ${item.reason}`);
      try { return JSON.parse(item.raw); } catch { throw new Error(`${file}: invalid JSON`); }
    },
    verify() {
      const errors: string[] = [];
      for (const [directory, names] of directories) {
        try {
          if (JSON.stringify(source.list(directory).sort()) !== JSON.stringify(names)) errors.push(`${directory}: directory membership changed during snapshot read`);
        } catch { errors.push(`${directory}: directory unavailable during snapshot read`); }
      }
      for (const [file, original] of cache) {
        try {
          const now = source.bytes(file);
          if (original.status !== 'read' || digest(now) !== original.sha256) errors.push(`${file}: changed during snapshot read`);
        } catch (error) {
          if (original.status === 'read' || (original.status === 'missing' && runtimeErrorCode(error) !== 'ENOENT')) errors.push(`${file}: changed or unavailable during snapshot read`);
        }
      }
      return errors;
    },
  };
}

export { isSceneId, formatSceneId, missingSceneIdRanges, MAX_BYTES, object, validId, safeRelative, assertWorktreePaths, localReader, reader };
