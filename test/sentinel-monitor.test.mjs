import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startDetector, defend } from '../dist/defense/sentinel.js';
import { horizon } from '../dist/defense/horizon.js';
import { dataPath, publish, workspaceId } from '../dist/defense/storage.js';
import { LogCursor, watchLog } from '../dist/defense/watch.js';

const signal = new AbortController().signal;
const allow = async () => true;
const never = () => assert.fail('unexpected permission or network activity');
const local = { consent: never, signal, getAnalyst: never };
const notes = { signal, consent: allow, getAnalyst: () => ({
  id: 'c'.repeat(64), label: 'local fixture', request: async () => ({ note: 'saved result' })
}) };
function isolate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vx-watch-'));
  const original = process.cwd();
  const { HOME, USERPROFILE } = process.env;
  process.env.HOME = process.env.USERPROFILE = dir;
  mkdirSync(join(dir, 'work'));
  process.chdir(join(dir, 'work'));
  t.after(() => {
    process.chdir(original);
    for (const [k, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[k]; else process.env[k] = value;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 6 });
  });
}

const log = 'events.jsonl';
const event = (number, patch = {}) => JSON.stringify({
  timestamp: new Date(1000 * number).toISOString(), account: 'sample-person', source: 'private-source',
  recordId: 'row-' + number, outcome: 'failure', ...patch
}) + '\n';
const cluster = Array.from({length: 5}, (_, i) => event(i)).join('');

test('correlates distributed failures, prioritizes later success and never returns identity fields', async t => {
  isolate(t);
  const rows = Array.from({length: 5}, (_, i) => event(i, {source: 'private-' + i}));
  writeFileSync(log, rows.reverse().join('') + rows[0] + event(5,{outcome:'success'}) + event(6,{outcome:'success'}));
  const report = await defend(log, allow, signal);
  assert.equal(report.duplicate, 1);
  assert.equal(report.processed, 7);
  assert.deepEqual(report.findings.map(f => [f.kind, f.count, f.line]), [
    ['success-after-multiple-sources',5,7], ['multiple-sources',5,1]
  ]);
  assert.doesNotMatch(JSON.stringify(report), /sample-person|private-|row-/);
});

test('replays, old failures, independent identities and activity separated by success stay below threshold',async t=>{
  isolate(t);
  const detector = await startDetector(allow, signal, false);
  const events = [
    ...Array(10).fill(event(0)), event(1), event(2), event(3),
    event(4,{outcome:'success'}), event(5), event(6), event(7), event(8),
    ...Array.from({length:15},(_,n)=>event(500+n*301,{source:'different-'+n})),
    ...Array.from({length:20},(_,n)=>event(6000+n,{source:'device-'+n,account:'person-'+n})),
  ];
  const batch=detector.ingest(events);
  assert.equal(batch.duplicate,9);
  assert.equal(batch.totalFindings,0);
  assert.equal(detector.ingest([event(100)]).late,1);
});

test('watch waits for complete UTF-8 rows, follows rotation and preserves evidence references', async t=>{
  isolate(t);
  writeFileSync(log, cluster);
  const cursor = new LogCursor(log, await startDetector(allow,signal,true));
  assert.equal(cursor.poll().report.totalFindings, 1);
  assert.equal(cursor.poll().report, undefined);
  const line = Buffer.from(event(6,{account:'தமிழ்'}));
  const split = line.indexOf(Buffer.from('த')) + 1;
  appendFileSync(log,line.subarray(0,split));
  assert.equal(cursor.poll().report, undefined);
  appendFileSync(log,line.subarray(split));
  assert.equal(cursor.poll().report.processed,1);
  appendFileSync(log,'{"unfinished":');
  cursor.poll();
  renameSync(log, 'older.jsonl');
  assert.equal(cursor.poll().waiting,true);
  assert.equal(cursor.poll().waiting,false);
  writeFileSync(log, cluster + event(7,{outcome:'success'}));
  const change=cursor.poll();
  assert(change.replaced && change.discarded);
  assert.equal(change.report.duplicate,5);
  assert.equal(change.report.urgent,1);
  const hit=change.report.findings[0];
  assert.deepEqual([hit.firstGeneration,hit.firstLine,hit.generation,hit.line],[1,1,2,6]);
  assert.equal(cursor.poll().report,undefined);
});

test('copy-truncate, oversized lines, invalid encoding and a replacement symlink never mix input',async t=>{
  isolate(t);
  writeFileSync(log,event(0));
  const cursor=new LogCursor(log,await startDetector(allow,signal,true));
  cursor.poll();
  writeFileSync(log,'x'.repeat(110000)+'\n');
  appendFileSync(log,Buffer.from([0xff,10]));
  appendFileSync(log,event(1));
  const a=cursor.poll();
  assert(a.replaced && a.more);
  const b=cursor.poll();
  assert.equal(b.report.processed,1);
  assert.equal(b.report.skipped,2);
  if(process.platform!=='win32'){
    renameSync(log,'moved.jsonl');
    symlinkSync('moved.jsonl',log);
    assert.throws(()=>cursor.poll(),/Linked/);
  }
});

test('monitor cancels promptly, emits JSON lines only, and needs consent before installing',async t=>{
  isolate(t);
  writeFileSync(log,cluster);
  await assert.rejects(watchLog(log,async()=>false,signal,never),/denied/);
  const cancel=new AbortController();
  const batches=[];
  const end=await watchLog(log,allow,cancel.signal,text=>{
    const msg=JSON.parse(text);
    batches.push(msg);
    if(msg.event==='batch') cancel.abort();
  },true);
  assert.equal(JSON.parse(end).event,'stopped');
  assert.deepEqual(JSON.parse(end).totals,batches[1].totals);
  assert.deepEqual(batches.map(b=>b.event),['watching','batch']);
  assert.equal(batches[1].totalFindings,1);
  assert.doesNotMatch(JSON.stringify(batches), /sample-person|private-source/);
});

test('a routine batch keeps earlier urgent evidence visible and waits for the previous output', async t => {
  isolate(t);
  writeFileSync(log, cluster + event(5,{outcome:'success'}) + '\n'.repeat(99000) + event(6));
  const cancel = new AbortController();
  const frames = [];
  let writing = false;
  const result = await watchLog(log, allow, cancel.signal, async text => {
    assert.equal(writing, false);
    writing = true;
    await new Promise(resolve => setTimeout(resolve, 10));
    if (text.startsWith('Watching ·')) frames.push(text);
    if (frames.length === 2) cancel.abort();
    writing = false;
  });
  assert.equal(writing, false);
  assert.match(frames[1], /Watch total · 7 accepted · 2 signals · 1 urgent/);
  assert.match(frames[1], /Urgent evidence · file 1 line 1 and file 1 line 6/);
  assert.match(result, /7 accepted · 2 signals · 1 urgent/);
});

test('encrypted checkpoints use separate private keys, random nonces and survive a new read',async t=>{
  isolate(t);
  await horizon('start','sensitive case',local);
  const file=dataPath(workspaceId()+'.json'), key=dataPath(workspaceId()+'.key');
  assert.notEqual(dirname(key),dirname(file));
  if(process.platform!=='win32') {
    assert.equal(statSync(key).mode & 0o777,0o600);
    assert.equal(statSync(dirname(key)).mode & 0o777,0o700);
  }
  const first=JSON.parse(readFileSync(file,'utf8'));
  await horizon('ask','private evidence',notes);
  const contents=readFileSync(file,'utf8');
  const next=JSON.parse(contents);
  assert.equal(next.version,2);
  assert.notEqual(first.data.slice(0,16),next.data.slice(0,16));
  assert.doesNotMatch(contents,/sensitive case|saved result|private evidence/);
  assert(!contents.includes(readFileSync(key,'utf8')));
  assert.match(await horizon('show','1',local),/saved result/);
  await horizon('forget','',notes);
  assert.throws(()=>statSync(key),{code:'ENOENT'});
  assert.throws(()=>statSync(file),{code:'ENOENT'});
});

test('missing keys, tampering, downgrade and workspace substitution fail closed',async t=>{
  isolate(t);
  await horizon('start','test',local);
  const file=dataPath(workspaceId()+'.json'), key=dataPath(workspaceId()+'.key');
  const original=readFileSync(file,'utf8'), secret=readFileSync(key,'utf8');
  unlinkSync(key);
  await assert.rejects(horizon('ask','anything',local),/key missing/);
  assert.equal(readFileSync(file,'utf8'),original);
  writeFileSync(key,'0'.repeat(64),{mode:0o600});
  await assert.rejects(horizon('status','',local),/authentication failed/);
  writeFileSync(key,secret);
  const envelope=JSON.parse(original);
  const binary=Buffer.from(envelope.data,'base64');
  binary[30]^=1;
  writeFileSync(file,JSON.stringify({...envelope,data:binary.toString('base64')}));
  await assert.rejects(horizon('ask','anything',local),/authentication failed/);
  writeFileSync(file,JSON.stringify({version:1}));
  await assert.rejects(horizon('encrypt','',local),/downgrade/);
  mkdirSync('other'); process.chdir('other');
  publish(workspaceId()+'.key',secret);
  publish(workspaceId()+'.json',original);
  await assert.rejects(horizon('status','',local),/authentication failed/);
});

test('migration is explicit, preserves pending work and never contacts a provider',async t=>{
  isolate(t);
  const text='legacy case question';
  const { sha256 }=await import('../dist/defense/storage.js');
  const raw=JSON.stringify({workspace:workspaceId(),version:1,goal:'legacy goal',steps:[],window:16000,
    status:'quota',provider:'c'.repeat(64),pending:{text,size:text.length,digest:sha256(text),offset:0}});
  publish(workspaceId()+'.json',raw);
  assert.match(await horizon('status','',local),/legacy plaintext/);
  await assert.rejects(horizon('resume','',local),/horizon encrypt/);
  await horizon('encrypt','',{...local,consent:async()=>false});
  assert.equal(readFileSync(dataPath(workspaceId()+'.json'),'utf8'),raw);
  await horizon('encrypt','',{...local,consent:allow});
  assert.match(await horizon('status','',local),/quota.*encrypted/);
  assert.doesNotMatch(readFileSync(dataPath(workspaceId()+'.json'),'utf8'),/legacy goal|legacy case question/);
  assert.match(await horizon('resume','',notes),/saved result/);
});

test('a key swapped during the approval prompt cannot overwrite the last good state',async t=>{
  isolate(t);
  await horizon('start','case',local);
  const file=dataPath(workspaceId()+'.json');
  const original=readFileSync(file,'utf8');
  await assert.rejects(horizon('ask','test',{...notes,consent:async()=>{
    writeFileSync(dataPath(workspaceId()+'.key'),'e'.repeat(64));
    return true;
  }}),/key changed/);
  assert.equal(readFileSync(file,'utf8'),original);
});
