import type { GatewayRecord } from './generation-types';
import gateway = require('./generation-gateway');
import fs = require('node:fs');
import path = require('node:path');
import crypto = require('node:crypto');
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from './runtime-errors';
const { object }: typeof import('./content-history-reader') = require('./content-history-reader');
const { noLinks }: typeof import('./generation-candidates') = require('./generation-candidates');

type SavedCandidate = Record<string, unknown> & GatewayRecord & { key: string; attempt: number; recordId: string; error?: string };

export function matchesShowcaseImage(record: Record<string, unknown> | undefined, file: string): boolean {
  if (!record || typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) return false;
  try {
    noLinks(file);
    const info = fs.statSync(file);
    return info.isFile() && info.size > 1000 && record.bytes === info.size
      && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === record.sha256;
  } catch { return false; }
}

export function saveShowcaseImage(file: string, buffer: Buffer, expectedHash?: string): string {
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (expectedHash && hash !== expectedHash) throw new Error('原任务返回的图片与已登记的候选不一致');
  noLinks(file);
  if (fs.existsSync(file)) {
    const info = fs.statSync(file);
    if (!info.isFile() || info.size !== buffer.length
      || crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash)
      throw new Error('候选图片路径已有不同内容，请先核对原文件');
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    noLinks(file);
    fs.writeFileSync(file, buffer, { flag: 'wx' });
  }
  return hash;
}

export async function generateShowcaseCandidate<T extends SavedCandidate>(
  record: T, save: (record: T) => void, busyRetries: number, signal?: AbortSignal,
) {
  const saveDurably = (value: T) => {
    try { save(value); }
    catch (error) { throw Object.assign(new Error(`候选清单保存失败：${errorMessage(error)}`), { showcaseManifestError: true }); }
  };
  saveDurably(record);
  for (let retry = 0; ; retry++) {
    try {
      const image = await gateway.generate(record, saveDurably, { timeoutMs: 15 * 60 * 1000, signal });
      return { ...image, jobId: record.jobId!, provider: record.provider || '',
        actualSeed: record.actualSeed ?? record.seed, metadata: object(record.serverMetadata) ? record.serverMetadata : {} };
    } catch (error) {
      if (object(error) && error.showcaseManifestError === true) throw error;
      const busy = !record.jobId && object(error) && error.gatewayHttpStatus === 429;
      record.status = busy ? 'planned' : record.jobId
        ? object(error) && error.definitive === true ? 'failed' : 'recoverable'
        : 'submission-unknown';
      record.error = errorMessage(error);
      saveDurably(record);
      if (!busy || retry >= busyRetries) throw error;
      await delay(5000 * (retry + 1), undefined, { signal });
    }
  }
}
