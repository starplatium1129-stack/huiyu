import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { StreamingZip64Writer, shouldCompressZipEntry } from '../lib/streaming-zip64.ts';
import { planRelease, applyRelease } from '../maintenance/stage-offline-release.ts';

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

interface DotNetZipEntryInfo {
  fullName: string;
  length: number;
  compressedLength: number;
  externalAttributes: number;
  sha256: string;
}

function inspectWithDotNet(archivePath: string): DotNetZipEntryInfo[] {
  const stdout = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      String.raw`
        $ErrorActionPreference = 'Stop'
        Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($env:HUIYU_ZIP_PATH)
        try {
          $list = @()
          foreach ($entry in $zip.Entries) {
            $sha = [Security.Cryptography.SHA256]::Create()
            $stream = $entry.Open()
            try {
              $hash = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
            } finally {
              $stream.Dispose()
              $sha.Dispose()
            }
            $list += [PSCustomObject]@{
              fullName = $entry.FullName
              length = $entry.Length
              compressedLength = $entry.CompressedLength
              externalAttributes = $entry.ExternalAttributes
              sha256 = $hash
            }
          }
          ConvertTo-Json -InputObject $list -Depth 4 -Compress
        } finally {
          $zip.Dispose()
        }
      `,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, HUIYU_ZIP_PATH: archivePath },
    },
  );
  const parsed = JSON.parse(stdout.trim()) as DotNetZipEntryInfo | DotNetZipEntryInfo[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

test('StreamingZip64Writer writes STORE, DEFLATE, auto-STORE fallback, and streaming entries with valid inline SHA-256 and .NET compatibility', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-zip64-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(shouldCompressZipEntry('pack/assets/hero.png'), false);
  assert.equal(shouldCompressZipEntry('pack/assets/live2d/char.moc3'), false);
  assert.equal(shouldCompressZipEntry('pack/manifest.json'), true);
  assert.equal(shouldCompressZipEntry('pack/assets/live2d/model.model3.json'), true);
  assert.equal(shouldCompressZipEntry('pack/assets/audio/click.wav'), true);

  const zipPath = path.join(dir, 'mixed.zip');
  const pngBytes = randomBytes(4096);
  const jsonBytes = Buffer.from(JSON.stringify({ repeated: 'hello-world-'.repeat(400), count: 42 }, null, 2));
  const tinyRandomJson = randomBytes(24);
  const streamStoreChunkA = randomBytes(64 * 1024);
  const streamStoreChunkB = randomBytes(32 * 1024);
  const streamStoreFull = Buffer.concat([streamStoreChunkA, streamStoreChunkB]);
  const streamDeflateChunkA = Buffer.from('{"line":"compressible-stream-entry"}\n'.repeat(1500));
  const streamDeflateChunkB = Buffer.from('{"line":"second-chunk-stream-entry"}\n'.repeat(1500));
  const streamDeflateFull = Buffer.concat([streamDeflateChunkA, streamDeflateChunkB]);

  const writer = new StreamingZip64Writer(zipPath);
  const pngRes = await writer.addBuffer('pack/assets/sample.png', pngBytes);
  assert.equal(pngRes.method, 0, 'PNG must be stored without recompression');

  const jsonRes = await writer.addBuffer('pack/manifest.json', jsonBytes);
  assert.equal(jsonRes.method, 8, 'Compressible JSON must use DEFLATE');
  assert.ok(jsonRes.compressedSize < jsonRes.uncompressedSize);

  const fallbackRes = await writer.addBuffer('pack/tiny-random.json', tinyRandomJson);
  assert.equal(fallbackRes.method, 0, 'Small incompressible entry must automatically fall back to STORE');

  const emptyRes = await writer.addBuffer('pack/empty.json', Buffer.alloc(0));
  assert.equal(emptyRes.method, 0);

  const storeStream = await writer.beginStreamEntry('pack/assets/video.mp4', {
    expectedUncompressedSize: BigInt(streamStoreFull.length),
  });
  await storeStream.write(streamStoreChunkA);
  await storeStream.write(streamStoreChunkB);
  const storeStreamRes = await storeStream.end();
  assert.equal(storeStreamRes.method, 0);

  const deflateStream = await writer.beginStreamEntry('catalog.json', {
    expectedUncompressedSize: BigInt(streamDeflateFull.length),
  });
  await deflateStream.write(streamDeflateChunkA);
  await deflateStream.write(streamDeflateChunkB);
  const deflateStreamRes = await deflateStream.end();
  assert.equal(deflateStreamRes.method, 8);
  assert.ok(deflateStreamRes.compressedSize < deflateStreamRes.uncompressedSize);

  const finalized = await writer.finalize();
  const diskBytes = fs.readFileSync(zipPath);
  assert.equal(finalized.bytes, diskBytes.length);
  assert.equal(finalized.sha256, sha256(diskBytes), 'Inline archive SHA-256 must exactly match disk bytes');
  assert.equal(finalized.entryCount, 6);

  if (process.platform === 'win32') {
    const expected = new Map<string, Buffer>([
      ['pack/assets/sample.png', pngBytes],
      ['pack/manifest.json', jsonBytes],
      ['pack/tiny-random.json', tinyRandomJson],
      ['pack/empty.json', Buffer.alloc(0)],
      ['pack/assets/video.mp4', streamStoreFull],
      ['catalog.json', streamDeflateFull],
    ]);
    const entries = inspectWithDotNet(zipPath);
    assert.equal(entries.length, expected.size);
    for (const entry of entries) {
      assert.equal(entry.externalAttributes, 0, 'ExternalAttributes must be 0');
      assert.ok(!entry.fullName.includes('\\'), 'POSIX paths must not contain backslashes');
      const raw = expected.get(entry.fullName);
      assert.ok(raw !== undefined, `Unexpected entry: ${entry.fullName}`);
      assert.equal(entry.length, raw.length);
      assert.equal(entry.sha256, sha256(raw));
    }
  }
});

test('StreamingZip64Writer forceZip64 mode passes .NET ZipFile.OpenRead and rejects unsafe paths / AbortSignal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-zip64-z64-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const zipPath = path.join(dir, 'forced-zip64.zip');
  const payloadA = Buffer.from('{"zip64":"buffered-deflate"}\n'.repeat(100));
  const payloadB = randomBytes(2048);

  const writer = new StreamingZip64Writer(zipPath, { forceZip64: true });
  await assert.rejects(() => writer.addBuffer('../escape.json', payloadA), /Unsafe ZIP entry path/);
  await assert.rejects(() => writer.addBuffer('pack\\win.json', payloadA), /Unsafe ZIP entry path/);
  await assert.rejects(() => writer.addBuffer('pack/con.txt', payloadA), /Unsafe ZIP entry path/);

  await writer.addBuffer('release.json', payloadA);
  const stream = await writer.beginStreamEntry('pack/assets/streamed.webp', {
    expectedUncompressedSize: BigInt(payloadB.length),
  });
  await stream.write(payloadB.subarray(0, 1000));
  await stream.write(payloadB.subarray(1000));
  await stream.end();
  await assert.rejects(() => writer.addBuffer('release.json', payloadA), /Duplicate ZIP entry path/);

  const finalized = await writer.finalize();
  assert.equal(finalized.sha256, sha256(fs.readFileSync(zipPath)));

  if (process.platform === 'win32') {
    const entries = inspectWithDotNet(zipPath);
    assert.equal(entries.length, 2);
    const byName = new Map(entries.map(e => [e.fullName, e]));
    assert.equal(byName.get('release.json')?.sha256, sha256(payloadA));
    assert.equal(byName.get('pack/assets/streamed.webp')?.sha256, sha256(payloadB));
  }

  // AbortSignal stops writing immediately.
  const abortedPath = path.join(dir, 'aborted.zip');
  const ac = new AbortController();
  ac.abort();
  const abortedWriter = new StreamingZip64Writer(abortedPath);
  try {
    await assert.rejects(() => abortedWriter.addBuffer('release.json', payloadA, { signal: ac.signal }), /CANCELLED/);
  } finally {
    abortedWriter.abort();
  }
});

test('stage-offline-release single-pass applyRelease writes unpacked tree + streaming ZIP64 and fails closed on mid-run tamper', { skip: process.platform !== 'win32' }, async t => {
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'huiyu-offline-stage-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));

  const projectRoot = path.join(work, 'project');
  const showcaseRoot = path.join(work, 'showcase');
  const outRoot = path.join(work, 'out');
  const put = (base: string, rel: string, data: Buffer | string) => {
    const target = path.join(base, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  };

  put(projectRoot, 'package.json', JSON.stringify({ version: '0.2.6' }));
  const pngBytes = randomBytes(1024);
  const modelJson = Buffer.from(JSON.stringify({ Version: 3, FileReferences: { Moc: 'demo.moc3' } }, null, 2));
  put(projectRoot, 'assets/live2d/demo/tex.png', pngBytes);
  put(projectRoot, 'assets/live2d/demo/demo.model3.json', modelJson);

  const docRecord = {
    kind: 'document',
    id: 'demo-doc',
    revision: 1,
    sortOrder: 0,
    createdAt: null,
    updatedAt: null,
    data: { title: 'Demo' },
  };
  const docSuffix = sha256('demo-doc').slice(0, 12);
  const docFile = `document/demo-doc-${docSuffix}.json`;
  put(projectRoot, `data/catalog/${docFile}`, JSON.stringify(docRecord));
  put(projectRoot, 'data/catalog/manifest.json', JSON.stringify({ version: 1, files: [docFile], retired: [] }));

  const sampleImg = randomBytes(2048);
  const sampleThumb = randomBytes(512);
  put(showcaseRoot, 'manifest.json', JSON.stringify({
    entries: [{ id: 'sc001', type: 'scene', rating: 'All', image: 'images/sc001.jpg', thumb: 'thumbs/sc001.jpg' }],
  }));
  put(showcaseRoot, 'images/sc001.jpg', sampleImg);
  put(showcaseRoot, 'thumbs/sc001.jpg', sampleThumb);

  const destination = path.join(outRoot, 'rel-001');
  const plan = planRelease({
    root: projectRoot,
    showcaseRoot,
    releaseId: 'rel-001',
    destination,
  });
  const archivePath = path.join(outRoot, 'rel-001.zip');
  fs.mkdirSync(outRoot, { recursive: true });

  const applied = await applyRelease(plan, undefined, { archivePath });
  assert.equal(applied.applied, true);
  assert.equal(applied.archiveSha256, sha256(fs.readFileSync(archivePath)));

  const entries = inspectWithDotNet(archivePath);
  assert.equal(entries.length, plan.summary.files);
  const byName = new Map(entries.map(e => [e.fullName, e]));
  assert.equal(byName.get('release.json')?.sha256, plan.summary.expectedReleaseSha256);
  assert.equal(byName.get('pack/assets/live2d/demo/tex.png')?.sha256, sha256(pngBytes));
  assert.equal(byName.get('pack/assets/live2d/demo/demo.model3.json')?.sha256, sha256(modelJson));
  assert.equal(byName.get('showcase/images/sc001.jpg')?.sha256, sha256(sampleImg));

  // Unpacked copy matches planned release.json too.
  assert.equal(sha256(fs.readFileSync(path.join(destination, 'release.json'))), plan.summary.expectedReleaseSha256);

  // Tampering with a source file after planning must fail closed.
  const tamperedDest = path.join(outRoot, 'rel-002');
  const plan2 = planRelease({
    root: projectRoot,
    showcaseRoot,
    releaseId: 'rel-002',
    destination: tamperedDest,
  });
  put(projectRoot, 'assets/live2d/demo/tex.png', randomBytes(1024));
  await assert.rejects(
    () => applyRelease(plan2, undefined, { archivePath: path.join(outRoot, 'rel-002.zip') }),
    /Offline release incomplete/,
  );
  assert.equal(fs.existsSync(tamperedDest), false);
});
