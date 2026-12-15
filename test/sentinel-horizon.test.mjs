import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, symlinkSync, statSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defend } from '../dist/defense/sentinel.js';
import { horizon } from '../dist/defense/horizon.js';
import { analyst } from '../dist/defense/provider.js';
import { workspaceId, dataPath, publish } from '../dist/defense/storage.js';
import { validateDaemonPayload } from '../dist/core/daemon.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const allow = async () => true;
const deny = async () => false;
const never = async () => assert.fail('unexpected action');
const signal = new AbortController().signal;
const id = 'a'.repeat(64);
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'vx-case-'));
  const work = join(root, 'workspace');
  mkdirSync(work);
  const cwd = process.cwd(), {HOME, USERPROFILE} = process.env;
  process.chdir(work);
  process.env.HOME = process.env.USERPROFILE = root;
  t.after(() => {
    process.chdir(cwd);
    if (HOME === undefined) delete process.env.HOME; else process.env.HOME = HOME;
    if (USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = USERPROFILE;
    rmSync(root, {recursive:true,force:true,maxRetries:5});
  });
  return root;
}

function options(fn, extra = {}) {
  return { signal, consent: allow, window:1024, calls:16, getAnalyst: () => ({
    id, label: 'fixture', request: async (body, abort) => fn(JSON.parse(body), abort)
  }), ...extra };
}
function event(seconds, eventId = 4625, account = 'private-user', source = 'source-name') {
  return JSON.stringify({timestamp: new Date(seconds * 1000).toISOString(), eventId, account, source, note: 'untrusted'});
}
const sample = [0,1,2,3,4].map(n=>event(n)).concat(event(10,4624)).join('\n');

test('defense installation requires one explicit grant, verifies every use and fails closed on tampering', async t => {
  setup(t);
  writeFileSync('events.jsonl', sample);
  assert.equal((await defend('', never, signal)).installed, false);
  await assert.rejects(defend('events.jsonl', deny, signal), /denied/);
  const file = dataPath('sentinel-auth-v1.json');
  assert(!existsSync(file));
  const controller = new AbortController();
  await assert.rejects(defend('events.jsonl', async () => {controller.abort(); return true;}, controller.signal));
  assert(!existsSync(file));
  const first = await defend('events.jsonl', async message => {
    assert.match(message,/sentinel-auth v1/);
    assert.match(message,/SHA-256 [a-f0-9]{64}/);
    return true;
  }, signal);
  assert.equal(first.urgent,1);
  assert.equal(first.actionsTaken,0);
  assert.doesNotMatch(JSON.stringify(first), /private-user|source-name|untrusted/);
  assert.deepEqual(await defend('events.jsonl', never, signal),first);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777,0o600);
  writeFileSync(file,'{"name":"unexpected"}');
  await assert.rejects(defend('events.jsonl', never, signal), /integrity/);
});

test('time windows use timestamps, separate sources, reset after success, and retain original line numbers',async t=>{
  setup(t);
  const rows=[event(300,4624),event(301,4624),'bad',event(0),event(1),event(2),event(3),event(4),
    event(20,4624,'private-user','other'),event(315,4625,'A'),event(316,4625,'B'),
    event(317,4625,'C'),event(318,4625,'D'),event(319,4625,'E')];
  writeFileSync('log.jsonl',rows.join('\n'));
  const result=await defend('log.jsonl',allow,signal);
  assert.equal(result.processed,13);
  assert.equal(result.skipped,1);
  assert.deepEqual(result.findings.map(f=>[f.kind,f.firstLine,f.line]),[
    ['success-after-failures',4,1],['repeated-failures',4,8],['multiple-accounts',10,14]
  ]);
  writeFileSync('log.jsonl',sample.replace(event(10,4624),event(301,4624)));
  assert.equal((await defend('log.jsonl',never,signal)).urgent,0);
});

test('invalid or escaping evidence and linked files never trigger installation', async t=>{
  const home=setup(t);
  writeFileSync(join(home,'outside.jsonl'),sample);
  await assert.rejects(defend('../outside.jsonl',never,signal));
  await assert.rejects(defend('.secret.jsonl',never,signal));
  if(process.platform!=='win32'){
    symlinkSync('../outside.jsonl','link.jsonl');
    await assert.rejects(defend('link.jsonl',never,signal), /Linked/);
    symlinkSync(home,join(home,'.vertex-defense'));
    await assert.rejects(defend('',never,signal),/Unsafe/);
  }
});

test('CLI, forced approval, piped consent and daemon cannot bypass dedicated defense commands',t=>{
  const root=setup(t);
  writeFileSync('events.jsonl',sample);
  const opts={encoding:'utf8',input:'yes\n',env:{...process.env,MOCK_TTY:'1'}};
  for (const args of [['defend','events.jsonl'],['defend','events.jsonl','--yes'],['--yes','horizon','start','hidden'],['--run','/horizon ask private']]){
    const child=spawnSync(process.execPath,[cli,...args],opts);
    assert.equal(child.status,1,child.stderr);
    assert.match(child.stderr,/permission|dedicated/);
  }
  assert(!existsSync(join(root,'.vertex-defense')));
  for(const prompt of ['/defend file.jsonl','  /HORIZON\nask secret'])
    assert.equal(validateDaemonPayload({prompt}).ok,false);
  const status=JSON.parse(execFileSync(process.execPath,[cli,'defend','--json'],opts));
  assert.equal(status.installed,false);
});

test('Horizon retries context overflow at the same boundary and resumes only unfinished input after quota', async t=>{
  setup(t);
  const text='start 🛡️ தமிழ்\n'.repeat(200);
  writeFileSync('brief.txt',text);
  let calls=0, first;
  const opts=options(async body=>{
    calls++;
    assert.equal(body.goal,'Investigate');
    if(calls===1) return {paused:'context'};
    if(calls===2) {first=body.evidence;return {note:'verified part one'};}
    return {paused:'quota'};
  },{window:2048});
  await horizon('start','Investigate',opts);
  assert.match(await horizon('file','brief.txt',opts),/quota/);
  assert.equal(calls,3);
  assert.equal((await horizon('show','1',opts)).split('\n').at(-1),'verified part one');
  writeFileSync('brief.txt',text+'changed');
  await assert.rejects(horizon('resume','brief.txt',opts),/changed/);
  writeFileSync('brief.txt',text);
  const remaining=[];
  const result=await horizon('resume','brief.txt',options(async body=>{
    assert.ok(body.recalled.length);
    remaining.push(body.evidence);
    return {note:'part '+body.segment};
  }));
  assert.match(result,/complete/);
  assert.equal(first+remaining.join(''),text);
  assert.match(await horizon('resume','',opts),/nothing pending/);
  assert.equal(calls,3);
  const raw=readFileSync(dataPath(workspaceId()+'.json'),'utf8');
  assert(!raw.includes(JSON.stringify(text).slice(1,-1)));
});

test('Horizon requires fresh approval, separates workspaces, masks submitted secrets, pins endpoints and deletes on consent',async t=>{
  const home=setup(t);
  const seen=[];
  const opts=options(async body=>{seen.push(body);return {note:'brief'};});
  await horizon('start','Goal\nOPENAI_API_KEY=secret-value',opts);
  assert.match(await horizon('ask','denied',{...opts,consent:deny}),/declined/);
  assert.equal(seen.length,0);
  await horizon('ask','Observe\npassword: secret-value\nAuthorization: Bearer secret-value',opts);
  assert.doesNotMatch(JSON.stringify(seen),/secret-value|denied/);
  assert.doesNotMatch(readFileSync(dataPath(workspaceId()+'.json'),'utf8'),/secret-value|denied/);
  await assert.rejects(horizon('ask','more',{...opts,getAnalyst:()=>({...opts.getAnalyst(),id:'b'.repeat(64)})}),/original/);
  const current=process.cwd();
  process.chdir(home);
  assert.match(await horizon('status','',opts),/No Horizon/);
  process.chdir(current);
  assert.match(await horizon('forget','',{...opts,consent:deny}),/Kept/);
  await horizon('forget','',opts);
  assert.deepEqual(readdirSync(join(home,'.vertex-defense')),[]);
});

test('cancel, lock contention and call caps preserve the cursor for later runs',async t=>{
  setup(t);
  const cancel=new AbortController();
  const opts=options(async ()=>{
    await assert.rejects(horizon('resume','',options(never)),/locked/);
    cancel.abort();
    return {note:'must not commit'};
  },{signal:cancel.signal});
  await horizon('start','test',opts);
  assert.match(await horizon('ask','x'.repeat(1550),opts),/cancelled.*0 completed/);
  const once=options(async()=>({note:'ok'}),{calls:1});
  assert.match(await horizon('resume','',once),/call-limit.*1 completed/);
  assert.match(await horizon('resume','',once),/call-limit.*2 completed/);
  assert.match(await horizon('resume','',once),/complete.*3 completed/);
  publish(workspaceId()+'.lock',String(process.pid));
  await assert.rejects(horizon('ask','text',once),/locked/);
});

test('Horizon review passes findings only and retrieves a relevant older note after compaction',async t=>{
  setup(t);
  writeFileSync('events.jsonl',sample);
  const seen=[];
  const opts=options(async body=>{
    seen.push(body);
    return {note:body.segment===1?'Zephyr confirmed':'later'};
  });
  await horizon('start','Assess',opts);
  await horizon('review','events.jsonl',opts);
  assert.match(seen[0].evidence,/success-after-failures/);
  assert.doesNotMatch(seen[0].evidence,/private-user|source-name|untrusted/);
  for(let n=0;n<8;n++) await horizon('ask','next',opts);
  await horizon('ask','Zephyr',opts);
  assert.ok(seen.at(-1).recalled.length<=6);
  assert.ok(seen.at(-1).recalled.some(r=>r.segment===1));
});

test('real HTTP protocol rejects unsolicited tools, quota, redirects, incomplete replies and private reasoning',async t=>{
  setup(t);
  const cases=[
    [400,{error:{code:'context_length_exceeded'}},'context'],
    [429,{error:{type:'insufficient_quota'}},'quota'],
    [429,{error:{code:'rate_limit_exceeded'}},'rate-limit'],
    [402,{},'quota'],
    [302,{},'provider'],
    [200,{choices:[{finish_reason:'stop',message:{tool_calls:[{}],content:'fake'}}]},'unsafe-response'],
    [200,{choices:[{finish_reason:'length',message:{content:'partial'}}]},'incomplete'],
    [200,{choices:[{finish_reason:'stop',message:{content:'<think>hidden</think>Final'}}]},null],
  ];
  const requests=[];
  const server=createServer(async(req,res)=>{
    let data='';
    for await(const chunk of req) data+=chunk;
    const [status,body]=cases[requests.length];
    requests.push(JSON.parse(data));
    res.writeHead(status,{Location:'/redirect', 'Content-Type':'application/json'});
    res.end(JSON.stringify(body));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const env={BRAIN_MODE:'offline',LOCAL_MODEL:'fixture',LOCAL_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'};
  const provider=analyst(env);
  for(const [,,reason] of cases){
    const reply=await provider.request('test',signal);
    assert.deepEqual(reply,reason?{paused:reason}:{note:'Final'});
  }
  assert.equal(requests.length,cases.length);
  assert.ok(requests.every(r=>!r.tools && !r.stream));
  assert.throws(()=>analyst({...env,LOCAL_BASE_URL:'https://example.invalid'}),/loopback/);
  assert.throws(()=>analyst({...env,BRAIN_ROUTING_MAP:'{"*":["cloud","local"]}'}),/one Sentinel/);
});

test('unknown timestamps and invalid outcomes are skipped and no threat verdict is fabricated', async t => {
  setup(t);
  const common = { timestamp: '2026-02-15T01:00:00Z', account: 'user', source: 'workstation', outcome: 'success' };
  writeFileSync('events.jsonl', [common, {...common, timestamp: '2026-02-30T01:00:00Z'},
    {...common, outcome:'guess'}, {...common, eventId:4625}].map(row=>JSON.stringify(row)).join('\n'));
  const result = await defend('events.jsonl', allow, signal);
  assert.equal(result.skipped, 3);
  assert.equal(result.totalFindings, 0);
  assert.match(result.assessment, /unassessed/);
});

test('unchangeable context is attempted only once and invalid caps fail closed', async t => {
  setup(t);
  let attempts = 0;
  const opts = options(async () => { attempts++; return {paused:'context'}; }, {window:16000});
  await horizon('start','Analyze',opts);
  await assert.rejects(horizon('ask','short',{...opts,calls:0}),/integer/);
  assert.match(await horizon('ask','short',opts),/context/);
  assert.equal(attempts,1);
});

test('a new process resumes a case after a crash without assuming previous approval', async t => {
  setup(t);
  const opts=options(async () => ({paused:'quota'}));
  await horizon('start','Review',opts);
  await horizon('ask','interrupted',opts);
  const previous = spawnSync(process.execPath,['-e','process.exit(0)']);
  assert.equal(previous.status,0);
  publish(workspaceId()+'.lock',String(previous.pid));
  assert.match(await horizon('resume','',options(never,{consent:deny})),/declined/);
  assert.match(await horizon('status','',opts),/quota/);
  assert.match(await horizon('resume','',options(async () => ({note:'Recovered'}))),/Recovered/);
});

test('long cases preserve exact input order over several request budgets',async t=>{
  setup(t);
  const original='Synthetic status update\n'.repeat(4000);
  writeFileSync('case.md',original);
  const parts=[];
  const opts=options(async body=>{
    assert.equal(body.segment,parts.length+1);
    assert.ok(body.recalled.length<=6);
    parts.push(body.evidence);
    return {note:'Summary '+body.segment};
  },{calls:25});
  await horizon('start','Evaluate notes',opts);
  let state=await horizon('file','case.md',opts);
  let resumes=0;
  while(state.includes('call-limit') && resumes++<10) state=await horizon('resume','case.md',opts);
  assert.match(state,/complete/);
  assert(resumes>2 && parts.length>100);
  assert.equal(parts.join(''),original);
});
