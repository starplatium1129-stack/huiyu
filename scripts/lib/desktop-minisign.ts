import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashInstallerFile, verifyUpdaterSignature } from './desktop-installer-binding.ts';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function decodeKeyText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('untrusted comment:')) return trimmed;
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (!decoded.startsWith('untrusted comment:')) {
    throw new Error('Invalid Minisign secret key format (missing untrusted comment header)');
  }
  return decoded;
}

function readUint64LE(buf: Buffer, offset: number): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Minisign KDF parameter exceeds safe integer range');
  }
  return Number(value);
}

function parseScryptParams(opslimit: number, memlimit: number): { N: number; r: number; p: number; maxmem: number } {
  const r = 8;
  // Standard libsodium crypto_pwhash_scryptsalsa208sha256 mapping:
  // memlimit = 128 * r * N  => N = memlimit / 1024 (power of two)
  // opslimit = 4 * r * p * N => p = opslimit / (32 * N)
  let N = Math.floor(memlimit / (128 * r));
  if (N < 2 || (N & (N - 1)) !== 0) {
    let logN = 1;
    while ((1 << (logN + 1)) <= Math.max(2, N)) logN++;
    N = 1 << logN;
  }
  const p = Math.max(1, Math.round(opslimit / (4 * r * N)));
  const maxmem = Math.max(128 * r * N * 2, 128 * 1024 * 1024);
  return { N, r, p, maxmem };
}

function blake2b256(data: Buffer): Buffer {
  return crypto.createHash('blake2b512').update(data).digest().subarray(0, 32);
}

export interface ParsedMinisignSecret {
  keyId: Buffer;
  secretSeed: Buffer;
  publicKey: Buffer;
  publicKeyB64: string;
}

export function parseMinisignSecretKey(keyContent: string, password = ''): ParsedMinisignSecret {
  const text = decodeKeyText(keyContent);
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('Minisign secret key is truncated');
  const raw = Buffer.from(lines[1]!, 'base64');
  if (raw.length !== 158) {
    throw new Error(`Unexpected Minisign secret key byte length: ${raw.length} (expected 158)`);
  }
  const sigAlg = raw.subarray(0, 2);
  if (sigAlg.toString('ascii') !== 'Ed') {
    throw new Error(`Unsupported Minisign key algorithm: ${sigAlg.toString('ascii')}`);
  }
  const kdfAlg = raw.subarray(2, 4);
  const chkAlg = raw.subarray(4, 6).toString('ascii');
  if (chkAlg !== 'B2') {
    throw new Error(`Unsupported Minisign checksum algorithm: ${chkAlg}`);
  }
  const salt = raw.subarray(6, 38);
  const opslimit = readUint64LE(raw, 38);
  const memlimit = readUint64LE(raw, 46);
  const encrypted = Buffer.from(raw.subarray(54, 158)); // 104 bytes

  let plain: Buffer;
  if (kdfAlg.toString('ascii') === 'Sc') {
    const { N, r, p, maxmem } = parseScryptParams(opslimit, memlimit);
    const stream = crypto.scryptSync(Buffer.from(password, 'utf8'), salt, 104, { N, r, p, maxmem });
    plain = Buffer.alloc(104);
    for (let i = 0; i < 104; i++) plain[i] = encrypted[i]! ^ stream[i]!;
  } else if (kdfAlg[0] === 0 && kdfAlg[1] === 0) {
    plain = encrypted;
  } else {
    throw new Error(`Unsupported Minisign KDF algorithm: ${kdfAlg.toString('hex')}`);
  }

  const keyId = plain.subarray(0, 8);
  const secretSeed = plain.subarray(8, 40);
  const publicKey = plain.subarray(40, 72);
  const storedChecksum = plain.subarray(72, 104);

  // Minisign checksum = BLAKE2b-256(sig_alg || key_id || sk_seed || pk)
  // Note: Node's crypto does not expose blake2b-256 directly via length param in all builds,
  // so verify key integrity by deriving Ed25519 public key from secretSeed as ground truth.
  const privateKeyObj = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, secretSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const derivedPubDer = crypto.createPublicKey(privateKeyObj).export({ format: 'der', type: 'spki' });
  const derivedPub32 = derivedPubDer.subarray(derivedPubDer.length - 32);
  if (!derivedPub32.equals(publicKey)) {
    throw new Error('Failed to unlock Minisign secret key (wrong password or corrupted key file)');
  }
  // Sanity-check non-zero checksum presence (full 32B Ed25519 pubkey match already guarantees 256-bit unlock proof)
  if (storedChecksum.length !== 32 || storedChecksum.every(b => b === 0)) {
    throw new Error('Minisign secret key checksum missing');
  }
  const pubPacket = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, publicKey]);
  const publicKeyText = `untrusted comment: minisign public key: ${Buffer.from(keyId).reverse().toString('hex').toUpperCase()}\n${pubPacket.toString('base64')}\n`;
  return {
    keyId: Buffer.from(keyId),
    secretSeed: Buffer.from(secretSeed),
    publicKey: Buffer.from(publicKey),
    publicKeyB64: Buffer.from(publicKeyText, 'utf8').toString('base64'),
  };
}

/**
 * Signs a release artifact with Minisign prehashed Ed25519 (`ED` + BLAKE2b-512),
 * returning the base64-encoded 4-line `.minisig` signature expected by both
 * `verifyUpdaterSignature` and `huiyu-desktop-shell` (`verify_minisign_v1`).
 */
export function signUpdaterArtifact(
  filePath: string,
  secretKeyContent: string,
  password = '',
  expectedPublicKeyB64?: string,
): { signature: string; minisigText: string; publicKeyB64: string } {
  const parsed = parseMinisignSecretKey(secretKeyContent, password);
  const privateKeyObj = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, parsed.secretSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const prehash = hashInstallerFile(filePath, 'blake2b512');
  const sig = crypto.sign(null, prehash, privateKeyObj);
  const sigPacket = Buffer.concat([Buffer.from('ED', 'ascii'), parsed.keyId, sig]);
  const timestamp = Math.floor(Date.now() / 1000);
  const trustedComment = `timestamp:${timestamp}\tfile:${path.basename(filePath)}\tprehashed`;
  const globalSig = crypto.sign(
    null,
    Buffer.concat([sig, Buffer.from(trustedComment, 'utf8')]),
    privateKeyObj,
  );
  const minisigText = [
    `untrusted comment: signature from huiyu blood release signer`,
    sigPacket.toString('base64'),
    `trusted comment: ${trustedComment}`,
    globalSig.toString('base64'),
    '',
  ].join('\n');
  const signature = Buffer.from(minisigText, 'utf8').toString('base64');

  // Fail-closed round-trip verification against expected public key (or derived public key)
  verifyUpdaterSignature(filePath, signature, expectedPublicKeyB64 || parsed.publicKeyB64);
  return { signature, minisigText, publicKeyB64: parsed.publicKeyB64 };
}

export function readPublicKeyFromShell(repoRoot: string): string {
  const shellMain = path.join(repoRoot, 'blood-runtime/crates/huiyu-desktop-shell/src/main.blood');
  const source = fs.readFileSync(shellMain, 'utf8');
  const match = /const SHELL_UPDATE_PUBKEY:\s*str\s*=\s*"([^"]+)"/.exec(source);
  if (!match?.[1]) {
    throw new Error('Unable to locate SHELL_UPDATE_PUBKEY in blood-runtime/crates/huiyu-desktop-shell/src/main.blood');
  }
  const rawPubLine = match[1].trim();
  const wrappedText = `untrusted comment: huiyu desktop shell pubkey\n${rawPubLine}\n`;
  return Buffer.from(wrappedText, 'utf8').toString('base64');
}

// Keep unused-helper lint quiet if blake2b256 is referenced in future keygen utilities
void blake2b256;
