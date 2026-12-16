import { resolve } from 'node:path';
import { eventTime, validId } from './sentinel.js';
import { readInput } from './storage.js';

export const timelineTool = 'sentinel-timeline v1';
const feeds = ['signin', 'mfa', 'endpoint'] as const;
type Feed = typeof feeds[number];
type Outcome = 'failure' | 'success' | 'denied' | 'approved' | 'alert' | 'normal';
type Event = {
  feed: Feed; line: number; time: number; outcome: Outcome; key: string; hasSession: boolean;
};
type Anchor = {
  success: Event; failures: Event[]; denials: Event[]; approval?: Event; alerts: Event[];
};
const before = 300_000, after = 600_000, limit = 20;
const maxBytes = 16 * 1024 * 1024;
const invalidManifest = 'Use a version 1 JSON manifest with signin and at least one of mfa or endpoint.';

function manifest(file: string) {
  const raw = readInput(file, /\.json$/i, 8192);
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(invalidManifest); }
  if (data?.version !== 1 || !data.signin || !(data.mfa || data.endpoint) ||
      Object.keys(data).some(k => !['version', ...feeds].includes(k))) throw new Error(invalidManifest);
  const paths = new Set<string>();
  const inputs: {feed: Feed; file: string}[] = [];
  for (const feed of feeds) {
    const file = data[feed];
    if (file === undefined) continue;
    if (typeof file !== 'string' || !file) throw new Error(invalidManifest);
    const key = resolve(file).toLowerCase();
    if (paths.has(key)) throw new Error('Choose distinct timeline files.');
    paths.add(key);
    inputs.push({feed, file});
  }
  return inputs;
}

function parse(text: string, feed: Feed, line: number): {event: Event; id?: string} | undefined {
  if (text.length > 16384) return;
  let item;
  try { item = JSON.parse(text); } catch { return; }
  if (!item || typeof item !== 'object') return;
  const {account, source, session, tenant, recordId, timestamp, eventId} = item;
  if (!validId(account) || !validId(source) ||
      [tenant, session, recordId].some(id => id !== undefined && !validId(id))) return;
  const time = eventTime(timestamp);
  if (time === undefined) return;
  let outcome = item.outcome;
  if (eventId !== undefined) {
    if (feed !== 'signin' || (eventId !== 4624 && eventId !== 4625)) return;
    const expected = eventId === 4624 ? 'success' : 'failure';
    if (outcome !== undefined && outcome !== expected) return;
    outcome = expected;
  }
  const allowed = feed === 'signin' ? ['success','failure'] :
    feed === 'mfa' ? ['denied','approved'] : ['alert','normal'];
  if (!allowed.includes(outcome)) return;
  // Missing values match only other missing values. Never infer a session from a shared IP.
  const key = JSON.stringify([tenant, account, source, session]);
  return {event: {feed, line, time, outcome, key, hasSession: session !== undefined}, id: recordId};
}

function load(file: string, signal: AbortSignal) {
  const events: Event[] = [];
  let remaining = maxBytes, lines = 0;
  const coverage = manifest(file).map(({feed, file}) => {
    signal.throwIfAborted();
    const raw = readInput(file, /\.jsonl$/i, Math.min(remaining, 8 * 1024 * 1024));
    remaining -= Buffer.byteLength(raw);
    const ids = new Map<string, Event>();
    const stats = {feed, processed: 0, skipped: 0, duplicate: 0};
    let line = 0;
    for (const [text] of raw.matchAll(/[^\n]*(?:\n|$)/g)) {
      if (!text) break;
      if (++lines > 100000) throw new Error('Use at most 100,000 lines across timeline files.');
      line++;
      if (!text.trim()) continue;
      const parsed = parse(text, feed, line);
      if (!parsed) { stats.skipped++; continue; }
      const {event, id} = parsed;
      if (id) {
        const old = ids.get(id);
        if (old) {
          if (old.time !== event.time || old.key !== event.key || old.outcome !== event.outcome)
            throw new Error('Conflicting record ID in ' + feed + ' lines ' + old.line + ' and ' + line + '.');
          stats.duplicate++;
          continue;
        }
        ids.set(id, event);
      }
      stats.processed++;
      events.push(event);
    }
    if (!stats.processed && (stats.skipped || feed === 'signin'))
      throw new Error('No valid ' + feed + ' records. Check the timeline format.');
    return stats;
  });
  return {events, coverage};
}

// At equal times, process MFA before sign-ins and endpoint evidence after them.
// Preserve line order within a feed. A success consumes its preceding history.
const order = {mfa: 0, signin: 1, endpoint: 2};
const compare = (a: Event, b: Event) => a.time - b.time || order[a.feed] - order[b.feed] || a.line - b.line;

function correlate(events: Event[]) {
  const pending = new Map<string, Event[]>();
  const recent = new Map<string, Anchor>();
  const anchors: Anchor[] = [];
  const unlinkedDenials = new Set<Event>();
  const unlinkedAlerts: Event[] = [];
  for (const e of events.sort(compare)) {
    const {key, time, outcome} = e;
    if (outcome === 'normal') continue;
    if (outcome === 'alert') {
      const anchor = recent.get(key);
      if (anchor && time - anchor.success.time <= after) anchor.alerts.push(e);
      else unlinkedAlerts.push(e);
    } else if (outcome === 'success') {
      const prior = (pending.get(key) ?? []).filter(item => time - item.time <= before);
      pending.delete(key);
      const denials = prior.filter(item => item.outcome === 'denied');
      for (const denial of denials) unlinkedDenials.delete(denial);
      const anchor: Anchor = {
        success: e, denials, alerts: [], failures: prior.filter(item => item.outcome === 'failure'),
        approval: prior.filter(item => item.outcome === 'approved').at(-1)
      };
      recent.set(key, anchor);
      anchors.push(anchor);
    } else {
      if (outcome === 'denied') unlinkedDenials.add(e);
      const history = pending.get(key) ?? [];
      history.push(e);
      pending.set(key, history);
    }
  }
  // Keep separate samples so denials cannot crowd out unrelated endpoint alerts.
  const unmatchedEvidence = [...Array.from(unlinkedDenials).slice(-3), ...unlinkedAlerts.slice(-3)]
    .sort(compare).map(reference);
  return {anchors, unmatchedDenials: unlinkedDenials.size, unmatchedAlerts: unlinkedAlerts.length, unmatchedEvidence};
}

function reference({feed, line, time, outcome}: Event) {
  return {timestamp: new Date(time).toISOString(), feed, line, outcome};
}

function endpoints(events: Event[]) {
  return events.length < 2 ? events : [events[0], events[events.length - 1]];
}

function finding(anchor: Anchor, priority: 'review' | 'urgent') {
  const {success, failures, denials, approval, alerts} = anchor;
  const selected = [...endpoints(failures), ...endpoints(denials), ...(approval ? [approval] : []),
    success, ...endpoints(alerts)];
  const evidence = selected.sort(compare).map(reference);
  const next = ['Verify the session with the owner through a trusted channel.'];
  if (denials.length) next.push(priority === 'review'
    ? 'A later MFA approval matched the session. Confirm the retry was intentional.'
    : 'Compare the MFA challenges and sign-in with the identity provider audit trail.');
  if (alerts.length) next.push('Preserve the endpoint report and ask the device owner to validate the activity.');
  if (priority === 'urgent') next.push('If unauthorized, escalate to the incident lead for approved containment and recovery.');
  return {priority, matchedSession: success.hasSession, failures: failures.length, denials: denials.length,
    alerts: alerts.length, evidence, next};
}

export function timeline(file: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const {events, coverage} = load(file, signal);
  const {anchors, unmatchedDenials, unmatchedAlerts, unmatchedEvidence} = correlate(events);
  const skipped = coverage.reduce((sum, feed) => sum + feed.skipped, 0);
  const urgent: Anchor[] = [], review: Anchor[] = [];
  for (const anchor of anchors) {
    const {denials, alerts, approval, success} = anchor;
    if (!denials.length && !alerts.length) continue;
    // An approval never cancels an alert. Require a strictly later approval
    // and a common session reference even to lower a denial's review priority.
    const retry = !alerts.length && !skipped && success.hasSession && approval &&
      approval.time > denials[denials.length - 1].time;
    (retry ? review : urgent).push(anchor);
  }
  const findings = urgent.slice(-limit).reverse().map(a => finding(a, 'urgent'));
  const room = limit - findings.length;
  if (room) findings.push(...review.slice(-room).reverse().map(a => finding(a, 'review')));
  const totalFindings = urgent.length + review.length;
  return {tool: timelineTool, coverage, skipped, successes: anchors.length,
    unmatchedDenials, unmatchedAlerts, unmatchedEvidence,
    lookbackSeconds: before / 1000, followupSeconds: after / 1000,
    totalFindings, urgent: urgent.length, omitted: totalFindings - findings.length, findings,
    assessment: 'Check skipped and unmatched rows and review sign-ins separately. Correlation alone cannot establish compromise.',
    actionsTaken: 0};
}

function formatReference(e: ReturnType<typeof reference>) {
  return '  ' + e.timestamp + '  ' + e.feed + ' line ' + e.line + ' · ' + e.outcome;
}

function count(n: number, label: string) {
  return n + ' ' + label + (n === 1 ? '' : 's');
}

export function formatTimeline(report: ReturnType<typeof timeline>) {
  return [report.tool + ' · ' + count(report.successes, 'successful sign-in'),
    ...report.coverage.map(c => c.feed + ' · ' + c.processed + ' accepted · ' + c.skipped + ' skipped · ' + c.duplicate + ' duplicate'),
    'Unmatched · ' + count(report.unmatchedDenials, 'MFA denial') + ' · ' + count(report.unmatchedAlerts, 'endpoint alert'),
    ...report.unmatchedEvidence.map(formatReference),
    ...(report.unmatchedEvidence.length ? ['Check these events separately. Showing up to three recent examples per feed.'] : []),
    count(report.totalFindings, 'timeline') + ' · ' + report.urgent + ' urgent · ' + report.omitted + ' omitted',
    ...report.findings.flatMap((f, i) => [
      '#' + (i + 1) + ' · ' + f.priority + (f.matchedSession ? ' · session matched' : ' · no session ID') +
        ' · ' + count(f.failures, 'failure') + ' · ' + count(f.denials, 'MFA denial') + ' · ' + count(f.alerts, 'endpoint alert'),
      ...f.evidence.map(formatReference),
      ...f.next.map(note => '  ' + note)
    ]), report.assessment, 'No containment actions executed.'].join('\n');
}
