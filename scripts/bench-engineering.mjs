// Offline orchestration replay. The same toy issue is used with deliberately
// varied provider behavior. This is not a model-quality or competitor score.
import assert from 'node:assert/strict';
import { engineeringCase } from '../test/engineering-fixture.mjs';

const repetitions = Number(process.argv[2] ?? 5);
assert.ok(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 20, 'Choose 1 to 20 repetitions.');
const cases = [
  ['pass','passed',true],
  ['repair','passed',true],
  ['failure','failed',false,{manager:true}],
  ['overfit','passed',false],
  ['acceptance','passed',true],
  ['missing','unverified',false],
  ['no-edit','unverified',false],
  ['tamper','unverified',false],
  ['denied','unverified',false,{approve:false}]
];
const scenarios = [];
for (const [name,expected,accepted,options] of cases) {
  const runs = [];
  for (let n=0; n<repetitions; n++) {
    const run = await engineeringCase(name,options);
    assert.equal(run.result.status,expected,name);
    assert.equal(run.code,expected==='passed' ? 0 : 2,name);
    assert.equal(run.accepted,accepted,name);
    assert.ok(run.unchanged,name);
    if (name==='repair') assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[1,0]);
    if (name==='acceptance') assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[0,1,0,0]);
    runs.push({elapsedMs:run.elapsedMs, status:run.result.status, accepted:run.accepted,
      repairs:run.result.repairs, exitCodes:run.result.attempts.map(a=>a.exitCode)});
  }
  const times=runs.map(r=>r.elapsedMs).sort((a,b)=>a-b);
  scenarios.push({name, checksPassed:runs.filter(r=>r.status==='passed').length,
    accepted:runs.filter(r=>r.accepted).length, medianMs:times[Math.ceil(times.length/2)-1],
    p95Ms:times[Math.ceil(times.length*0.95)-1], runs});
}
console.log(JSON.stringify({provider:'scripted loopback',node:process.version,platform:process.platform,
  repetitions, scenarios},null,2));
