import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { dataPath, publish, readPrivate, sha256 } from './storage.js';

export const MAX_STATE = 16 * 1024 * 1024;
const encryptedLimit = 4 * Math.ceil((MAX_STATE + 28) / 3) + 128;
const context = (workspace: string) => Buffer.from('vertex:horizon:v2:' + workspace);

function readKey(workspace: string) {
  const encoded = readPrivate(workspace + '.key', 64);
  if (encoded === undefined) return;
  if (!/^[0-9a-f]{64}$/.test(encoded)) throw new Error('Invalid Horizon encryption key.');
  return Buffer.from(encoded, 'hex');
}

function seal(workspace: string, text: string, key: Buffer) {
  if (Buffer.byteLength(text) > MAX_STATE) throw new Error('Horizon checkpoint exceeds the size limit.');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(context(workspace));
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const data = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  return JSON.stringify({ version: 2, data });
}

function unseal(workspace: string, data: unknown, key: Buffer) {
  try {
    if (typeof data !== 'string') throw Error();
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length < 29 || bytes.length > MAX_STATE + 28 || bytes.toString('base64') !== data) throw Error();
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(context(workspace));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Horizon checkpoint authentication failed. Restore the matching checkpoint and key.');
  }
}

export function readCase(workspace: string) {
  const raw = readPrivate(workspace + '.json', encryptedLimit);
  if (raw === undefined) return;
  let envelope;
  try { envelope = JSON.parse(raw); }
  catch { throw new Error('Malformed Horizon checkpoint.'); }
  const key = readKey(workspace);
  if (envelope?.version === 1 && !key && Buffer.byteLength(raw) <= MAX_STATE)
    return { text: raw, legacy: true, keyId: undefined };
  if (envelope?.version !== 2 || Object.keys(envelope).length !== 2)
    throw new Error('Invalid checkpoint version or plaintext downgrade.');
  if (!key) throw new Error('Horizon encryption key missing. Restore it before opening this case.');
  try { return { text: unseal(workspace, envelope.data, key), legacy: false, keyId: sha256(key.toString('hex')) }; }
  finally { key.fill(0); }
}

// Only a new case or explicitly approved migration can create a key. Never
// generate a replacement key just because an existing encrypted case lost it.
export function writeCase(workspace: string, text: string, action: 'create' | 'migrate' | 'update', keyId?: string) {
  const keyName = workspace + '.key';
  const key = action === 'update' ? readKey(workspace) : randomBytes(32);
  if (!key) throw new Error('Missing Horizon key. Previous checkpoint preserved.');
  try {
    const fingerprint = sha256(key.toString('hex'));
    if (action === 'update' && keyId !== fingerprint)
      throw new Error('Horizon key changed. Previous checkpoint preserved.');
    const encrypted = seal(workspace, text, key);
    if (action !== 'update') publish(keyName, key.toString('hex'));
    try { publish(workspace + '.json', encrypted, action !== 'create'); }
    catch (error) {
      if (action !== 'update') unlinkSync(dataPath(keyName));
      throw error;
    }
    return fingerprint;
  } finally { key.fill(0); }
}

export function forgetCase(workspace: string, legacy: boolean) {
  unlinkSync(dataPath(workspace + '.json'));
  if (!legacy) unlinkSync(dataPath(workspace + '.key'));
}
