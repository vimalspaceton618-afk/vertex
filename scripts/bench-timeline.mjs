// Synthetic priority replay. Ground truth is assigned per scenario, including
// two differently labelled cases with exactly the same observable events.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDetector } from '../dist/defense/sentinel.js';
import { timeline } from '../dist/defense/timeline.js';

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), 'vx-timeline-'));
const signal = new AbortController().signal;
const files = {signin:'signin.jsonl', mfa:'mfa.jsonl', endpoint:'endpoint.jsonl'};
const event = (second, outcome, extra = {}) => JSON.stringify({
  timestamp:new Date(Date.UTC(2026,0,1) + 1000*second).toISOString(), account:'a', source:'d', session:'s', outcome, ...extra
});
const ok = event(0,'success'), denial = event(-10,'denied'), approval = event(-1,'approved'), alert = event(20,'alert');
const failures = Array.from({length:5},(_,i)=>event(i-20,'failure'));
const cases = [
  // label, warrants urgent review, sign-in records, MFA, endpoint
  ['routine sign-in', false, [ok], [approval]],
  ['shared device', false, [ok], [event(-10,'denied',{account:'b'})]],
  ['another session', false, [ok], [], [event(20,'alert',{session:'t'})]],
  ['different device', false, [ok], [], [event(20,'alert',{source:'other'})]],
  ['old challenge', false, [ok], [event(-301,'denied')]],
  ['verified retry', false, [ok], [denial,approval]],
  ['verified retry after typing errors', false, [...failures,ok], [denial,approval]],
  ['benign endpoint alert', false, [ok], [], [alert]],
  ['unrecognized MFA request', true, [ok], [denial]],
  ['endpoint incident', true, [ok], [], [alert]],
  ['corroborated session', true, [...failures,ok], [denial], [alert]],
  ['later alert despite approval', true, [ok], [denial,approval], [alert]],
  ['denial following approval', true, [ok], [approval,event(0,'denied')]],
  ['unapproved session with apparent retry', true, [ok], [denial,approval]],
  ['sign-in evidence only', true, [...failures,ok]],
  ['alert without successful sign-in', true, [event(-10,'failure')], [], [alert]]
];

function run(signin, mfa = [], endpoint = []) {
  for (const [feed, rows] of Object.entries({signin,mfa,endpoint})) writeFileSync(files[feed],rows.join('\n'));
  return timeline('manifest.json',signal);
}

async function score() {
  const empty = () => ({truePositive:0, falsePositive:0, trueNegative:0, falseNegative:0, mismatches:[]});
  const results = {signInUrgent:empty(), allTimelines:empty(), urgentTimelines:empty()};
  for (const [label, expected, signin, mfa, endpoint] of cases) {
    const detector = await startDetector(async()=>true,signal,false);
    const auth = detector.ingest(signin);
    const report = run(signin,mfa,endpoint);
    assert.equal(report.skipped,0);
    for (const [name, n] of Object.entries({
      signInUrgent: auth.urgent, allTimelines: report.totalFindings, urgentTimelines: report.urgent
    })) {
      const flag = n > 0;
      const key = flag ? (expected ? 'truePositive':'falsePositive') : (expected ? 'falseNegative':'trueNegative');
      results[name][key]++;
      if (flag !== expected) results[name].mismatches.push({label,key});
    }
  }
  return {syntheticCases:cases.length, results};
}

function throughput() {
  // Include reading, JSON parsing, sorting, joining and report generation.
  for (const [feed, outcome, second, count] of [
    ['signin','success',10,40000],['mfa','denied',0,40000],['endpoint','alert',20,20000]
  ]) {
    const rows = Array.from({length:count},(_,i)=>event(second,outcome,{session:String(count-i)}));
    writeFileSync(files[feed],rows.join('\n'));
  }
  const start = performance.now();
  const report = timeline('manifest.json',signal);
  const ms = performance.now()-start;
  assert.equal(report.urgent,40000);
  assert.equal(report.omitted,39980);
  assert.equal(report.unmatchedAlerts+report.unmatchedDenials+report.skipped,0);
  return {rows:100000, elapsedMs:+ms.toFixed(1), rowsPerSecond:Math.round(100000000/ms),
    timelines:report.totalFindings, omitted:report.omitted};
}

try {
  process.env.HOME = process.env.USERPROFILE = root;
  mkdirSync(join(root,'work'));
  process.chdir(join(root,'work'));
  writeFileSync('manifest.json', JSON.stringify({version:1,...files}));
  console.log(JSON.stringify({...await score(), throughput:throughput()},null,2));
} finally {
  process.chdir(cwd);
  rmSync(root,{recursive:true,force:true,maxRetries:5});
}
