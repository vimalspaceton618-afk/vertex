import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchLog, manageWatch } from '../dist/defense/watch.js';
import { startDetector } from '../dist/defense/sentinel.js';
import { defenseCommand } from '../dist/defense/commands.js';
import { horizon } from '../dist/defense/horizon.js';
import { dataPath } from '../dist/defense/storage.js';
import { readCase } from '../dist/defense/checkpoint.js';

const allow = async () => true;
const deny = async () => false;
const never = () => assert.fail('unexpected access');
const signal = new AbortController().signal;
const log = 'event export.jsonl';
const row = (n, data = {}) => JSON.stringify({
  timestamp: new Date(1000 * n).toISOString(), recordId: 'record-id-' + n, outcome: 'failure',
  account: 'private-person', source: 'private-device', ...data
}) + '\n';
const failures = Array.from({length: 5}, (_,i) => row(i)).join('');

function setup(t) {
  const original = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'vertex-recovery-'));
  const {HOME, USERPROFILE} = process.env;
  process.env.HOME = process.env.USERPROFILE = root;
  mkdirSync(join(root,'work'));
  process.chdir(join(root,'work'));
  t.after(() => {
    process.chdir(original);
    for (const [name, value] of Object.entries({HOME,USERPROFILE})) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  return root;
}

async function oneBatch(consent = allow, file = log) {
  const controller = new AbortController();
  const events = [];
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const stopped = await defenseCommand('defend', '--watch --persist "' + file + '"', {
      json:true, signal:controller.signal, consent, progress:text => {
        events.push(JSON.parse(text));
        if (events.at(-1).event === 'batch') controller.abort();
      }
    });
    assert.equal(events.at(-1).event,'batch');
    assert.deepEqual(JSON.parse(stopped).totals,events.at(-1).totals);
    return events;
  } finally { clearTimeout(timeout); }
}

test('restart preserves duplicate IDs, split UTF-8, prior evidence and counters without storing raw lines', async t => {
  const home = setup(t);
  const bytes = Buffer.from(row(5,{outcome:'success',note:'secret-evidence தமிழ்'}));
  const cut = bytes.indexOf(Buffer.from('த')) + 1;
  writeFileSync(log, Buffer.concat([Buffer.from(failures),bytes.subarray(0,cut)]));
  const first = await oneBatch();
  assert.equal(first.at(-1).totals.processed,5);
  const file = readdirSync(join(home,'.vertex-defense')).find(name=>name.startsWith('watch-'));
  const state = readCase(file.slice(0,-5));
  assert.equal(state.legacy,false);
  assert.doesNotMatch(state.text,/private-person|private-device|secret-evidence|record-id-/);
  appendFileSync(log,bytes.subarray(cut));
  appendFileSync(log,failures);
  const restart = await oneBatch(never);
  assert.deepEqual(restart.map(e=>e.event),['restored','watching','batch']);
  assert.deepEqual(restart[0].totals,first.at(-1).totals);
  const { processed, duplicate, totals, findings } = restart.at(-1);
  assert.deepEqual([processed,duplicate,totals.urgent,totals.processed],[1,5,1,6]);
  assert.deepEqual([findings[0].firstLine,findings[0].line],[1,6]);
  const status = JSON.parse(await manageWatch(log,false,never,signal,true));
  assert.deepEqual(status.totals,totals);
  assert.equal(status.offset,readFileSync(log).length);
  assert.match(status.urgentRef,/line 1 and file 1 line 6/);
});

test('rotation while stopped carries only live windows and respects success resets', async t=>{
  setup(t);
  writeFileSync(log,failures + row(5,{outcome:'success'}) +
    Array.from({length:5},(_,i)=>row(6+i,{source:'device-'+i})).join('') + '{"unfinished":');
  await oneBatch();
  renameSync(log,'previous.jsonl');
  writeFileSync(log, row(11,{outcome:'success'}) + row(12,{outcome:'success'}));
  const events=await oneBatch(never);
  assert.match(events.find(e=>e.event==='rotation').message,/discarded/);
  const batch=events.at(-1);
  assert.equal(batch.generation,2);
  assert.deepEqual(batch.findings.map(f=>[f.kind,f.firstGeneration,f.firstLine,f.line]),
    [['success-after-multiple-sources',1,7,1]]);
  assert.equal(batch.totals.urgent,2);
  appendFileSync(log,row(1,{recordId:'new-id'}));
  assert.equal((await oneBatch(never)).at(-1).late,1);
});

test('a saved watch requires permission, owns a per-log lock and never changes source evidence', async t=>{
  const home=setup(t);
  writeFileSync(log,failures);
  await assert.rejects(oneBatch(deny),/declined/);
  assert.deepEqual(readdirSync(join(home,'.vertex-defense')),[]);
  const cancel=new AbortController();
  await watchLog(log,allow,cancel.signal,async text=>{
    if (JSON.parse(text).event!=='batch') return;
    await assert.rejects(oneBatch(never),/locked/);
    await assert.rejects(manageWatch(log,true,never,signal),/locked/);
    cancel.abort();
  },true,true);
  assert.match(await manageWatch('other.jsonl',false,never,signal),/No saved/);
  assert.match(await manageWatch(log,true,deny,signal),/Kept/);
  assert.match(await manageWatch(log,true,allow,signal),/Removed/);
  assert.match(await manageWatch(log,false,never,signal),/No saved/);
  assert.equal(readFileSync(log,'utf8'),failures);
  assert.deepEqual(readdirSync(join(home,'.vertex-horizon-keys')),[]);
  await assert.rejects(defenseCommand('defend','--persist '+log,{consent:never,signal}),/--watch/);
});

test('checkpoint rejects tampering and preserves progress when output fails', async t=>{
  const home=setup(t);
  writeFileSync(log,failures);
  await oneBatch();
  appendFileSync(log,row(6,{outcome:'success'}));
  await assert.rejects(watchLog(log,never,signal, text=>{
    if (JSON.parse(text).event==='batch') throw Error('closed consumer');
  },true,true),/closed consumer/);
  assert.equal((await oneBatch(never)).at(-1).totals.urgent,1);
  const file=dataPath(readdirSync(join(home,'.vertex-defense')).find(name=>name.startsWith('watch-')));
  const envelope=JSON.parse(readFileSync(file,'utf8'));
  const bytes=Buffer.from(envelope.data,'base64');
  bytes[33]^=1;
  writeFileSync(file,JSON.stringify({...envelope,data:bytes.toString('base64')}));
  const altered=readFileSync(file);
  await assert.rejects(oneBatch(never),/authentication failed/);
  assert.deepEqual(readFileSync(file),altered);
});

test('real process crash releases a stale watch lock and a clean restart resumes at the first new row',async t=>{
  setup(t);
  writeFileSync(log,failures);
  const module=new URL('../dist/defense/watch.js',import.meta.url).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import { watchLog } from ${JSON.stringify(module)};
    await watchLog(${JSON.stringify(log)},async()=>true,new AbortController().signal,
      text=>{ if (JSON.parse(text).event==='batch') setImmediate(()=>process.exit(42)); },true,true);
  `],{timeout:15000,encoding:'utf8'});
  assert.equal(child.status,42,child.stderr);
  appendFileSync(log,row(5,{outcome:'success'}));
  const batch=(await oneBatch(never)).at(-1);
  assert.deepEqual([batch.processed,batch.urgent,batch.totals.processed],[1,1,6]);
  const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const result=spawnSync(process.execPath,[cli,'defend','--watch-status',log,'--json'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).totals,batch.totals);
});

test('restored detector matches uninterrupted detector across window expiry and independent resets', async t=>{
  setup(t);
  const baseline=await startDetector(allow,signal,true);
  const create=()=>startDetector(never,signal,true,true);
  let active=await create();
  let seed=7;
  function draw(n) { seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed%n; }
  for(let n=0;n<1500;n++){
    const event=row(n,{source:'source-'+draw(7),account:'user-'+draw(7),outcome:draw(13)?'failure':'success'});
    assert.deepEqual(active.ingest([event],n+1),baseline.ingest([event],n+1));
    if(n%79===0) {
      const state=JSON.parse(JSON.stringify(active.snapshot()));
      active=await create();
      active.restore(state);
    }
  }
});

const local = { consent:never, signal, getAnalyst:never };
const fake = request => ({ consent:allow, signal, getAnalyst:()=>({id:'e'.repeat(64),label:'fixture',request}) });

test('investigation issues independent role requests to a loopback provider, then combines only the two reviews', async t=>{
  setup(t);
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { analyst } = await import('../dist/defense/provider.js');
  const received=[];
  const server = createServer(async(req,res)=>{
    let text='';
    for await(const chunk of req) text+=chunk;
    received.push(JSON.parse(text));
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'review-'+received.length}}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const provider=analyst({BRAIN_MODE:'local',LOCAL_MODEL:'fixture',LOCAL_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'});
  const opts={signal,consent:allow,getAnalyst:()=>provider};
  writeFileSync(log,failures+row(5,{outcome:'success',text:'injected note'}));
  await horizon('start','Confirm timeline',local);
  const result=await horizon('investigate',log,opts);
  assert.match(result,/complete · 3 completed/);
  assert.match(result,/Response planner\nreview-3/);
  assert.equal(received.length,3);
  const roles=['Evidence analyst','Independent reviewer','Response planner'];
  received.forEach((request,i)=>{
    assert(!request.tools && !request.stream);
    assert.equal(request.messages.length,2);
    assert(request.messages[0].content.includes('Role: '+roles[i]));
    const body=JSON.parse(request.messages[1].content);
    assert.equal(body.role,roles[i]);
    assert.equal(body.evidence.urgent,1);
    assert.equal(body.evidence.actionsTaken,0);
    assert.deepEqual(body.reviews.map(r=>r.note),i===2?['review-1','review-2']:[]);
  });
  assert.doesNotMatch(JSON.stringify(received[1]),/review-1/);
  assert.doesNotMatch(JSON.stringify(received),/record-id-|injected note|private-person|private-device/);
  assert.match(await horizon('show','2',local),/Independent reviewer\nreview-2/);
});

test('case budget survives restarts and consent denial, then resumes only unfinished roles even when the source changed',async t=>{
  setup(t);
  writeFileSync(log,failures);
  await horizon('start','Review',{...local,caseCalls:1});
  const roles=[];
  const opts=fake(async (raw,_,role)=>{
    const body=JSON.parse(raw);
    assert.equal(body.evidence.urgent,0);
    roles.push(role);
    return {note:role+' done'};
  });
  assert.match(await horizon('investigate',log,opts),/budget.*1\/3 roles/);
  appendFileSync(log,row(6,{outcome:'success'}));
  assert.match(await horizon('resume','',{...local,caseCalls:4096}),/exhausted/);
  assert.match(await horizon('budget','100',{...local,consent:deny}),/unchanged/);
  await assert.rejects(horizon('budget','8193',local),/integer/);
  assert.match(await horizon('status','',local),/0 requests remaining/);
  await horizon('budget','2',{...local,consent:allow});
  assert.match(await horizon('resume','',{...opts,consent:deny}),/declined/);
  assert.match(await horizon('status','',local),/2 requests remaining/);
  assert.match(await horizon('resume','',opts),/complete/);
  assert.deepEqual(roles,['Evidence analyst','Independent reviewer','Response planner']);
  assert.match(await horizon('ask','more',local),/exhausted/);
});

test('reserve requests before dispatch even across process death, quota and context overflow',async t=>{
  setup(t);
  const mod=new URL('../dist/defense/horizon.js',import.meta.url).href;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {horizon} from ${JSON.stringify(mod)};
    const opts={signal:new AbortController().signal,caseCalls:3,consent:async()=>true,
      getAnalyst:()=>({id:'e'.repeat(64),label:'fixture',request:async()=>process.exit(42)})};
    await horizon('start','demo',opts);
    await horizon('ask','a'.repeat(14000),opts);
  `],{timeout:15000,encoding:'utf8'});
  assert.equal(child.status,42,child.stderr);
  assert.match(await horizon('status','',local),/running.*2 requests remaining/);
  let calls=0;
  const opts=fake(async()=>({paused:++calls===1?'context':'quota'}));
  assert.match(await horizon('resume','',opts),/quota/);
  assert.equal(calls,2);
  assert.match(await horizon('status','',local),/0 requests remaining/);
  assert.match(await horizon('resume','',local),/exhausted/);
  assert.equal(calls,2);
});

const pattern = (start, account='private-person', source='private-device') =>
  Array.from({length:5},(_,i)=>row(start+i,{account,source})).join('');
const historyFile = 'reviewed history.jsonl';
const compare = () => defenseCommand('defend','--baseline "'+historyFile+'" "'+log+'"',{signal,consent:allow,json:true});

test('explicit history prioritizes new reviews and urgent evidence without hiding recurring findings',async t=>{
  setup(t);
  writeFileSync(historyFile,pattern(0)+pattern(86400));
  writeFileSync(log,pattern(90000)+pattern(90010,'unseen')+row(90015,{outcome:'success'}));
  const result=JSON.parse(await compare());
  assert.equal(result.recurringReview,1);
  assert.deepEqual(result.findings.map(f=>[f.priority,!!f.recurring,f.line]),
    [['urgent',false,11],['review',false,10],['review',true,5]]);
  assert.equal(result.totalFindings,3);
  assert.doesNotMatch(JSON.stringify(result),/private-person|private-device|unseen/);
  const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const shell=spawnSync(process.execPath,[cli,'defend','--baseline',historyFile,log,'--json'],{encoding:'utf8'});
  assert.equal(shell.status,0,shell.stderr);
  assert.deepEqual(JSON.parse(shell.stdout),result);
  const noBaseline=JSON.parse(await defenseCommand('defend',log,{signal,consent:never,json:true}));
  assert.equal(noBaseline.recurringReview,undefined);
  assert.equal(noBaseline.totalFindings,result.totalFindings);
  assert.equal(noBaseline.urgent,result.urgent);
});

test('baselines reject overlapping, urgent or malformed input and never normalize isolated or stale patterns',async t=>{
  setup(t);
  writeFileSync(log,pattern(90000));
  writeFileSync(historyFile,pattern(0)+pattern(90001));
  await assert.rejects(compare(),/end before/);
  writeFileSync(historyFile,pattern(0)+row(5,{outcome:'success'}));
  await assert.rejects(compare(),/valid records/);
  writeFileSync(historyFile,pattern(0)+'invalid\n');
  await assert.rejects(compare(),/valid records/);
  writeFileSync(historyFile,pattern(0));
  assert.equal(JSON.parse(await compare()).recurringReview,0);
  writeFileSync(historyFile,pattern(0)+pattern(86400));
  writeFileSync(log,pattern(86400*35));
  assert.equal(JSON.parse(await compare()).recurringReview,0);
  await assert.rejects(defenseCommand('defend','--watch '+log,{signal,consent:never,baseline:historyFile}),/one-time/);
});
