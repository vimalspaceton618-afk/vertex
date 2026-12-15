import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'node:path';
import { acquire, inputPath, sha256, workspaceId, type Consent } from './storage.js';
import { forgetCase, readCase, writeCase } from './checkpoint.js';
import { formatDefense, startDetector, type Correlator } from './sentinel.js';

const chunkSize = 96 * 1024;
const maxLineBytes = 65536;
const decoder = new TextDecoder('utf-8', { fatal: true });
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const tailHash = (buf: Buffer) => sha256(buf.toString('base64'));
type Position = {
  id: string; offset: number; generation: number; line: number; tail: string; partial: number; oversized: boolean;
};

// Revalidate the file on every open. A watch on a single inode would silently
// stop following the named log after a rename and replacement.
function openLog(name: string) {
  const path = inputPath(name, /\.jsonl$/i);
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) throw new Error('Choose an ordinary, unlinked JSONL log.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino)
      throw new Error('Log identity changed during inspection.');
    return { fd, size: stat.size, id: [stat.dev, stat.ino, stat.birthtimeMs].join(':') };
  } catch (e) { closeSync(fd); throw e; }
}

function bytes(fd: number, offset: number, length: number) {
  const data = Buffer.alloc(length);
  const count = readSync(fd, data, 0, length, offset);
  if (count !== length) throw new Error('Log changed during a read. Restart the watch to check coverage.');
  return data;
}

export class LogCursor {
  private readonly workspace = workspaceId();
  private id?: string;
  private offset = 0;
  private generation = 1;
  private line = 1;
  private tail: Buffer = Buffer.alloc(0);
  private partial: Buffer = Buffer.alloc(0);
  private oversized = false;
  private missing = false;
  private restart?: Position;

  constructor(private readonly file: string, private readonly detector: Correlator) {}

  position(): Position {
    if (!this.id) throw new Error('Log has not been opened.');
    return { id: this.id, offset: this.offset, generation: this.generation, line: this.line,
      tail: tailHash(this.tail), partial: this.partial.length, oversized: this.oversized };
  }

  restore(pos: Position) {
    if (!pos || ![pos.offset, pos.generation, pos.line, pos.partial].every(count) || !pos.line || !pos.generation ||
        pos.partial > Math.min(pos.offset, maxLineBytes) || typeof pos.id !== 'string' || !pos.id ||
        !/^[a-f0-9]{64}$/.test(pos.tail) || typeof pos.oversized !== 'boolean' || (pos.oversized && pos.partial))
      throw new Error('Invalid Sentinel log position.');
    this.id = pos.id;
    this.offset = pos.offset;
    this.line = pos.line;
    this.generation = pos.generation;
    this.oversized = pos.oversized;
    this.restart = pos;
  }

  poll() {
    if (this.workspace !== workspaceId()) throw new Error('Workspace changed. Start a new watch.');
    let log;
    try { log = openLog(this.file); }
    catch (error: any) {
      if (error.code !== 'ENOENT' || !this.id) throw error;
      const waiting = !this.missing;
      this.missing = true;
      return { more: false, waiting };
    }
    const {fd, size, id} = log;
    try {
      let replaced = this.id !== undefined && (id !== this.id || size < this.offset);
      if (!replaced && this.restart) {
        const length = Math.min(this.offset, 256);
        this.tail = bytes(fd, this.offset - length, length);
        replaced = tailHash(this.tail) !== this.restart.tail;
        // Recover an unfinished UTF-8 line from the verified file, never store its text.
        const n = this.restart.partial;
        if (!replaced && n) this.partial = bytes(fd, this.offset - n, n);
      } else if (!replaced && this.tail.length) {
        replaced = !bytes(fd, this.offset - this.tail.length, this.tail.length).equals(this.tail);
      }
      const resumed = this.missing;
      this.missing = false;
      const discarded = replaced && (this.partial.length > 0 || this.oversized || Boolean(this.restart?.partial));
      this.restart = undefined;
      if (replaced) {
        this.generation++;
        this.offset = 0;
        this.line = 1;
        this.partial = this.tail = Buffer.alloc(0);
        this.oversized = false;
      }
      this.id = id;
      const data = bytes(fd, this.offset, Math.min(size - this.offset, chunkSize));
      this.offset += data.length;
      // Detect copy-truncate even if the file has already grown past the old offset.
      if (data.length) this.tail = Buffer.concat([this.tail, data]).subarray(-256);
      const input = Buffer.concat([this.partial, data]);
      let start = 0;
      const lines: string[] = [];
      for (let end = input.indexOf(10); end >= 0; end = input.indexOf(10, start)) {
        const raw = input.subarray(start, end);
        start = end + 1;
        if (this.oversized || raw.length > maxLineBytes) lines.push('invalid');
        else {
          try { lines.push(decoder.decode(raw)); }
          catch { lines.push('invalid'); }
        }
        this.oversized = false;
      }
      this.oversized ||= input.length - start > maxLineBytes;
      this.partial = this.oversized ? Buffer.alloc(0) : Buffer.from(input.subarray(start));
      const report = lines.length ? this.detector.ingest(lines, this.line, this.generation) : undefined;
      this.line += lines.length;
      return { more: this.offset < size, generation: this.generation, advanced: data.length > 0 || replaced,
        replaced, discarded, resumed, report };
    } finally { closeSync(fd); }
  }
}

const emptyTotals = () => ({ processed: 0, skipped: 0, duplicate: 0, late: 0, totalFindings: 0, urgent: 0 });
type Totals = ReturnType<typeof emptyTotals>;
type SavedWatch = {
  version: 1; position: Position; detector: ReturnType<Correlator['snapshot']>;
  totals: Totals; urgentRef: string;
};
type Emit = (text: string) => void | Promise<void>;

function watchId(file: string) {
  if (!file || !/\.jsonl$/i.test(file)) throw new Error('Choose a workspace JSONL file.');
  return 'watch-' + sha256(JSON.stringify([workspaceId(), resolve(file)]));
}

function loadWatch(id: string) {
  const saved = readCase(id);
  if (!saved) return;
  if (saved.legacy) throw new Error('Sentinel requires an encrypted watch checkpoint.');
  const data: SavedWatch = JSON.parse(saved.text);
  if (data?.version !== 1 || !data.totals || !data.position || !data.detector ||
      Object.keys(data.totals).length !== Object.keys(emptyTotals()).length ||
      !Object.keys(emptyTotals()).every(key => count(data.totals[key as keyof Totals])) ||
      typeof data.urgentRef !== 'string' || (data.urgentRef &&
      !/^\nUrgent evidence · file \d+ line \d+ and file \d+ line \d+$/.test(data.urgentRef)))
    throw new Error('Invalid Sentinel watch checkpoint.');
  return { data, keyId: saved.keyId };
}

function summary(t: Totals, urgentRef: string) {
  return 'Watch total · ' + t.processed + ' accepted · ' + t.totalFindings + ' signals · ' +
    t.urgent + ' urgent · ' + t.skipped + ' skipped · ' + t.duplicate + ' duplicate · ' + t.late + ' late' + urgentRef;
}

export async function manageWatch(file: string, forget: boolean, consent: Consent, signal: AbortSignal, json = false) {
  signal.throwIfAborted();
  const id = watchId(file);
  const unlock = forget ? acquire(id, 'Sentinel') : undefined;
  const result = (message: string) => json ? JSON.stringify({ message }) : message;
  try {
    const saved = loadWatch(id);
    if (!saved) return result('No saved watch for this log.');
    const { totals, position, urgentRef } = saved.data;
    if (!forget) return json ? JSON.stringify({ generation: position.generation, offset: position.offset, totals, urgentRef })
      : 'Encrypted watch · file ' + position.generation + ' · byte ' + position.offset + '\n' + summary(totals, urgentRef);
    if (!await consent('Delete this Sentinel watch checkpoint and key? The original log will be preserved.'))
      return result('Kept Sentinel watch.');
    signal.throwIfAborted();
    forgetCase(id, false);
    return result('Removed Sentinel watch. Original log preserved.');
  } finally { unlock?.(); }
}

export async function watchLog(file: string, consent: Consent, signal: AbortSignal,
    emit: Emit, json = false, persist = false) {
  if (!file) throw new Error('Usage: defend --watch [--persist] <workspace.jsonl>');
  signal.throwIfAborted();
  const root = workspaceId();
  closeSync(openLog(file).fd);
  const id = persist ? watchId(file) : undefined;
  const unlock = id ? acquire(id, 'Sentinel') : undefined;
  try {
    const saved = id ? loadWatch(id) : undefined;
    if (id && !saved) {
      if (!await consent('Save encrypted Sentinel progress, recent ID tokens and counters in your home directory? ' +
          'Use --watch --persist again to resume this log. No network or background service.'))
        throw new Error('Watch persistence declined.');
      signal.throwIfAborted();
    }
    const detector = await startDetector(consent, signal, true, persist);
    if (root !== workspaceId()) throw new Error('Workspace changed before monitoring began.');
    const cursor = new LogCursor(file, detector);
    const totals = saved?.data.totals ?? emptyTotals();
    let urgentRef = saved?.data.urgentRef ?? '';
    let keyId = saved?.keyId;
    if (saved) {
      cursor.restore(saved.data.position);
      detector.restore(saved.data.detector);
      await emit(json ? JSON.stringify({ event: 'restored', totals, urgentRef, generation: saved.data.position.generation,
        offset: saved.data.position.offset }) : 'Restored encrypted Sentinel watch\n' + summary(totals, urgentRef));
    }

    // Checkpoint after output acknowledgement. Coalesce large backlogs so we don't
    // serialize the entire ID window for every 96 KiB read. A crash can replay
    // uncommitted output. The committed counters and cursor always move together.
    let unsaved = 0;
    const save = () => {
      if (!id || !unsaved) return;
      const state: SavedWatch = { version: 1, position: cursor.position(), detector: detector.snapshot(), totals, urgentRef };
      keyId = writeCase(id, JSON.stringify(state), keyId ? 'update' : 'create', keyId);
      unsaved = 0;
    };
    const status = (event: string, message: string) => emit(json ? JSON.stringify({ event, message }) : message);
    await status('watching', 'Sentinel watching locally · Ctrl+C in the shell or Esc in Vertex to stop' +
      (id ? ' · encrypted recovery' : '') + (saved && !json ? '\n' + summary(totals, urgentRef) : ''));
    while (!signal.aborted) {
      const batch = cursor.poll();
      if (batch.waiting) await status('waiting', 'Log missing. Waiting for the file to return.');
      if (batch.replaced) await status('rotation', 'Following file ' + batch.generation +
        (batch.discarded ? ' · unfinished line discarded' : ''));
      else if (batch.resumed) await status('resumed', 'Log available again.');
      if (batch.report) {
        const report = batch.report;
        for (const key of Object.keys(totals) as (keyof Totals)[]) totals[key] += report[key];
        const urgent = report.findings.find(f => f.priority === 'urgent');
        if (urgent) urgentRef = '\nUrgent evidence · file ' + urgent.firstGeneration + ' line ' +
          urgent.firstLine + ' and file ' + urgent.generation + ' line ' + urgent.line;
        await emit(json ? JSON.stringify({ event: 'batch', generation: batch.generation, ...report, totals })
          : 'Watching · file ' + batch.generation + '\n' + summary(totals, urgentRef) + '\n' + formatDefense(report));
      }
      if (id && (batch.advanced || (!keyId && batch.generation))) unsaved++;
      if (!batch.more || unsaved >= 64 || batch.replaced) save();
      try { await wait(batch.more ? 0 : 1000, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    save();
    return json ? JSON.stringify({ event: 'stopped', totals }) : 'Sentinel watch stopped.\n' + summary(totals, urgentRef);
  } finally { unlock?.(); }
}
