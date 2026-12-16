import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export type Consent = (message: string) => Promise<boolean>;
export const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export const workspaceId = () => sha256(realpathSync(process.cwd()));
export const safeText = (text: string) =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ');

function checkPrivate(stat: ReturnType<typeof fstatSync>) {
  if (process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (Number(stat.mode) & 0o077))) {
    throw new Error('Defense storage requires private, user-owned files and directories.');
  }
}

// Private data is never loaded from a repository or a path supplied by a model.
export function dataPath(name: string, create = false) {
  if (!/^[a-z0-9-]+\.(json|lock|key)$/.test(name)) throw new Error('Invalid storage name.');
  const dir = join(realpathSync(homedir()), name.endsWith('.key') ? '.vertex-horizon-keys' : '.vertex-defense');
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe defense storage directory.');
    checkPrivate(stat);
  }
  return join(dir, name);
}

export class InputChanged extends Error {}

function readBytes(file: string, max: number, privateFile: boolean) {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > max)
    throw new Error('Expected a regular, unlinked file within the size limit.');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size)
      throw new InputChanged('File changed during inspection.');
    if (privateFile) checkPrivate(stat);
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) throw new InputChanged('File changed while reading.');
      offset += n;
    }
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new InputChanged('File changed while reading.');
    return buf;
  } finally { closeSync(fd); }
}

export function inputPath(name: string, extensions: RegExp) {
  if (isAbsolute(name) || !extensions.test(name) || /[:\x00-\x1f]/.test(name) ||
      name.split(/[\\/]/).some(p => p.startsWith('.') && p !== '.'))
    throw new Error('Choose a non-hidden, workspace-relative input file of the supported type.');
  const root = realpathSync(process.cwd());
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split(sep).some(p => p.startsWith('.')))
    throw new Error('Input is outside this workspace.');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error('Linked inputs are not supported.');
  }
  if (relative(root, realpathSync(path)) !== rel) throw new Error('Unstable input path.');
  return path;
}

export function readInputBytes(name: string, extensions: RegExp, max: number) {
  return readBytes(inputPath(name, extensions), max, false);
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function readInput(name: string, extensions: RegExp, max: number) {
  return decoder.decode(readInputBytes(name, extensions, max)).replace(/^\uFEFF/, '');
}

export function readPrivate(name: string, max: number) {
  try { return decoder.decode(readBytes(dataPath(name), max, true)); }
  catch (e: any) { if (e.code !== 'ENOENT') throw e; }
}

// Publish a complete file. An install cannot replace an existing artifact.
export function publish(name: string, text: string, replace = false) {
  const destination = dataPath(name, true);
  const temp = dataPath(randomUUID() + (name.endsWith('.key') ? '.key' : '.json'));
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (replace) renameSync(temp, destination);
    else linkSync(temp, destination);
  } finally {
    try { unlinkSync(temp); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function acquire(workspace: string, label = 'Horizon') {
  const name = workspace + '.lock';
  const busy = () => new Error(label + ' is locked. Wait for the active session to finish.');
  const create = () => publish(name, String(process.pid));
  try { create(); }
  catch (error: any) {
    if (error.code !== 'EEXIST') throw error;
    // Serialize recovery and re-read the owner under the recovery lock. A
    // crashed client must not block tomorrow's resume. Signal 0 checks liveness only.
    const recovery = workspace + '-reclaim.lock';
    try { publish(recovery, String(process.pid)); }
    catch { throw busy(); }
    try {
      const owner = Number(readPrivate(name, 32));
      if (!Number.isSafeInteger(owner) || owner <= 0) throw busy();
      let exited = false;
      try { process.kill(owner, 0); } catch (check: any) { exited = check.code === 'ESRCH'; }
      if (!exited) throw busy();
      unlinkSync(dataPath(name));
      try { create(); } catch { throw busy(); }
    } finally { unlinkSync(dataPath(recovery)); }
  }
  return () => unlinkSync(dataPath(name));
}
