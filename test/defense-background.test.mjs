import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defenseCommand } from '../dist/defense/commands.js';
import { horizon } from '../dist/defense/horizon.js';
import { monitorSession, monitorStatus, stopMonitor } from '../dist/defense/monitor-state.js';
import { acquire, dataPath, publish } from '../dist/defense/storage.js';
import { manageWatch, watchAlerts, watchId, watchLog } from '../dist/defense/watch.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const worker = new URL('../dist/defense/monitor-worker.js', import.meta.url);
const signal = new AbortController().signal;
const allow = async () => true;
const deny = async () => false;
const never = () => assert.fail('unexpected provider call or approval');
const log = 'test events.jsonl';
const row = (i, patch={})=>JSON.stringify({
  timestamp:new Date(i*1000).toISOString(), account:'sensitive-person', source:'sensitive-device',
  recordId:'event-id-'+i, outcome:'failure', extra:'private raw text', ...patch
})+'\n';
const sample = Array.from({length:5},(_,i)=>row(i)).join('');
const success = row(5,{outcome:'success'});

function setup(t) {
  const original = process.cwd();
  const root = mkdtempSync(join(tmpdir(),'vx-background-'));
  const { HOME, USERPROFILE } = process.env;
  process.env.HOME = process.env.USERPROFILE = root;
  mkdirSync(join(root,'workspace'));
  process.chdir(join(root,'workspace'));
  writeFileSync(log,sample);
  t.after(async ()=>{
    try { await stopMonitor(watchId(log), signal); }
    finally {
      process.chdir(original);
      for (const [k,v] of Object.entries({HOME,USERPROFILE})) {
        if (v===undefined) delete process.env[k];
        else process.env[k]=v;
      }
      rmSync(root,{recursive:true,force:true,maxRetries:8});
    }
  });
  return root;
}

const invoke = (options,consent=never) => defenseCommand('defend',options+' "'+log+'"',{signal,consent,json:true});
const readStatus = async () => JSON.parse(await invoke('--watch-status'));
async function until(predicate) {
  const end=Date.now()+15000;
  while(Date.now()<end) {
    const status=await readStatus();
    if(predicate(status)) return status;
    await delay(100);
  }
  assert.fail('Watch did not reach expected state');
}
async function snapshot() {
  const controller=new AbortController();
  await watchLog(log,allow,controller.signal,line=>{
    if(JSON.parse(line).event==='batch') controller.abort();
  },true,true);
}

test('background startup and installation require separate approval, valid duration and scoped input',async t=>{
  const home=setup(t);
  await assert.rejects(invoke('--background',deny),/declined/);
  assert(!existsSync(join(home,'.vertex-defense')));
  for(const flags of ['--hours 0 --background','--background --hours 169','--background --hours 1.5',
    '--hours 2','--alerts --watch','--stop --background','--watch-status --stop'])
    await assert.rejects(invoke(flags),/hours|--watch/);
  await assert.rejects(defenseCommand('defend','--background ../events.jsonl',{signal,consent:never}),/workspace/);
  const prompts=[];
  await assert.rejects(invoke('--background --hours 4',async message=>{
    prompts.push(message);return prompts.length===1;
  }),/denied/);
  assert.match(prompts[0],/4 hours/);
  assert.match(prompts[1],/Install sentinel/);
  assert(!existsSync(join(home,'.vertex-defense')));
  for(const args of [['defend','--background',log],['defend','--yes','--background',log],
    ['defend','--daemon','--background',log],['--run','/defend --background '+log]]){
    const run=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',input:'yes\nyes\n',timeout:15000});
    assert.equal(run.status,1,run.stderr);
    assert.match(run.stderr,/permission|dedicated/);
  }
  assert.equal(spawnSync(process.execPath,[fileURLToPath(worker),log],{timeout:8000}).status,1);
  assert(!existsSync(join(home,'.vertex-defense')));
});

test('detached worker survives launcher exit, tracks rotation, stops cleanly and resumes without sharing identities',async t=>{
  const home=setup(t);
  const module=new URL('../dist/defense/commands.js',import.meta.url).href;
  const parent=spawnSync(process.execPath,['--input-type=module','-e',`
    import {defenseCommand} from ${JSON.stringify(module)};
    await defenseCommand('defend','--background --hours 2 test events.jsonl',
      {consent:async()=>true,signal:new AbortController().signal});
  `],{encoding:'utf8',timeout:35000});
  assert.equal(parent.status,0,parent.stderr);
  const current=await readStatus();
  assert.equal(current.background.state,'active');
  assert.equal(Date.parse(current.background.expiresAt)-Date.parse(current.background.startedAt),7200000);
  assert.equal(current.totals.processed,5);
  await assert.rejects(invoke('--background'),/already monitoring/);
  await assert.rejects(manageWatch(log,true,never,signal),/locked/);
  renameSync(log,'previous.jsonl');
  await until(s=>s.background.state==='waiting');
  writeFileSync(log,success);
  await until(s=>s.background.state==='active' && s.totals.urgent===1);
  const report=JSON.parse(await invoke('--alerts'));
  assert.equal(report.actionsTaken,0);
  assert.deepEqual(report.findings.map(f=>[f.kind,f.firstGeneration,f.generation]),
    [['success-after-failures',1,2],['repeated-failures',1,1]]);
  assert.doesNotMatch(JSON.stringify(report),/sensitive|private raw|event-id|salt|digest|instance/);
  for (const name of readdirSync(join(home,'.vertex-defense'))) {
    const data=readFileSync(dataPath(name),'utf8');
    assert.doesNotMatch(data,/sensitive|private raw|event-id|test events|success-after-failures/);
  }
  assert.equal(JSON.parse(await invoke('--stop')).state,'stopped');
  assert.equal((await readStatus()).background.state,'stopped');
  assert.equal(JSON.parse(await invoke('--stop')).state,'inactive');
  const approvals=[];
  await invoke('--background',async text=>{ approvals.push(text); return true; });
  assert.equal(approvals.length,1);
  assert.equal((await readStatus()).totals.processed,6);
  await invoke('--stop');
  await invoke('--forget-watch',allow);
  assert.equal(monitorStatus(watchId(log)).state,'inactive');
  assert.equal(readFileSync(log,'utf8'),success);
});

test('a failed or abandoned startup never claims a second writer or leaves a running worker',async t=>{
  setup(t);
  await snapshot();
  const id=watchId(log);
  const release=acquire(id);
  try { await assert.rejects(invoke('--background',allow),/locked/); } finally { release(); }
  const child=fork(worker,[],{execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
  const exited=once(child,'exit');
  const message=once(child,'message');
  child.send({file:log,id,hours:1});
  try { assert.equal((await message)[0],'ready'); }
  finally {
    if (child.connected) child.disconnect();
    await exited;
  }
  assert(!existsSync(dataPath(id+'.lock')));
  assert.equal(monitorStatus(id).state,'stopped');
  const original=readFileSync(dataPath(id+'.json'));
  writeFileSync(dataPath(id+'.key'),'f'.repeat(64));
  await assert.rejects(invoke('--background',allow),/authentication failed/);
  assert.deepEqual(readFileSync(dataPath(id+'.json')),original);
});

test('expired monitors stop and delayed stop files cannot target a new run',t=>{
  setup(t);
  const id=watchId(log);
  const release=acquire(id);
  const now=Date.now();
  let tick=now;
  t.mock.method(Date,'now',()=>tick);
  try {
    const first=monitorSession(id,1,new AbortController());
    first.pulse(false);
    const old=JSON.parse(readFileSync(dataPath(id+'-monitor.json'),'utf8'));
    first.finish(false);
    publish('stop-'+old.instance+'.lock',old.instance);
    const controller=new AbortController();
    const second=monitorSession(id,1,controller);
    second.pulse(false);
    assert(!controller.signal.aborted);
    tick+=16000;
    assert.equal(monitorStatus(id).state,'stale');
    second.pulse(false);
    assert.equal(monitorStatus(id).state,'active');
    tick=now+3600000;
    second.pulse(false);
    assert(controller.signal.aborted);
    second.finish(false);
    assert.equal(monitorStatus(id).state,'expired');
  } finally { release(); }
});

test('replacement links stop background monitoring without changing the last checkpoint', {skip:process.platform==='win32'}, async t=>{
  setup(t);
  await invoke('--background',allow);
  const previous=readFileSync(dataPath(watchId(log)+'.json'));
  renameSync(log,'other.jsonl');
  symlinkSync('other.jsonl',log);
  await until(s=>s.background.state==='failed');
  assert.deepEqual(readFileSync(dataPath(watchId(log)+'.json')),previous);
});

test('a budgeted review uses frozen watch evidence and verifies freshness locally', async t=>{
  setup(t);
  appendFileSync(log,success);
  await snapshot();
  const local={signal,consent:never,getAnalyst:never};
  const calls=[];
  const opts={signal,consent:allow,getAnalyst:()=>({id:'a'.repeat(64),label:'fixture',
    request:async raw=>{calls.push(JSON.parse(raw));return {note:'Review response'};}})};
  await horizon('start','Review observed alerts',{...local,caseCalls:3});
  await assert.rejects(horizon('verify-watch',log,local),/Complete a watch investigation/);
  assert.match(await horizon('investigate-watch',log,{...opts,consent:deny}),/declined/);
  assert.equal(calls.length,0);
  assert.match(await horizon('investigate-watch',log,{...opts,calls:1}),/call-limit/);
  appendFileSync(log,row(6));
  assert.match(await horizon('resume','',opts),/complete/);
  assert.equal(calls.length,3);
  for(const call of calls) {
    assert.equal(call.evidence.processed,6);
    assert.equal(call.evidence.urgent,1);
    assert.doesNotMatch(JSON.stringify(call),/sensitive|private raw|event-id|salt|digest|instance|test events/);
  }
  assert.match(await horizon('verify-watch',log,local),/log changed/);
  await snapshot();
  assert.match(await horizon('verify-watch',log,local),/Saved evidence changed/);
  await horizon('budget','3',{...local,consent:allow});
  await horizon('investigate-watch',log,opts);
  assert.match(await horizon('verify-watch',log,local),/segment 6.*match/);
  assert.match(await horizon('status','',local),/0 requests remaining/);
  assert.equal(calls.length,6);
});

test('recent findings are bounded and older encrypted checkpoints report omitted history',async t=>{
  setup(t);
  const rows=Array.from({length:60},(_,i)=>Array.from({length:5},(_,n)=>row(i*400+n)).join('')).join('');
  writeFileSync(log,rows);
  await snapshot();
  const recent=JSON.parse(watchAlerts(log,true));
  assert.deepEqual([recent.totalFindings,recent.findings.length,recent.omitted],[60,50,10]);
  const { readCase,writeCase }=await import('../dist/defense/checkpoint.js');
  const id=watchId(log);
  const checkpoint=readCase(id);
  const old=JSON.parse(checkpoint.text);
  delete old.recent;
  writeCase(id,JSON.stringify(old),'update',checkpoint.keyId);
  const prior=JSON.parse(watchAlerts(log,true));
  assert.deepEqual([prior.totalFindings,prior.findings.length,prior.omitted],[60,0,60]);
});
