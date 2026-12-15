// Local, deterministic validation. All files, including the installed rule pack,
// live under a disposable home. No real accounts, providers or network services.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDetector } from '../dist/defense/sentinel.js';
import { LogCursor, watchLog, manageWatch } from '../dist/defense/watch.js';

const rows = Number(process.argv[2] ?? 250000);
assert(Number.isInteger(rows) && rows >= 1000 && rows <= 1000000, 'Choose 1,000–1,000,000 rows.');
const original = process.cwd();
const root = mkdtempSync(join(tmpdir(), 'vertex-validation-'));
process.env.HOME = process.env.USERPROFILE = root;
const detector = () => startDetector(async () => true, new AbortController().signal, true);

function row(n, overrides = {}) {
  return JSON.stringify({
    timestamp: new Date(Date.UTC(2026,0,1) + n * 1000).toISOString(),
    source: 'machine', account: 'demo', outcome: 'failure', recordId: 'id-' + n, ...overrides
  });
}

async function evaluate() {
  const failures = Array.from({length:5}, (_,i) => row(i));
  const distributed = failures.map((_,i)=>row(i,{source:'node-'+i}));
  const signIn = row(5, {outcome:'success'});
  // The labels are scenario assumptions. Include ambiguous controls that share
  // the exact same visible sign-in patterns as incidents.
  const cases = [
    ['routine sign-in', false, [signIn]],
    ['replayed export', false, Array(8).fill(failures[0])],
    ['corrected typo', false, [...failures.slice(0,3),signIn]],
    ['stale client credentials', false, failures],
    ['ordinary shared workstation', false, failures.map((_,i)=>row(i,{account:'staff-'+i}))],
    ['independent users', false, failures.map((_,i)=>row(i,{source:'s-'+i,account:'user-'+i}))],
    ['confirmed account incident', true, [...failures,signIn]],
    ['confirmed distributed incident', true, [...distributed,signIn]],
    ['confirmed multi-account incident', true, failures.map((_,i)=>row(i,{account:'user-'+i}))],
    ['incident without failed sign-ins', true, [signIn]],
  ];
  const counts = { truePositive: 0, falsePositive: 0, trueNegative: 0, falseNegative: 0 };
  const mismatches = [];
  for (const [name,incident,events] of cases) {
    const result = (await detector()).ingest(events);
    const flagged = result.totalFindings > 0;
    const bucket = incident ? (flagged ? 'truePositive' : 'falseNegative') : (flagged ? 'falsePositive' : 'trueNegative');
    counts[bucket]++;
    if (flagged !== incident) mismatches.push({name,bucket});
  }
  return { syntheticCases: cases.length, counts, mismatches };
}

async function throughput() {
  const file = 'synthetic.jsonl';
  let buffer = '';
  for(let i=0; i<rows; i++) {
    const seq = i % 20 === 19 ? i-1 : i;
    buffer += row(seq, { account:'user-'+(seq%750), source:'client-'+(seq%100),
      outcome: seq%3 ? 'failure' : 'success' }) + '\n';
    if (i % 1000 === 999 || i === rows-1) { appendFileSync(file,buffer); buffer=''; }
  }
  if (process.argv.includes('--persist')) return persistentReplay(file);
  const cursor = new LogCursor(file,await detector());
  let processed = 0, duplicates = 0, batches = 0;
  const started = performance.now();
  for (;;) {
    const {more,report} = cursor.poll();
    if (report) {
      batches++;
      processed += report.processed;
      duplicates += report.duplicate;
      assert.equal(report.late + report.skipped,0);
    }
    if (!more) break;
  }
  const elapsed = performance.now() - started;
  assert.equal(duplicates,Math.floor(rows / 20));
  assert.equal(processed + duplicates, rows);
  assert(!cursor.poll().report, 'An idle poll must not repeat events');
  return { rows, bytes:statSync(file).size, processed, duplicates, batches, elapsedMs: +elapsed.toFixed(1),
    rowsPerSecond:Math.round(1000*rows/elapsed) };
}

async function persistentReplay(file) {
  const bytes = statSync(file).size;
  const cancel = new AbortController();
  let batches = 0;
  const started = performance.now();
  const result = JSON.parse(await watchLog(file, async()=>true, AbortSignal.any([cancel.signal, AbortSignal.timeout(300000)]), line=>{
    const msg = JSON.parse(line);
    if (msg.event !== 'batch') return;
    batches++;
    assert.equal(msg.totals.late + msg.totals.skipped, 0);
    if (msg.totals.processed + msg.totals.duplicate === rows) cancel.abort();
  }, true, true));
  const elapsed = performance.now() - started;
  const { processed, duplicate:duplicates } = result.totals;
  assert.equal(duplicates, Math.floor(rows / 20));
  assert.equal(processed + duplicates, rows);
  const saved = JSON.parse(await manageWatch(file, false, assert.fail, new AbortController().signal, true));
  assert.equal(saved.offset, bytes);
  assert.deepEqual(saved.totals, result.totals);

  // Append the last accepted ID again and one new event.
  const previous = rows % 20 === 0 ? rows - 2 : rows - 1;
  appendFileSync(file, row(previous) + '\n' + row(rows) + '\n');
  const resume = new AbortController();
  const events = [];
  await watchLog(file, assert.fail, AbortSignal.any([resume.signal, AbortSignal.timeout(30000)]), line=>{
    const event = JSON.parse(line);
    events.push(event.event);
    if (event.event !== 'batch') return;
    assert.deepEqual([event.processed, event.duplicate, event.late], [1,1,0]);
    assert.equal(event.totals.processed, processed + 1);
    resume.abort();
  }, true, true);
  assert.deepEqual(events, ['restored','watching','batch']);
  return { rows, bytes, processed, duplicates, batches, encryptedRestartVerified:true,
    elapsedMs:+elapsed.toFixed(1), rowsPerSecond:Math.round(1000*rows/elapsed) };
}

try {
  mkdirSync(join(root,'workspace'));
  process.chdir(join(root,'workspace'));
  console.log(JSON.stringify({node:process.version,platform:process.platform,
    scenarios:await evaluate(), replay:await throughput()},null,2));
} finally {
  process.chdir(original);
  rmSync(root,{recursive:true,force:true,maxRetries:5});
}
