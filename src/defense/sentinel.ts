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

export async function defend(file: string, consent: Consent, signal: AbortSignal) {
  signal.throwIfAborted();
  let rules = verifiedRules();
  if (!file) return { tool: 'sentinel-auth v1', installed: Boolean(rules), sha256: digest,
    usage: 'defend <workspace.jsonl> · local sign-in analysis' };
  const input = readInput(file, /\.jsonl$/i, 8 * 1024 * 1024);
  if (!rules) {
    if (sha256(bundle) !== digest) throw new Error('Damaged built-in Sentinel rules.');
    const allowed = await consent('Install sentinel-auth v1 in ~/.vertex-defense and analyze this log once?\n' +
      'Bundled JSON rules only. No network or shell.\nSHA-256 ' + digest);
    signal.throwIfAborted();
    if (!allowed) throw new Error('Installation denied. No analysis performed.');
    publish(filename, bundle);
    rules = verifiedRules();
    if (!rules) throw new Error('Sentinel installation could not be verified.');
  }
  signal.throwIfAborted();
  return analyze(input, rules);
}

type Event = { time: number; account: string; source: string; success: boolean; line: number };
type Finding = { kind: 'repeated-failures' | 'multiple-accounts' | 'success-after-failures';
  priority: 'review' | 'urgent'; line: number; firstLine: number; count: number };

function parse(line: string, n: number, rules: Rules): Event | undefined {
  if (line.length > 16384) return;
  let item;
  try { item = JSON.parse(line); } catch { return; }
  if (!item || typeof item !== 'object') return;
  const { timestamp, account, source, eventId, outcome } = item;
  const valid = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 256;
  if (!valid(account) || !valid(source) || !valid(timestamp) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) return;
  // Date.parse normalizes impossible calendar dates such as February 30.
  const day = timestamp.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day ||
      Number(timestamp.slice(11, 13)) > 23) return;
  const time = Date.parse(timestamp);
  const success = rules.success.includes(eventId ?? outcome);
  if (!Number.isFinite(time) || (!success && !rules.failed.includes(eventId ?? outcome)) ||
      (eventId != null && outcome != null && outcome !== (success ? 'success' : 'failure'))) return;
  return { time, account, source, success, line: n };
}

function analyze(input: string, rules: Rules) {
  const events: Event[] = [];
  let skipped = 0, line = 0;
  for (const match of input.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (++line > 100000 && match[0].length) throw new Error('Split the log into files with at most 100,000 lines.');
    if (!match[0].trim()) continue;
    const event = parse(match[0], line, rules);
    if (event) events.push(event);
    else skipped++;
  }
  if (!events.length) throw new Error('No valid sign-ins. Expected JSONL with timestamp, account, source and outcome or eventId.');
  events.sort((a, b) => a.time - b.time || a.line - b.line);

  // Both windows advance monotonically. A success resets only its own pair.
  const pairs = new Map<string, { failures: Event[]; start: number }>();
  const sources = new Map<string, { failures: Event[]; start: number; counts: Map<string, number> }>();
  const findings: Finding[] = [];
  let urgent = 0;
  for (const event of events) {
    const { line, account, source, time } = event;
    const cutoff = time - rules.windowSeconds * 1000;
    const key = JSON.stringify([account, source]);
    const pair = pairs.get(key) ?? { failures: [] as Event[], start: 0 };
    while (pair.start < pair.failures.length && pair.failures[pair.start].time < cutoff) pair.start++;
    const count = pair.failures.length - pair.start;
    if (event.success) {
      if (count >= rules.failureThreshold) {
        urgent++;
        findings.push({ kind: 'success-after-failures', priority: 'urgent',
          firstLine: pair.failures[pair.start].line, line, count });
      }
      pairs.delete(key);
      continue;
    }
    pair.failures.push(event);
    pairs.set(key, pair);
    if (count + 1 === rules.failureThreshold) findings.push({ kind: 'repeated-failures',
      priority: 'review', firstLine: pair.failures[pair.start].line, line, count: count + 1 });

    const group = sources.get(source) ?? { failures: [] as Event[], start: 0, counts: new Map<string, number>() };
    while (group.start < group.failures.length && group.failures[group.start].time < cutoff) {
      const expired = group.failures[group.start++].account;
      const remaining = group.counts.get(expired)! - 1;
      if (remaining) group.counts.set(expired, remaining);
      else group.counts.delete(expired);
    }
    const distinct = group.counts.size;
    group.counts.set(account, (group.counts.get(account) ?? 0) + 1);
    group.failures.push(event);
    sources.set(source, group);
    if (distinct < rules.accountThreshold && group.counts.size >= rules.accountThreshold)
      findings.push({ kind: 'multiple-accounts', priority: 'review',
        firstLine: group.failures[group.start].line, line, count: group.counts.size });
  }
  findings.sort((a,b) => Number(b.priority === 'urgent') - Number(a.priority === 'urgent'));
  return { tool: 'sentinel-auth v1', sha256: digest, processed: events.length, skipped,
    windowSeconds: rules.windowSeconds, totalFindings: findings.length, urgent,
    findings: findings.slice(0, 50), omitted: Math.max(0, findings.length - 50),
    assessment: findings.length ? 'Review these signals. Sign-in patterns alone cannot prove compromise.'
      : 'No matching pattern in accepted rows. Other threats and skipped rows remain unassessed.',
    next: urgent ? 'Preserve the original records. Verify the session with the owner and check MFA. If unauthorized, have an authorized administrator revoke the session and verify recovery.'
      : 'Check log coverage, shared devices, scheduled activity and identity-provider records before taking action.',
    actionsTaken: 0 };
}

export function formatDefense(report: Awaited<ReturnType<typeof defend>>) {
  if ('installed' in report) return report.tool + (report.installed ? ' · verified' : ' · not installed') + '\n' + report.usage;
  return [report.tool + ' · ' + report.processed + ' accepted · ' + report.skipped + ' skipped',
    report.totalFindings + ' signals · ' + report.urgent + ' urgent · ' + report.omitted + ' omitted',
    ...report.findings.map(f => f.priority + ' · ' + f.kind + ' · ' + f.count +
      (f.kind === 'multiple-accounts' ? ' accounts' : ' failures') + ' · evidence lines ' + f.firstLine + ' and ' + f.line),
    report.assessment, report.next, 'No containment actions executed.'].join('\n');
}
