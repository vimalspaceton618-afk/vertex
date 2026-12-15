import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { inputPath, workspaceId, type Consent } from './storage.js';
import { formatDefense, startDetector, type Correlator } from './sentinel.js';

const chunkSize = 96 * 1024;
const maxLineBytes = 65536;
const decoder = new TextDecoder('utf-8', { fatal: true });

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

  constructor(private readonly file: string, private readonly detector: Correlator) {}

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
      const replaced = this.id !== undefined && (id !== this.id || size < this.offset ||
        !bytes(fd, this.offset - this.tail.length, this.tail.length).equals(this.tail));
      const resumed = this.missing;
      this.missing = false;
      const discarded = replaced && (this.partial.length > 0 || this.oversized);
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
      return { more: this.offset < size, generation: this.generation, replaced, discarded, resumed, report };
    } finally { closeSync(fd); }
  }
}

export async function watchLog(file: string, consent: Consent, signal: AbortSignal,
    emit: (text: string) => void | Promise<void>, json = false) {
  if (!file) throw new Error('Usage: defend --watch <workspace.jsonl>');
  signal.throwIfAborted();
  const root = workspaceId();
  closeSync(openLog(file).fd);
  const detector = await startDetector(consent, signal, true);
  if (root !== workspaceId()) throw new Error('Workspace changed before monitoring began.');
  const cursor = new LogCursor(file, detector);
  const status = (event: string, message: string) => emit(json ? JSON.stringify({ event, message }) : message);
  const totals = { processed: 0, skipped: 0, duplicate: 0, late: 0, totalFindings: 0, urgent: 0 };
  let urgentRef = '';
  const summary = () => 'Watch total · ' + totals.processed + ' accepted · ' + totals.totalFindings +
    ' signals · ' + totals.urgent + ' urgent · ' + totals.skipped + ' skipped · ' +
    totals.duplicate + ' duplicate · ' + totals.late + ' late' + urgentRef;
  await status('watching', 'Sentinel watching locally · Ctrl+C in the shell or Esc in Vertex to stop');
  while (!signal.aborted) {
    const batch = cursor.poll();
    if (batch.waiting) await status('waiting', 'Log missing. Waiting for the file to return.');
    if (batch.replaced) await status('rotation', 'Following file ' + batch.generation +
      (batch.discarded ? ' · unfinished line discarded' : ''));
    else if (batch.resumed) await status('resumed', 'Log available again.');
    if (batch.report && !signal.aborted) {
      const report = batch.report;
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += report[key];
      // The terminal replaces the previous frame. Keep an urgent evidence
      // reference visible when a later batch contains only routine events.
      const urgent = report.findings.find(f => f.priority === 'urgent');
      if (urgent) urgentRef = '\nUrgent evidence · file ' + urgent.firstGeneration + ' line ' +
        urgent.firstLine + ' and file ' + urgent.generation + ' line ' + urgent.line;
      await emit(json ? JSON.stringify({ event: 'batch', generation: batch.generation, ...report, totals })
        : 'Watching · file ' + batch.generation + '\n' + summary() + '\n' + formatDefense(report));
    }
    try { await wait(batch.more ? 0 : 1000, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }
  return json ? JSON.stringify({ event: 'stopped', totals }) : 'Sentinel watch stopped.\n' + summary();
}
