import fs from 'node:fs';
import path from 'node:path';
import type { PathLike } from 'node:fs';

export function readJson<T = unknown>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

/** Candidate reports create their output directory and retain the established JSON bytes. */
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, jsonText(value), 'utf8');
  fs.renameSync(temporary, file);
}

/** Shard writers require an existing parent and remove temporary files after failures. */
export function writeTextAtomic(source: PathLike, content: string): void {
  const target = String(source);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, 'utf8');
    fs.renameSync(temporary, target);
  } catch (error) {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch { /* Keep the write failure. */ }
    throw error;
  }
}

/** Atomically write bytes or UTF-8 text, creating parent directories if needed. */
export function writeBytesAtomic(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, file);
  } catch (error) {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch { /* Keep the write failure. */ }
    throw error;
  }
}
