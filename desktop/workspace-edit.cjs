const { randomUUID } = require('node:crypto');
const { open, lstat, realpath, rename, unlink } = require('node:fs/promises');
const { dirname, extname, isAbsolute, join, relative, resolve, sep } = require('node:path');

const sourceExtensions = new Set('.js .jsx .cjs .mjs .ts .tsx .cts .mts .py .rs .go .c .cpp .h .hpp .java .cs .html .css .md'.split(' '));
const maxBytes = 24_000;

function fileIdentity(stat) {
  return stat.dev + ':' + stat.ino;
}

async function readSource(workspace, file) {
  const root = await realpath(workspace);
  const name = relative(resolve(workspace), resolve(file));
  if (!name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep) ||
      name.split(sep).some(part => part.startsWith('.') || part.includes(':')) ||
      !sourceExtensions.has(extname(name).toLowerCase())) {
    throw new Error('Select a supported source file inside the workspace.');
  }
  file = join(root, name);
  if (await realpath(file) !== file) throw new Error('Linked source paths are unsupported.');
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > maxBytes) {
    throw new Error('Select a regular source file under 24 KB.');
  }
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1n) {
      throw new Error('The selected source path changed.');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat({ bigint: true });
    if (bytesRead > maxBytes || BigInt(bytesRead) !== after.size || after.mtimeNs !== stat.mtimeNs ||
        buffer.subarray(0, bytesRead).includes(0) ||
        await realpath(file) !== join(root, name)) {
      throw new Error('The file changed or is not a supported text file.');
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    return { root, name, file, text, stat, id: fileIdentity(stat) };
  } finally {
    await handle.close();
  }
}

function previewEdit(source, response) {
  let data;
  try {
    data = JSON.parse(response);
  } catch {
    throw new Error('DeepSeek did not return a valid edit. Try a more specific task.');
  }
  if (typeof data?.find !== 'string' || !data.find || typeof data.replace !== 'string') {
    throw new Error('DeepSeek did not return a usable edit.');
  }
  const eol = source.includes('\r\n') && !source.replaceAll('\r\n', '').includes('\n') ? '\r\n' : '\n';
  const normalize = value => value.replace(/\r?\n/g, eol);
  const find = normalize(data.find);
  const replacement = normalize(data.replace);
  const start = source.indexOf(find);
  if (start < 0 || source.indexOf(find, start + 1) >= 0 || find === replacement ||
      replacement.includes('\0')) {
    throw new Error('The proposed edit does not match one unique section of the source.');
  }
  const updated = source.slice(0, start) + replacement + source.slice(start + find.length);
  if (Buffer.byteLength(updated) > maxBytes) throw new Error('The proposed edit exceeds the file size limit.');
  return { find, replacement, updated, summary: typeof data.summary === 'string' ? data.summary.slice(0, 2000) : '' };
}

async function applyEdit(snapshot, edit, recordReplacement) {
  const assertUnchanged = async () => {
    const current = await readSource(snapshot.root, snapshot.file);
    if (current.text !== snapshot.text || current.stat.ino !== snapshot.stat.ino ||
        current.stat.dev !== snapshot.stat.dev || current.stat.mode !== snapshot.stat.mode) {
      throw new Error('The source changed since review. Select it again and generate a fresh edit.');
    }
  };
  await assertUnchanged();
  const temp = join(dirname(snapshot.file), '.vertex-edit-' + randomUUID());
  const mode = Number(snapshot.stat.mode & 0o777n);
  const handle = await open(temp, 'wx', mode);
  try {
    try {
      await handle.chmod(mode);
      await handle.writeFile(edit.updated, 'utf8');
      if (recordReplacement) await recordReplacement(fileIdentity(await handle.stat({ bigint: true })));
    } finally {
      await handle.close();
    }
    await assertUnchanged();
    await rename(temp, snapshot.file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

module.exports = { readSource, previewEdit, applyEdit };
