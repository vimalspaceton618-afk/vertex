import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineeringCase } from './engineering-fixture.mjs';
import { projectCheck, runProjectCheck } from '../dist/core/agent/project-check.js';

test('a real nonzero exit triggers a scoped repair and a new independent process', async()=>{
  const run=await engineeringCase('repair');
  assert.equal(run.code,0);
  assert.equal(run.accepted,true);
  assert.equal(run.result.status,'passed');
  assert.equal(run.result.command,'npm test');
  assert.equal(run.result.repairs,1);
  assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[1,0]);
  assert.match(run.output,/Project check · passed · npm test · exit 0/);
  assert.doesNotMatch(run.output,/EXPECTED_SUM_FIVE|synthetic-redaction-test/);
  const retry=run.requests[2];
  assert.deepEqual(retry.tools.map(t=>t.function.name),['write_file']);
  assert.match(retry.messages.at(-1).content,/EXPECTED_SUM_FIVE/);
  assert.doesNotMatch(JSON.stringify(retry.messages),/synthetic-redaction-test/);
  const audit=run.state.auditLog.filter(row=>row.event==='quality_verification');
  assert.equal(audit.length,1);
  assert.equal(audit[0].status,'passed');
  assert.match(run.state.session.lastProjectCheck,/exit 0/);
  assert.doesNotMatch(JSON.stringify(run.state),/synthetic-redaction-test|EXPECTED_SUM_FIVE/);
});

test('normal manager delegation reports failure even when the developer and stdout claim success', async()=>{
  const run=await engineeringCase('failure',{manager:true});
  assert.equal(run.code,2);
  assert.equal(run.result.status,'failed');
  assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[1,1]);
  assert.equal(run.accepted,false);
  assert.equal(run.requests.length,5);
  assert.doesNotMatch(run.output,/CLAIMED_COMPLETE|Task finished|All tests passed/);
  assert.match(run.output,/Repair budget exhausted/);
});

test('passing checks reach the parent, explicit opt-out cannot claim verification',async()=>{
  const run=await engineeringCase('pass',{manager:true});
  assert.equal(run.accepted,true);
  assert.equal(run.result.status,'passed');
  assert.equal(run.result.repairs,0);
  assert.match(run.requests.at(-1).messages.at(-1).content,/Project check · passed/);
  const skip=await engineeringCase('skip',{manager:true});
  assert.equal(skip.result.status,'skipped');
  assert.equal(skip.result.attempts.length,0);
  assert.match(skip.output,/Project check · skipped/);
});

test('a report-only delegation that writes source still requires project checks',async()=>{
  const run=await engineeringCase('skip-code',{manager:true});
  assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[1,0]);
  assert.equal(run.result.status,'passed');
  assert.equal(run.accepted,true);
});

test('unsupported, changed and blocked test commands never pass or trigger repair',async()=>{
  for(const scenario of ['missing','manifest','blocked']) {
    const env=scenario==='blocked'?{COMMAND_DENYLIST:'npm test'}:{};
    const run=await engineeringCase(scenario,{env});
    assert.equal(run.code,2);
    assert.equal(run.result.status,'unverified');
    assert.equal(run.result.repairs,0);
    assert.ok(run.result.attempts.every(a=>a.exitCode===null));
    assert.doesNotMatch(run.output,/CLAIMED_COMPLETE/);
    assert.match(run.result.reason,/No supported|manifest or workspace changed|blocked by policy/);
  }
});

test('headless denial ends the turn without a second provider request or a file write',async()=>{
  const run=await engineeringCase('repair',{approve:false});
  assert.equal(run.code,2);
  assert.equal(run.requests.length,1);
  assert.equal(run.result.status,'unverified');
  assert.equal(run.result.attempts.length,0);
  assert.match(run.source,/a - b/);
});

test('a prose-only reply or a file changed during testing cannot establish completion',async()=>{
  const empty=await engineeringCase('no-edit');
  assert.equal(empty.code,2);
  assert.equal(empty.result.status,'unverified');
  assert.equal(empty.result.attempts.length,0);
  assert.doesNotMatch(empty.output,/CLAIMED_COMPLETE/);
  const stale=await engineeringCase('stale');
  assert.equal(stale.code,2);
  assert.equal(stale.result.attempts[0].exitCode,0);
  assert.equal(stale.result.status,'unverified');
  assert.match(stale.result.reason,/recorded edit changed/);
});

test('repair writes cannot reach tests or an unrelated source file, and a no-op never clears failure',async()=>{
  for(const scenario of ['tamper','unrelated','no-progress']) {
    const run=await engineeringCase(scenario);
    assert.equal(run.code,2);
    assert.equal(run.unchanged,true);
    assert.equal(run.accepted,false);
    assert.deepEqual(run.result.attempts.map(a=>a.exitCode),[1]);
    assert.doesNotMatch(run.output,/CLAIMED_COMPLETE|REPAIRED_WITHOUT_EDIT/);
  }
});

test('repair limit is configurable and bounded, including invalid settings',async()=>{
  const two=await engineeringCase('two',{env:{VERTEX_REPAIR_LIMIT:'2'}});
  assert.deepEqual(two.result.attempts.map(a=>a.exitCode),[1,1,0]);
  assert.equal(two.accepted,true);
  for(const limit of ['0','200']) {
    const run=await engineeringCase('repair',{env:{VERTEX_REPAIR_LIMIT:limit}});
    assert.equal(run.code,2);
    assert.equal(run.result.repairs,0);
    assert.equal(run.requests.length,2);
  }
});

test('an overfit patch demonstrates that a passing command does not prove task acceptance', async()=>{
  const run=await engineeringCase('overfit');
  assert.equal(run.result.status,'passed');
  assert.equal(run.accepted,false);
  assert.match(run.result.reason,/Review the diff/);
});

test('a separately configured acceptance check rejects an overfit edit and both commands rerun after repair',async()=>{
  const run=await engineeringCase('acceptance');
  assert.equal(run.code,0);
  assert.equal(run.accepted,true);
  assert.deepEqual(run.result.attempts.map(a=>[a.command,a.exitCode]),[
    ['npm test',0],['npm run test:acceptance',1],['npm test',0],['npm run test:acceptance',0]
  ]);
  const blocked=await engineeringCase('acceptance',{env:{COMMAND_DENYLIST:'test:acceptance'}});
  assert.equal(blocked.code,2);
  assert.equal(blocked.result.status,'unverified');
  assert.deepEqual(blocked.result.attempts.map(a=>a.exitCode),[0,null]);
  assert.equal(blocked.accepted,false);
});

function workspace(t) {
  const path=mkdtempSync(join(tmpdir(),'vx check '));
  const original={...process.env};
  process.env.VERTEX_WORKSPACE_ROOT=path;
  for(const setting of ['COMMAND_ALLOWLIST','COMMAND_DENYLIST','SHELL_TIMEOUT_MS']) delete process.env[setting];
  t.after(()=>{
    for(const key of ['VERTEX_WORKSPACE_ROOT','COMMAND_ALLOWLIST','COMMAND_DENYLIST','SHELL_TIMEOUT_MS']) {
      if(original[key]===undefined) delete process.env[key];
      else process.env[key]=original[key];
    }
    rmSync(path,{recursive:true,force:true,maxRetries:10});
  });
  return (name,text)=>writeFileSync(join(path,name),text);
}

test('pins a supported runner and rejects manifest changes during approval',async t=>{
  const write=workspace(t);
  write('pyproject.toml','[project]\n');
  assert.equal(projectCheck(),undefined);
  write('pyproject.toml','[tool.pytest.ini_options]\n');
  assert.equal(projectCheck().command,'python -m pytest');
  write('go.mod','module example');
  assert.equal(projectCheck().command,'go test ./...');
  write('Cargo.toml','[package]');
  assert.equal(projectCheck().command,'cargo test');
  write('package.json',JSON.stringify({scripts:{test:'echo PASS'}}));
  assert.equal(projectCheck().command,'cargo test');
  write('package.json',JSON.stringify({scripts:{test:'node --test'}}));
  const plan=projectCheck();
  assert.equal(plan.command,'npm test');
  const signal=new AbortController().signal;
  const denied=await runProjectCheck(plan,async()=>false,signal);
  assert.match(denied.attempt.reason,/declined/);
  const changed=await runProjectCheck(plan,async()=>{
    write('package.json',JSON.stringify({scripts:{test:'node --version'}}));
    return true;
  },signal);
  assert.equal(changed.attempt.exitCode,null);
  assert.match(changed.attempt.reason,/manifest/);
});

test('command approval, cancellation and timeout cannot become passing results',async t=>{
  const write=workspace(t);
  write('package.json',JSON.stringify({scripts:{test:'node check.cjs'}}));
  write('check.cjs','setTimeout(()=>process.exit(0),30000)');
  const controller=new AbortController();
  const cancelled=await runProjectCheck(projectCheck(),async()=>{
    controller.abort();
    return true;
  },controller.signal);
  assert.match(cancelled.attempt.reason,/cancelled/);
  process.env.SHELL_TIMEOUT_MS='1000';
  const timeout=await runProjectCheck(projectCheck(),async()=>true,new AbortController().signal);
  assert.match(timeout.attempt.reason,/timed out/);
  assert.ok(timeout.attempt.elapsedMs<15000);
});

test('full coding mode restarts the entire sequence when only the build fails', async () => {
  const run = await engineeringCase('full', {full:true});
  assert.equal(run.code, 0);
  assert.equal(run.accepted, true);
  const commands = ['npm run typecheck','npm run lint','npm test','npm run build'];
  assert.deepEqual(run.result.attempts.map(step => step.command), [...commands, ...commands]);
  assert.deepEqual(run.result.attempts.map(step => step.exitCode), [0,0,0,1,0,0,0,0]);
  assert.equal(run.result.repairs, 1);
  assert.doesNotMatch(run.requests[0].messages.at(-1).content, /--full/);
});
