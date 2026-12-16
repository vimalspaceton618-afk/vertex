import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { forgetCase, readCase, writeCase } from './checkpoint.js';
import { clearMonitorStatus, monitorStatus } from './monitor-state.js';
import { acquire, InputChanged, inputPath, safeText, sha256, workspaceId, type Consent } from './storage.js';
import { analyzeTimeline, formatTimeline, incidentLine, timelineFiles, timelineManifest, timelineTool } from './timeline.js';

type Scope = ReturnType<typeof timelineManifest>;
type Report = ReturnType<typeof analyzeTimeline>;
type Position = { feed: string; bytes: number; digest: string; partial: boolean };
type Priority = 'urgent' | 'review';
type Incident = [line: number, priority: Priority, signature: string, opened: number, updated: number];
type Change = { id: string; revision: number; event: 'opened' | 'escalated' | 'downgraded' | 'updated' | 'unlinked' };
type Snapshot = {
  version: 1; scope: string; positions: Position[]; revision: number; capturedAt: string;
  report: Report; incidents: Incident[]; history: Change[]; changes: number;
};
type Worker = { pulse: (waiting: boolean) => Promise<void>; finish: (failed: boolean) => void };
const HEX = /^[a-f0-9]{64}$/;

export function timelineId(file: string) {
  if (!file || !/\.json$/i.test(file)) throw new Error('Choose a timeline manifest ending in .json.');
  return 'timeline-' + sha256(JSON.stringify([workspaceId(), resolve(file)]));
}

function load(id: string) {
  const saved = readCase(id);
  if (!saved) return;
  if (saved.legacy) throw new Error('An encrypted timeline checkpoint is required.');
  const data: Snapshot = JSON.parse(saved.text);
  if (data?.version !== 1 || !HEX.test(data.scope) || data.report?.tool !== timelineTool ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 || !Array.isArray(data.positions) ||
      ![2,3].includes(data.positions.length) || !data.positions.every(p => HEX.test(p.digest) &&
        Number.isSafeInteger(p.bytes) && p.bytes >= 0 && typeof p.partial === 'boolean') ||
      !Array.isArray(data.incidents) || data.incidents.length !== data.report.totalFindings ||
      !Array.isArray(data.history) || data.history.length > 50)
    throw new Error('Invalid timeline checkpoint.');
  return {data, keyId: saved.keyId};
}

function required(id: string) {
  const saved = load(id);
  if (!saved) throw new Error('No saved timeline. Start --timeline --watch --persist or --timeline --background first.');
  return saved;
}

function metadata(scope: Scope) {
  return JSON.stringify(scope.inputs.map(({file}) => {
    const stat = lstatSync(inputPath(file, /\.jsonl$/i), {bigint: true});
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Choose regular, unlinked timeline exports.');
    return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].map(String);
  }));
}

function pinned(file: string, expected: string) {
  const scope = timelineManifest(file);
  if (scope.digest !== expected) throw new Error('Timeline manifest changed. Preserve the original and start a separate watch.');
  return scope;
}

// The worker receives the fingerprint approved by the interactive parent.
// A manifest edit must never redirect an existing watch to a different input.
export async function approveTimeline(file: string, duration: string | undefined, consent: Consent, signal: AbortSignal) {
  signal.throwIfAborted();
  const id = timelineId(file);
  const scope = timelineManifest(file);
  const saved = load(id);
  if (saved && saved.data.scope !== scope.digest) throw new Error('Saved timeline manifest changed. Use a new manifest path.');
  metadata(scope);
  const names = scope.inputs.map(item => item.feed + ' ' + JSON.stringify(safeText(item.file))).join('\n');
  const mode = duration ? 'in the background for up to ' + duration + ' even after Vertex closes' : 'until stopped';
  if (!await consent('Monitor these append-only exports ' + mode + '?\n' + names +
      '\nSave encrypted incident history and evidence fingerprints locally. No model, network or containment actions.'))
    throw new Error('Timeline monitoring declined.');
  signal.throwIfAborted();
  if (id !== timelineId(file)) throw new Error('Workspace changed before monitoring began.');
  pinned(file, scope.digest);
  return scope.digest;
}

function capture(file: string, scope: Scope, signal: AbortSignal) {
  const before = metadata(scope);
  const files = timelineFiles(scope, signal);
  if (before !== metadata(scope)) throw new InputChanged('Exports changed during capture.');
  pinned(file, scope.digest);
  const positions = files.map(({feed, bytes}) => ({
    feed, bytes: bytes.length, digest: sha256(bytes), partial: !!bytes.length && bytes.at(-1) !== 10
  }));
  return { files, positions, stamp: before };
}

function appendOnly(snapshot: ReturnType<typeof capture>, prior: Snapshot) {
  if (prior.positions.length !== snapshot.files.length) throw new Error('Timeline feeds changed.');
  for (const [i, old] of prior.positions.entries()) {
    const {feed, bytes} = snapshot.files[i];
    if (feed !== old.feed || bytes.length < old.bytes || sha256(bytes.subarray(0, old.bytes)) !== old.digest)
      throw new Error('Earlier ' + feed + ' evidence changed. Watch stopped. Preserve the exports and investigate before restarting.');
  }
}

// Re-evaluate event time on append. A delayed denial, approval or alert may
// change an older incident, or move evidence to a more recent sign-in.
function advance(scope: string, snapshot: ReturnType<typeof capture>, prior?: Snapshot): Snapshot {
  const revision = (prior?.revision ?? 0) + 1;
  const previous = new Map(prior?.incidents.map(item => [item[0], item]));
  const incidents: Incident[] = [];
  const changes: Change[] = [];
  const report = analyzeTimeline(snapshot.files, {
    observe(line, priority, signature) {
      const old = previous.get(line);
      previous.delete(line);
      if (old && old[1] === priority && old[2] === signature) { incidents.push(old); return; }
      const event = !old ? 'opened' : old[1] === priority ? 'updated' :
        priority === 'urgent' ? 'escalated' : 'downgraded';
      changes.push({id: 'S' + line, revision, event});
      incidents.push([line, priority, signature, old?.[3] ?? revision, revision]);
    }
  });
  for (const line of previous.keys()) changes.push({id: 'S' + line, revision, event: 'unlinked'});
  return { version: 1, scope, positions: snapshot.positions, revision, capturedAt: new Date().toISOString(),
    report, incidents, changes: (prior?.changes ?? 0) + changes.length,
    history: [...(prior?.history ?? []), ...changes].slice(-50) };
}

function summary(data: Snapshot) {
  return { revision: data.revision, capturedAt: data.capturedAt, totalFindings: data.report.totalFindings,
    urgent: data.report.urgent, skipped: data.report.skipped, changes: data.changes,
    unfinished: data.positions.filter(p=>p.partial).map(p=>p.feed) };
}

function heading(data: Snapshot) {
  const info = summary(data);
  return 'Timeline revision ' + info.revision + ' · ' + info.capturedAt + ' · ' + info.changes + ' changes' +
    (info.unfinished.length ? '\nWaiting for complete lines in ' + info.unfinished.join(', ') : '');
}

function render(data: Snapshot, json: boolean, event: string, report = data.report) {
  const history = data.history.filter(c => {
    if (event === 'snapshot') return c.revision === data.revision;
    if (event === 'incident') return c.id === 'S' + incidentLine(report.findings[0]);
    return true;
  });
  if (json) {
    const byLine = new Map(data.incidents.map(row => [row[0], row]));
    const findings = report.findings.map(f => {
      const line = incidentLine(f);
      const item = byLine.get(line)!;
      return {id: 'S' + line, opened: item[3], updated: item[4], ...f};
    });
    return JSON.stringify({event, ...summary(data), history, ...report, findings});
  }
  return [heading(data), ...history.map(c=>'r' + c.revision + ' · ' + c.id + ' · ' + c.event),
    formatTimeline(report, true)].join('\n');
}

export async function watchTimeline(file: string, consent: Consent, signal: AbortSignal,
    emit: (text: string) => void | Promise<void>, json = false, persist = false,
    worker?: Worker & { scope: string }) {
  signal.throwIfAborted();
  const id = timelineId(file);
  const scope = worker?.scope ?? (persist ? await approveTimeline(file, undefined, consent, signal) : timelineManifest(file).digest);
  const unlock = persist ? acquire(id, 'Timeline watch') : undefined;
  let failed = true;
  try {
    const saved = persist ? load(id) : undefined;
    let prior = saved?.data, keyId = saved?.keyId;
    if (prior && prior.scope !== scope) throw new Error('Saved timeline manifest changed.');
    let stamp = '', checked = 0, waiting = false, first = true;
    while (!signal.aborted) {
      if (timelineId(file) !== id) throw new Error('Workspace changed during monitoring.');
      let snapshot: ReturnType<typeof capture> | undefined;
      let unavailable = false;
      try {
        const inputs = pinned(file, scope);
        // Idle checks use metadata. Rehash all bytes periodically even if metadata looks unchanged.
        if (first || waiting || performance.now() - checked >= 30000 || metadata(inputs) !== stamp)
          snapshot = capture(file, inputs, signal);
      } catch (error: any) {
        if (error instanceof InputChanged || (!first && error.code === 'ENOENT')) unavailable = true;
        else throw error;
      }
      if (unavailable !== waiting) {
        const message = unavailable ? 'Waiting for stable timeline exports.' : 'Timeline exports available.';
        await emit(json ? JSON.stringify({event: unavailable ? 'waiting' : 'resumed', message}) : message);
        waiting = unavailable;
      }
      if (snapshot) {
        const changed = !prior || JSON.stringify(prior.positions) !== JSON.stringify(snapshot.positions);
        if (changed) {
          if (prior) appendOnly(snapshot, prior);
          const next = advance(scope, snapshot, prior);
          if (persist) keyId = writeCase(id, JSON.stringify(next), keyId ? 'update' : 'create', keyId);
          prior = next;
          await emit(render(next, json, 'snapshot'));
        } else if (first && prior) await emit(render(prior, json, 'restored'));
        stamp = snapshot.stamp;
        checked = performance.now();
        first = false;
      }
      if (!first && worker) await worker.pulse(waiting);
      try { await wait(1000, undefined, {signal}); }
      catch (error) { if (!signal.aborted) throw error; }
    }
    failed = false;
    return json ? JSON.stringify({event:'stopped', ...(prior && summary(prior))}) : 'Timeline watch stopped.';
  } finally {
    try { worker?.finish(failed); } finally { unlock?.(); }
  }
}

type Receipt = { version: 1; id: string; revision: number; approvedAt: string; fingerprint: string };
const receiptId = (id: string) => id + '-plan';

function receipt(id: string) {
  const saved = readCase(receiptId(id));
  if (!saved) return;
  const value: Receipt = JSON.parse(saved.text);
  if (saved.legacy || value?.version !== 1 || !/^S[1-9]\d{0,5}$/.test(value.id) || !HEX.test(value.fingerprint) ||
      !Number.isSafeInteger(value.revision) || !Number.isFinite(Date.parse(value.approvedAt)))
    throw new Error('Invalid timeline plan receipt.');
  return {value, keyId: saved.keyId};
}

function fingerprint(saved: ReturnType<typeof required>) {
  const {scope, positions, revision} = saved.data;
  return sha256(JSON.stringify([timelineTool, saved.keyId, revision, scope, positions]));
}

// Always re-read full bytes for an operator decision. Metadata and the worker's
// heartbeat are insufficient to attest to the evidence behind a plan.
function inspect(file: string, saved: ReturnType<typeof required>, signal: AbortSignal) {
  signal.throwIfAborted();
  const scope = timelineManifest(file);
  if (scope.digest !== saved.data.scope) return {state: 'changed', message: 'Timeline manifest changed.'} as const;
  const snapshot = capture(file, scope, signal);
  if (JSON.stringify(saved.data.positions) !== JSON.stringify(snapshot.positions))
    return {state: 'changed', message: 'Export bytes changed since the saved revision.'} as const;
  if (snapshot.positions.some(p=>p.partial))
    return {state: 'incomplete', message: 'An export ends with an unfinished record.'} as const;
  return {state: 'match', message: 'Manifest and all export bytes match the saved revision.', files: snapshot.files} as const;
}

export function verifyTimeline(file: string, signal: AbortSignal, json: boolean, pause?: (reason: string) => void) {
  const id = timelineId(file);
  const saved = required(id);
  const {state, message} = inspect(file, saved, signal);
  if (state !== 'match') pause?.('evidence-' + state);
  const plan = receipt(id)?.value;
  const approval = plan && {id: plan.id, revision: plan.revision, approvedAt: plan.approvedAt,
    current: state === 'match' && plan.fingerprint === fingerprint(saved)};
  return json ? JSON.stringify({state, message, ...summary(saved.data), approval, actionsTaken: 0}) :
    [heading(saved.data), message, ...(approval ? ['Last plan · ' + approval.id + ' · revision ' + approval.revision +
      (approval.current ? ' · matches this evidence' : ' · stale, review again')] : [])].join('\n');
}

export function timelineStatus(file: string, alerts: boolean, json: boolean) {
  const id = timelineId(file);
  const saved = load(id);
  if (!saved) return json ? JSON.stringify({state:'inactive'}) : 'No saved timeline watch.';
  if (alerts) return render(saved.data, json, 'alerts');
  const background = monitorStatus(id);
  const info = summary(saved.data);
  return json ? JSON.stringify({...info, background}) :
    [heading(saved.data), info.totalFindings + ' timelines · ' + info.urgent + ' urgent · ' + info.skipped + ' skipped',
      'Background · ' + background.state + (background.checkedAt ? ' · last check ' + background.checkedAt +
      ' · deadline ' + background.expiresAt : '')].join('\n');
}

export function listIncidents(file: string, page: number, json: boolean) {
  const {data} = required(timelineId(file));
  const pages = Math.max(1, Math.ceil(data.incidents.length / 50));
  if (!Number.isInteger(page) || page < 1 || page > pages)
    throw new Error('Choose an incident page from 1 to ' + pages + '.');
  // The index is stored in event order. Use the same ordering as --alerts.
  const newest = data.incidents.slice().reverse();
  const ordered = [...newest.filter(i => i[1] === 'urgent'), ...newest.filter(i => i[1] === 'review')];
  const incidents = ordered.slice((page - 1) * 50, page * 50).map(([line,priority,,opened,updated]) =>
    ({id: 'S' + line, priority, opened, updated}));
  if (json) return JSON.stringify({...summary(data), page, pages, incidents});
  return [heading(data), 'Incident index · page ' + page + '/' + pages,
    ...incidents.map(i => i.id + ' · ' + i.priority + ' · opened r' + i.opened + ' · updated r' + i.updated),
    'Use --timeline --incident <id> with the same manifest to review evidence.'].join('\n');
}

export async function forgetTimeline(file: string, consent: Consent, signal: AbortSignal, json: boolean) {
  const id = timelineId(file);
  const unlock = acquire(id, 'Timeline watch');
  try {
    const release = acquire(receiptId(id), 'Timeline plan');
    try {
      required(id);
      const approved = receipt(id);
      if (!await consent('Delete the local timeline history, plan receipt and keys? Original exports will be preserved.'))
        return json ? JSON.stringify({state:'kept'}) : 'Kept timeline history.';
      signal.throwIfAborted();
      clearMonitorStatus(id);
      if (approved) forgetCase(receiptId(id), false);
      forgetCase(id, false);
      return json ? JSON.stringify({state:'removed'}) : 'Removed local timeline history. Exports preserved.';
    } finally { release(); }
  } finally { unlock(); }
}

// No command execution or external dispatch. A receipt only records approval
// of the displayed checklist for this exact checkpoint and evidence set.
export async function reviewIncident(file: string, incident: string, plan: boolean, consent: Consent,
    signal: AbortSignal, json: boolean) {
  if (!/^S[1-9]\d{0,5}$/.test(incident)) throw new Error('Use an incident ID from --timeline --alerts, such as S6.');
  const id = timelineId(file);
  const saved = required(id);
  const checked = inspect(file, saved, signal);
  if (checked.state !== 'match') throw new Error(checked.message);
  const line = Number(incident.slice(1));
  const report = analyzeTimeline(checked.files, {select: line, observe() {}});
  if (!report.findings.length) throw new Error('No current incident with that ID. Check --timeline --alerts.');
  if (!plan) return render(saved.data, json, 'incident', report);
  if (report.skipped) throw new Error('Review skipped rows before approving a plan. Use a corrected export and a new manifest.');
  const finding = report.findings[0];
  const checklist = [
    'Preserve the cited evidence. Confirm ownership, business impact and the incident lead’s authority.',
    ...finding.next,
    'If unauthorized, ask the authorized administrator to revoke only the affected session.',
    ...(finding.alerts ? ['Have the endpoint team assess whether temporary isolation is justified.'] : []),
    'Record the prior access state. Restore authorized access with the owner and confirm normal activity before closure.'
  ];
  const preview = 'Containment plan for ' + incident + ' · revision ' + saved.data.revision + ' · ' + finding.priority +
    (finding.matchedSession ? ' · session matched' : ' · no session ID, verify the association') +
    '\n' + finding.evidence.map(e=>e.timestamp + ' ' + e.feed + ' line ' + e.line + ' ' + e.outcome).join('\n') +
    '\n' + checklist.join('\n');
  if (!await consent(preview + '\nApprove this plan for human review and replace the last local approval receipt? ' +
      'No commands, account changes or messages will be sent.'))
    return json ? JSON.stringify({state:'declined', actionsTaken:0}) : 'Plan declined. No actions taken.';
  signal.throwIfAborted();
  const release = acquire(receiptId(id), 'Timeline plan');
  try {
    const prior = receipt(id);
    if (timelineId(file) !== id || fingerprint(required(id)) !== fingerprint(saved) ||
        inspect(file, saved, signal).state !== 'match')
      throw new Error('Evidence changed during approval. No receipt saved. Review again.');
    const value: Receipt = {version:1, id:incident, revision:saved.data.revision,
      approvedAt:new Date().toISOString(), fingerprint:fingerprint(saved)};
    writeCase(receiptId(id), JSON.stringify(value), prior ? 'update' : 'create', prior?.keyId);
    return json ? JSON.stringify({state:'approved', id:incident, revision:value.revision, approvedAt:value.approvedAt,
      checklist, evidence:finding.evidence, actionsTaken:0}) : preview + '\nApproval recorded locally. No containment actions executed.';
  } finally { release(); }
}
