import { createHash, randomBytes } from 'node:crypto';
import { publish, readInput, readPrivate, sha256, type Consent } from './storage.js';

// This installer accepts exactly one reviewed, data-only ruleset. No package
// manager, downloaded executable, arbitrary manifest, shell or plugin hook.
const bundle = '{"name":"sentinel-auth","version":1,"windowSeconds":300,"failureThreshold":5,"accountThreshold":5,"failed":[4625,"failure"],"success":[4624,"success"]}';
const digest = 'f4bc8ae6cdaa18811d3f7ede6e01aaed9695399009712dd88f5c384aadeca512';
const filename = 'sentinel-auth-v1.json';
type Rules = { name: string; version: number; windowSeconds: number; failureThreshold: number;
  accountThreshold: number; failed: unknown[]; success: unknown[] };

function verifiedRules() {
  const data = readPrivate(filename, 1024);
  if (data === undefined) return;
  if (sha256(data) !== digest) throw new Error('Sentinel rule integrity check failed. No analysis performed.');
  return JSON.parse(data) as Rules;
}

export async function defend(file: string, consent: Consent, signal: AbortSignal, baseline?: string) {
  signal.throwIfAborted();
  if (baseline !== undefined && (!file || !baseline)) throw new Error('Supply a baseline and a current log.');
  if (!file) return { tool: 'sentinel-auth v1', installed: Boolean(verifiedRules()), sha256: digest,
    usage: 'defend [--watch [--persist]] <workspace.jsonl> · local sign-in analysis' };
  const input = readInput(file, /\.jsonl$/i, 8 * 1024 * 1024);
  const previous = baseline === undefined ? undefined : readInput(baseline, /\.jsonl$/i, 8 * 1024 * 1024);
  const correlator = await startDetector(consent, signal, false);
  if (previous !== undefined) correlator.compareWith(records(previous));
  const report = correlator.ingest(records(input));
  if (!report.processed) throw new Error('No valid sign-ins. Expected JSONL with timestamp, account, source and outcome or eventId.');
  return report;
}

export async function startDetector(consent: Consent, signal: AbortSignal, watch: boolean, persistent = false) {
  signal.throwIfAborted();
  let rules = verifiedRules();
  if (!rules) {
    if (sha256(bundle) !== digest) throw new Error('Damaged built-in Sentinel rules.');
    const allowed = await consent('Install sentinel-auth v1 in ~/.vertex-defense and ' +
      (watch ? 'monitor this log until stopped?\n' : 'analyze this log once?\n') +
      'Bundled JSON rules only. No network or shell.\nSHA-256 ' + digest);
    signal.throwIfAborted();
    if (!allowed) throw new Error('Installation denied. No analysis performed.');
    publish(filename, bundle);
    rules = verifiedRules();
    if (!rules) throw new Error('Sentinel installation could not be verified.');
  }
  signal.throwIfAborted();
  return new Correlator(rules, persistent);
}

type Event = { time: number; account: string; source: string; success: boolean; line: number; generation: number; recordId?: string };
export type Finding = { kind: 'repeated-failures' | 'multiple-accounts' | 'success-after-failures' | 'multiple-sources' | 'success-after-multiple-sources';
  priority: 'review' | 'urgent'; line: number; firstLine: number; count: number; firstGeneration: number;
  generation: number; recurring?: true };

export const validId = (s: unknown): s is string =>
  typeof s === 'string' && s.trim().length > 0 && s.length <= 256;

export function eventTime(timestamp: unknown) {
  if (!validId(timestamp) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) return;
  // Date.parse normalizes impossible calendar dates such as February 30.
  const day = timestamp.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day ||
      Number(timestamp.slice(11, 13)) > 23) return;
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? time : undefined;
}

function parse(line: string, n: number, rules: Rules, generation: number): Event | undefined {
  if (line.length > 16384) return;
  let item;
  try { item = JSON.parse(line); } catch { return; }
  if (!item || typeof item !== 'object') return;
  const { timestamp, account, source, eventId, outcome, recordId } = item;
  const time = eventTime(timestamp);
  if ((recordId !== undefined && !validId(recordId)) || !validId(account) || !validId(source) || time === undefined) return;
  const success = rules.success.includes(eventId ?? outcome);
  if ((!success && !rules.failed.includes(eventId ?? outcome)) ||
      (eventId != null && outcome != null && outcome !== (success ? 'success' : 'failure'))) return;
  return { time, account, source, success, line: n, generation, recordId };
}

// Each window removes expired events in arrival order. Clearing a pair or an
// account on success must not clear unrelated failures in the other windows.
type Group = { events: Set<Event>; counts: Map<string, number> };
class Groups {
  private groups = new Map<string, Group>();
  constructor(private by: 'source' | 'account') {}
  private other(e: Event) { return this.by === 'source' ? e.account : e.source; }
  get(e: Event) { return this.groups.get(e[this.by]); }
  reset(e: Event) { this.groups.delete(e[this.by]); }
  add(e: Event, threshold: number) {
    const group = this.get(e) ?? { events: new Set<Event>(), counts: new Map<string,number>() };
    this.groups.set(e[this.by], group);
    const key = this.other(e);
    const previous = group.counts.get(key) ?? 0;
    group.counts.set(key, previous + 1);
    group.events.add(e);
    if (!previous && group.counts.size === threshold) return group.events.values().next().value;
  }
  expire(e: Event) {
    const group = this.get(e);
    if (!group?.events.delete(e)) return;
    if (!group.events.size) return this.reset(e);
    const key = this.other(e);
    const n = group.counts.get(key)! - 1;
    if (n) group.counts.set(key, n);
    else group.counts.delete(key);
  }
}

const maxActive = 100000;
const dayMs = 86400000;
type History = Map<string, { first: number; last: number }>;
const pairKey = (e: Event) => JSON.stringify([e.account, e.source]);
type SavedFailure = [time: number, account: string, source: string, line: number, generation: number, membership: number];
type SavedDetector = {
  rules: string; salt: string; latest: number | null; ids: string[]; failures: SavedFailure[];
};

export class Correlator {
  private learning?: History;
  private baseline?: { patterns: History; through: number };
  private readonly pairs = new Map<string, Set<Event>>();
  private readonly sources = new Groups('source');
  private readonly accounts = new Groups('account');
  private readonly seen = new Set<string>();
  private readonly recentIds: string[] = [];
  private nextId = 0;
  private failures: Event[] = [];
  private start = 0;
  private latest = -Infinity;

  private salt?: string;
  constructor(private readonly rules: Rules, persistent = false) {
    if (persistent) this.salt = randomBytes(16).toString('hex');
  }

  // Explicit, one-shot history only. Never learn from the unreviewed live stream.
  compareWith(lines: Iterable<string>) {
    if (this.salt || this.latest !== -Infinity) throw new Error('Use a baseline before a one-time analysis.');
    const prior = new Correlator(this.rules);
    const patterns: History = new Map();
    prior.learning = patterns;
    const report = prior.ingest(lines);
    if (!report.processed || report.skipped || report.urgent)
      throw new Error('Use a reviewed baseline with valid records and no urgent signals.');
    this.baseline = { patterns, through: prior.latest };
  }

  // Persist equality tokens only. JSON encoding keeps lone surrogate values distinct.
  private token(value: string) {
    return createHash('sha256').update(this.salt!).update(JSON.stringify(value)).digest('base64url').slice(0, 22);
  }

  snapshot(): SavedDetector {
    if (!this.salt) throw new Error('Persistence is disabled.');
    const failures = this.failures.slice(this.start).map((e): SavedFailure => {
      // A successful sign-in resets a pair and an account independently.
      // Replaying just the failures would resurrect previously cleared signals.
      const pair = this.pairs.get(pairKey(e))?.has(e);
      const account = this.accounts.get(e)?.events.has(e);
      return [e.time, e.account, e.source, e.line, e.generation, (pair ? 1 : 0) | (account ? 2 : 0)];
    });
    return { rules: digest, salt: this.salt, latest: Number.isFinite(this.latest) ? this.latest : null,
      ids: [...this.seen], failures };
  }

  restore(state: SavedDetector) {
    const invalid = () => new Error('Invalid or incompatible Sentinel correlation checkpoint.');
    const token = (s: string) => typeof s === 'string' && /^[\w-]{22}$/.test(s);
    if (!this.salt || this.latest !== -Infinity || state?.rules !== digest || !/^[a-f0-9]{32}$/.test(state.salt)
        || !Array.isArray(state.ids) || state.ids.length > maxActive || !Array.isArray(state.failures)
        || state.failures.length > maxActive || (state.latest !== null && !Number.isSafeInteger(state.latest))) throw invalid();
    this.salt = state.salt;
    this.latest = state.latest ?? -Infinity;
    for (const id of state.ids) {
      if (!token(id) || this.seen.has(id)) throw invalid();
      this.seen.add(id);
      this.recentIds.push(id);
    }
    this.nextId = this.seen.size % maxActive;
    let previous = this.latest - this.rules.windowSeconds * 1000;
    for (const row of state.failures) {
      if (!Array.isArray(row) || row.length !== 6) throw invalid();
      const [time, account, source, line, generation, membership] = row;
      if (![time, line, generation, membership].every(Number.isSafeInteger) || time < previous || time > this.latest
          || !token(account) || !token(source) || line < 1 || generation < 1 || membership < 0 || membership > 3) throw invalid();
      previous = time;
      const e = { time, account, source, line, generation, success: false };
      this.failures.push(e);
      this.sources.add(e, this.rules.accountThreshold);
      if (membership & 2) this.accounts.add(e, this.rules.accountThreshold);
      if (membership & 1) {
        const key = pairKey(e);
        this.pairs.set(key, (this.pairs.get(key) ?? new Set<Event>()).add(e));
      }
    }
  }

  private expire(cutoff: number) {
    while (this.start < this.failures.length && this.failures[this.start].time < cutoff) {
      const e = this.failures[this.start++];
      const key = pairKey(e);
      const pair = this.pairs.get(key);
      if (pair?.delete(e) && !pair.size) this.pairs.delete(key);
      this.accounts.expire(e);
      this.sources.expire(e);
    }
    if (this.start >= 1024 && this.start * 2 >= this.failures.length) {
      this.failures = this.failures.slice(this.start);
      this.start = 0;
    }
  }

  ingest(lines: Iterable<string>, firstLine = 1, generation = 1) {
    const events: Event[] = [];
    const rules = this.rules;
    let skipped = 0, line = firstLine, duplicate = 0, late = 0, processed = 0;
    for (const text of lines) {
      if (line - firstLine >= maxActive) throw new Error('Split the log into files with at most 100,000 lines.');
      const n = line++;
      if (!text.trim()) continue;
      const event = parse(text, n, rules, generation);
      if (event) {
        if (this.salt) {
          event.account = this.token(event.account);
          event.source = this.token(event.source);
          if (event.recordId) event.recordId = this.token(event.recordId);
        }
        events.push(event);
      } else skipped++;
    }
    events.sort((a,b) => a.time - b.time || a.line - b.line);
    const findings: Finding[] = [];
    let urgent = 0, recurring = 0;
    if (this.baseline && events.length && events[0].time <= this.baseline.through)
      throw new Error('The baseline must end before the current log begins.');
    for (const event of events) {
      const { line, time, recordId } = event;
      if (recordId && this.seen.has(recordId)) { duplicate++; continue; }
      if (time < this.latest) { late++; continue; }
      if (recordId) {
        const evicted = this.recentIds[this.nextId];
        if (evicted !== undefined) this.seen.delete(evicted);
        this.recentIds[this.nextId] = recordId;
        this.nextId = (this.nextId + 1) % maxActive;
        this.seen.add(recordId);
      }
      this.latest = time;
      processed++;
      this.expire(time - rules.windowSeconds * 1000);
      const key = pairKey(event);
      const pair = this.pairs.get(key);
      const add = (kind: Finding['kind'], first: Event, count: number) => {
        if (event.success) urgent++;
        const finding: Finding = { kind, priority: event.success ? 'urgent' : 'review', firstLine: first.line, line,
          firstGeneration: first.generation, generation, count };
        if (!event.success && (this.learning || this.baseline)) {
          const identity = kind === 'multiple-accounts' ? event.source : kind === 'multiple-sources' ? event.account : key;
          const pattern = JSON.stringify([kind, identity]);
          if (this.learning) {
            const first = this.learning.get(pattern)?.first ?? time;
            this.learning.set(pattern, { first, last: time });
          }
          const prior = this.baseline?.patterns.get(pattern);
          if (prior && prior.last - prior.first >= dayMs && time - prior.last <= 30 * dayMs) {
            finding.recurring = true;
            recurring++;
          }
        }
        findings.push(finding);
      };
      if (event.success) {
        const account = this.accounts.get(event);
        if (pair && pair.size >= rules.failureThreshold)
          add('success-after-failures', pair.values().next().value!, pair.size);
        else if (account && account.counts.size >= rules.accountThreshold)
          add('success-after-multiple-sources', account.events.values().next().value!, account.counts.size);
        this.pairs.delete(key);
        this.accounts.reset(event);
        continue;
      }
      if (this.failures.length - this.start >= maxActive)
        throw new Error('Sentinel window full. Split the input by identity domain before continuing.');
      this.failures.push(event);
      const failures = pair ?? new Set<Event>();
      this.pairs.set(key, failures);
      failures.add(event);
      if (failures.size === rules.failureThreshold)
        add('repeated-failures', failures.values().next().value!, failures.size);
      const firstAccount = this.sources.add(event, rules.accountThreshold);
      if (firstAccount) add('multiple-accounts', firstAccount, rules.accountThreshold);
      const firstSource = this.accounts.add(event, rules.accountThreshold);
      if (firstSource) add('multiple-sources', firstSource, rules.accountThreshold);
    }
    findings.sort((a,b) => Number(b.priority === 'urgent') - Number(a.priority === 'urgent') ||
      Number(!!a.recurring) - Number(!!b.recurring));
    return { tool: 'sentinel-auth v1', sha256: digest, processed, skipped, duplicate, late,
      ...(this.baseline ? { recurringReview: recurring } : {}),
      windowSeconds: rules.windowSeconds, totalFindings: findings.length, urgent,
      findings: findings.slice(0, 50), omitted: Math.max(0, findings.length - 50),
      assessment: findings.length ? 'Review these signals. Sign-in patterns alone cannot prove compromise.'
        : 'No matching pattern in accepted rows. Other threats and skipped rows remain unassessed.',
      next: urgent ? 'Preserve the original records. Verify the session with the owner and check MFA. If unauthorized, have an authorized administrator revoke the session and verify recovery.'
        : 'Check log coverage, shared devices, scheduled activity and identity-provider records before taking action.',
      actionsTaken: 0 };
  }
}

function* records(input: string) {
  for (const match of input.matchAll(/[^\n]*(?:\n|$)/g)) if (match[0]) yield match[0];
}

export function evidenceReference(f: Finding) {
  const units = f.kind === 'multiple-accounts' ? ' accounts' : f.kind.endsWith('sources') ? ' sources' : ' failures';
  const ref = f.generation === 1 ? 'lines ' + f.firstLine + ' and ' + f.line
    : 'file ' + f.firstGeneration + ' line ' + f.firstLine + ' and file ' + f.generation + ' line ' + f.line;
  return f.priority + (f.recurring ? ' · recurring' : '') + ' · ' + f.kind + ' · ' + f.count + units + ' · evidence ' + ref;
}

export function formatDefense(report: Awaited<ReturnType<typeof defend>>) {
  if ('installed' in report) return report.tool + (report.installed ? ' · verified' : ' · not installed') + '\n' + report.usage;
  return [report.tool + ' · ' + report.processed + ' accepted · ' + report.skipped + ' skipped · ' +
      report.duplicate + ' duplicate · ' + report.late + ' late',
    report.totalFindings + ' signals · ' + report.urgent + ' urgent · ' + report.omitted + ' omitted',
    ...(report.recurringReview === undefined ? [] : [report.recurringReview + ' recurring review signals · verify before dismissing']),
    ...report.findings.map(evidenceReference),
    report.assessment, report.next, 'No containment actions executed.'].join('\n');
}
