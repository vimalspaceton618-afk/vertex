// Disposable synthetic watch. Measure a cold snapshot, encrypted restore and
// append separately. Reading the static fixture does not start a detached job.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defenseCommand } from '../dist/defense/commands.js';
import { timelineId } from '../dist/defense/timeline-watch.js';
import { dataPath } from '../dist/defense/storage.js';

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), 'vx-timeline-watch-'));
const manifest = 'watch.json';
const files = {signin:'signin.jsonl', mfa:'mfa.jsonl', endpoint:'endpoint.jsonl'};
const row = (time, outcome, i) => JSON.stringify({
  timestamp:new Date(time * 1000).toISOString(), account:'a', source:'b', session:String(i), outcome
}) + '\n';

async function snapshot() {
  const controller = new AbortController();
  let report;
  const timer = setTimeout(() => controller.abort(), 30000);
  const start = performance.now();
  try {
    await defenseCommand('defend', '--timeline --watch --persist ' + manifest, {
      json:true, consent:async()=>true, signal:controller.signal,
      progress:text => {
        report = JSON.parse(text);
        controller.abort();
      }
    });
  } finally { clearTimeout(timer); }
  const elapsedMs = Math.round(performance.now()-start);
  assert.equal(report.urgent,40000);
  assert.equal(report.omitted,39980);
  assert.equal(report.skipped,0);
  return {elapsedMs, event:report.event, revision:report.revision, changes:report.changes};
}

try {
  process.env.HOME = process.env.USERPROFILE = root;
  process.chdir(root);
  writeFileSync(manifest,JSON.stringify({version:1,...files}));
  for (const [feed, outcome, time, n] of [
    ['signin','success',10,40000], ['mfa','denied',0,40000], ['endpoint','alert',20,19999]
  ]) {
    const data = Array.from({length:n},(_,i)=>row(time,outcome,i));
    writeFileSync(files[feed],data.join(''));
  }
  const initial = await snapshot();
  const restore = await snapshot();
  assert.equal(restore.event,'restored');
  assert.equal(restore.changes,initial.changes);
  appendFileSync(files.endpoint,row(20,'alert',19999));
  const append = await snapshot();
  assert.equal(append.changes,40001);
  assert.equal(append.revision,2);
  const verify = JSON.parse(await defenseCommand('defend','--timeline --verify ' + manifest, {
    json:true,signal:new AbortController().signal,consent:async()=>false
  }));
  assert.equal(verify.state,'match');
  console.log(JSON.stringify({rows:100000, incidents:40000, initial, restore, append,
    checkpointBytes:statSync(dataPath(timelineId(manifest)+'.json')).size,
    maxRssMiB:Math.round(process.resourceUsage().maxRSS/1024)}, null, 2));
} finally {
  process.chdir(cwd);
  rmSync(root,{recursive:true,force:true,maxRetries:5});
}
