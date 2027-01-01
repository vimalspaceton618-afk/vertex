import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commitChanges, applyChecked } from '../dist/engineering/apply.js';
import { parseEdits, preparePatch, selectSources } from '../dist/engineering/patch.js';
import { propose } from '../dist/engineering/proposal.js';
import { ProposalSession } from '../dist/engineering/session.js';
import { comparePatch } from '../dist/engineering/trial.js';
import { validateDaemonPayload } from '../dist/core/daemon.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const sample = fileURLToPath(new URL('../examples/engineering/', import.meta.url));
const approved = {signal:new AbortController().signal, confirm:async () => true};
const refuse = {...approved, confirm:async () => false};

function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'vertex review ')));
  const root = join(home, 'dirty project');
  cpSync(sample, root, {recursive:true});
  const file = path => join(root, path);
  const read = path => readFileSync(file(path), 'utf8');
  const write = (path, text) => writeFileSync(file(path), text);
  const edits = parseEdits(read('fix.json'));
  const paths = edits.map(edit => edit.path);
  const original = paths.map(read);
  const previous = process.env.VERTEX_WORKSPACE_ROOT;
  process.env.VERTEX_WORKSPACE_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.VERTEX_WORKSPACE_ROOT;
    else process.env.VERTEX_WORKSPACE_ROOT = previous;
    rmSync(home, {recursive:true, force:true, maxRetries:10});
  });
  const env = {
    PATH:process.env.PATH, HOME:home, USERPROFILE:home, SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR,
    ComSpec:process.env.ComSpec, TEMP:home, TMP:home, TMPDIR:home, LOCALAPPDATA:home, APPDATA:home,
    OPENAI_API_KEY:'provider-canary', LOCAL_API_KEY:'local-canary', npm_config_update_notifier:'false'
  };
  const command = (...args) => {
    const child = spawnSync(process.execPath, [cli, 'propose', '--json', ...args],
      {cwd:root, input:'yes\nyes\n', env, encoding:'utf8', timeout:30000, windowsHide:true});
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /provider-canary|local-canary|diagnostic-canary/);
    return {code:child.status, data:JSON.parse(child.stdout)};
  };
  const patch = (items = edits) => preparePatch(root, selectSources(root, paths), items);
  return {root, home, file, read, write, paths, original, patch, edits, env, command};
}

test('local JSON proposal previews, compares and applies only the reviewed patch after fresh checks', t => {
  const {root, home, read, write, file, paths, original, command} = setup(t);
  const dirty = '// preserve my changes\n' + original[0];
  write(paths[0], dirty);
  if (process.platform !== 'win32') chmodSync(file(paths[0]), 0o751);
  const initialMode = statSync(file(paths[0])).mode;
  const preview = command('--from','fix.json');
  assert.equal(preview.code, 0);
  assert.equal(preview.data.status, 'proposed');
  assert.equal(preview.data.before, undefined);
  assert.match(preview.data.diff, /-exports.pageCount.*floor/);
  assert.match(preview.data.diff, /\+  const last = Math.min/);
  const {id} = preview.data;
  assert.match(id, /^[0-9a-f]{24}$/);
  const denied = command('--from','fix.json','--check');
  assert.equal(denied.code, 2);
  assert.equal(denied.data.status, 'unverified');
  assert.equal(command('--from','fix.json','--apply','wrong','--yes').code, 1);
  const check = command('--from','fix.json','--check','--yes');
  assert.equal(check.code, 0);
  assert.deepEqual(check.data.before.attempts.map(a => a.exitCode), [1]);
  assert.deepEqual(check.data.after.attempts.map(a => a.exitCode), [0,0]);
  assert.equal(check.data.applied, false);
  assert.deepEqual(paths.map(read), [dirty,original[1]]);
  assert.equal(existsSync(file('.vertex')), false);
  assert.equal(existsSync(join(home,'.vertexcli')), false);
  // Reports are portable input data. The runtime must rerun the commands.
  write('reviewed.json', JSON.stringify({...check.data, status:'applied', after:{status:'forged'}}));
  const applied = command('--from','reviewed.json','--apply',id,'--yes');
  assert.equal(applied.code, 0);
  assert.equal(applied.data.after.status, 'passed');
  assert.equal(applied.data.status, 'applied');
  assert.equal(read(paths[0]), dirty.replace('Math.floor','Math.ceil'));
  assert.match(read(paths[1]), /Math\.min/);
  assert.equal(statSync(file(paths[0])).mode, initialMode);
  assert.equal(command('--from','fix.json','--apply',id,'--yes').code, 1);
  assert.ok(!readdirSync(home).some(name => name.startsWith('vertex-trial-')));
  assert.ok(!readdirSync(root).some(name => name.startsWith('.vertex-apply-')));
});

test('one incomplete fix fails acceptance, a changed manifest invalidates the ID and no file is replaced', t => {
  const {command, write, paths, edits, original, read} = setup(t);
  const preview = command('--from','fix.json');
  write('partial.json', JSON.stringify({edits:edits.slice(0,1)}));
  const result = command('--from','partial.json','--check','--yes');
  assert.equal(result.code, 2);
  assert.deepEqual(result.data.after.attempts.map(a => a.exitCode), [0,1]);
  const failed = command('--from','partial.json','--apply', result.data.id, '--yes');
  assert.equal(failed.code, 2);
  assert.equal(failed.data.applied, false);
  write('package.json', read('package.json') + '\n');
  const stale = command('--from','fix.json','--apply', preview.data.id,'--yes');
  assert.equal(stale.code, 1);
  assert.match(stale.data.reason, /mismatch/);
  assert.deepEqual(paths.map(read), original);
});

test('patch edits are unique, non-overlapping, scoped, bounded and preserve CRLF, BOM and Unicode', t => {
  const {file, root, read, write, paths, edits, patch} = setup(t);
  const path = paths[0];
  write(path, '\ufeffconst a = "β";\r\nconst b = 3;\r\n');
  const revised = patch([{path,find:'3;',replace:'4;'}, {path,find:'"β";\n',replace:'"δ";\n'}]);
  assert.equal(revised.changes[0].updated, '\ufeffconst a = "δ";\r\nconst b = 4;\r\n');
  assert.throws(() => patch([{path,find:'const',replace:'let'}]), /exactly once/);
  assert.throws(() => patch([{path,find:'b = 3',replace:'x'}, {path,find:'3',replace:'2'}]), /Overlapping/);
  assert.throws(() => patch([{path:'outside.cjs',find:'x',replace:'y'}]), /unselected/);
  assert.throws(() => patch([{path,find:'3;',replace:'a'.repeat(131072)}]), /size limit/);
  for (const name of ['../outside.js', '.env', '.git/config', 'secret.js', 'src/credentials.ts', 'src/../../escape.js', 'node_modules/a.js', 'C:\\a.js', '/tmp/a.js']) {
    assert.throws(() => parseEdits(JSON.stringify({edits:[{...edits[0], path:name}]})));
  }
  for (const replace of ['\u0000','\x1b[2J','\u202eabc', '\ud800']) {
    assert.throws(() => parseEdits(JSON.stringify({edits:[{...edits[0], replace}]})));
  }
  assert.throws(() => selectSources(root, ['test.cjs','acceptance.cjs']), /read-only/);
  assert.throws(() => selectSources(root, ['package.json']), /source file/);
  write('binary.cjs', Buffer.from([0xff,0xfe]));
  assert.throws(() => selectSources(root, ['binary.cjs']));
  linkSync(file(path), file('copy.cjs'));
  assert.throws(() => selectSources(root, ['copy.cjs']), /unlinked/);
  assert.match(read(path), /β/);
});

test('both trial environments omit credentials and private state and use independent dependency files', async t => {
  const {root, file, write, read, patch} = setup(t);
  mkdirSync(file('node_modules/example'), {recursive:true});
  write('node_modules/example/index.js', 'module.exports = "original";');
  write('node_modules/example/secret.js', 'module.exports = 42;');
  write('node_modules/example/secret.json', '{}');
  write('.env', 'PRIVATE_VALUE=do-not-share');
  write('.npmrc', 'registry=https://invalid.example/');
  mkdirSync(file('.vertex'));
  write('.vertex/state.json','{}');
  write('test.cjs', [
    'const fs = require("node:fs");',
    'if ([".env",".npmrc",".vertex"].some(f => fs.existsSync(f))) process.exit(8);',
    'if (process.env.OPENAI_API_KEY || process.env.LOCAL_API_KEY || process.env.VERTEX_WORKSPACE_ROOT) process.exit(9);',
    'if (require("example") !== "original") process.exit(10);',
    'if (require("example/secret.js") !== 42 || fs.existsSync("node_modules/example/secret.json")) process.exit(11);',
    'fs.writeFileSync("node_modules/example/index.js","changed");',
    'console.log("diagnostic-canary");',
    read('test.cjs')
  ].join('\n'));
  const trial = await comparePatch(patch(), approved);
  assert.equal(trial.before.attempts[0].exitCode, 1);
  assert.equal(trial.status, 'passed');
  assert.doesNotMatch(JSON.stringify(trial), /diagnostic-canary/);
  assert.equal(read('node_modules/example/index.js'), 'module.exports = "original";');
  assert.ok(existsSync(join(root, '.vertex/state.json')));
});

test('checks that rewrite project sources or tests are unverified even with a zero exit code', async t => {
  const {read, write, paths, original, patch} = setup(t);
  write('test.cjs', 'require("fs").writeFileSync("acceptance.cjs","process.exit(0)")');
  const trial = await comparePatch(patch(), approved);
  assert.equal(trial.status, 'unverified');
  assert.match(trial.reason, /changed project inputs/);
  assert.deepEqual(paths.map(read), original);
  assert.match(read('acceptance.cjs'), /assert/);
});

test('the approval is bound to the exact checked files, including changes outside the proposed diff', async t => {
  const {read, write, paths, original, patch} = setup(t);
  const proposal = patch();
  const trial = await comparePatch(proposal, approved);
  assert.equal(trial.status, 'passed');
  await assert.rejects(applyChecked(proposal, trial, 'other', approved), /matching/);
  await assert.rejects(applyChecked(proposal, trial, proposal.id, refuse), /declined/);
  await assert.rejects(applyChecked(proposal, trial, proposal.id, {
    ...approved, confirm:async () => { write('acceptance.cjs', 'process.exit(0)'); return true; }
  }), /project changed/);
  assert.deepEqual(paths.map(read), original);
  write(paths[1], '// user edit');
  assert.throws(() => commitChanges(proposal), /changed since review/);
  assert.deepEqual(paths.map(read), [original[0],'// user edit']);
});

test('partial apply rolls back owned writes and preserves a concurrent edit with a recoverable original', t => {
  const {root, read, write, paths, original, patch} = setup(t);
  const breakSecond = (temp, destination) => {
    if (destination.endsWith('summary.cjs')) throw new Error('injected write failure');
    renameSync(temp, destination);
  };
  assert.throws(() => commitChanges(patch(), breakSecond), /injected/);
  assert.deepEqual(paths.map(read), original);
  assert.throws(() => commitChanges(patch(), (temp,destination) => {
    breakSecond(temp,destination);
    write(paths[0], '// independent edit');
  }), /preserved originals/);
  assert.deepEqual(paths.map(read), ['// independent edit',original[1]]);
  const retained = readdirSync(root).find(name => name.startsWith('.vertex-apply-'));
  assert.equal(read(join(retained,'original')), original[0]);
});

test('a symlinked source and a project link cannot be read through or copied', {skip: process.platform === 'win32'}, async t => {
  const {root, file, patch} = setup(t);
  symlinkSync(file('pagination.cjs'), file('alias.cjs'));
  assert.throws(() => selectSources(root, ['alias.cjs']), /unlinked/);
  await assert.rejects(comparePatch(patch(), approved), /Unsupported project link/);
});

test('terminal reviews are session-only, require fresh permission and cannot be replayed by the daemon', async t => {
  const {paths, read, original} = setup(t);
  const review = new ProposalSession();
  const preview = await review.handle('/propose --from fix.json', [], approved);
  const id = preview.text.match(/Run \/verify ([a-f0-9]{8})/)[1];
  await assert.rejects(review.handle('/apply ' + id, [], approved), /Compare/);
  const checked = await review.handle('/verify ' + id, [], approved);
  assert.equal(checked.failed, false);
  await assert.rejects(review.handle('/apply ' + id, [], refuse), /declined/);
  assert.deepEqual(paths.map(read), original);
  assert.match(await review.handle('/apply ' + id, [], approved), /Applied/);
  await assert.rejects(review.handle('/apply ' + id, [], approved), /current/);
  for (const prompt of ['/propose fix','/apply ' + id, '/verify']) assert.equal(validateDaemonPayload({prompt}).ok, false);
});

test('a tool-free provider sees only approved source and test context. A saved result can run without the model', async t => {
  const {root, paths, original, edits, read, write, env, command} = setup(t);
  write('unselected.cjs', 'DO_NOT_SHARE_THIS_FILE');
  write('.env', 'OTHER_CANARY=DO_NOT_SHARE_ENV');
  const requests = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({body, path:req.url, key:req.headers.authorization});
    const reply = (content, extra = {}) => {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(content), ...extra}}]}));
    };
    const task = JSON.parse(body.messages.at(-1).content).task;
    if (task === 'redirect') return res.writeHead(307, {location:'/other/v1'}).end();
    if (task === 'tool') return reply({edits}, {tool_calls:[{}]});
    if (task === 'extra') return reply({edits:[{...edits[0], path:'unselected.cjs'}]});
    if (task === 'test') return reply({edits:[{path:'test.cjs', find:'assert', replace:'ignored'}]});
    if (task === 'bad') return res.writeHead(503).end('provider-canary');
    reply({edits});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const invoke = async task => {
    const args = [cli, 'propose', task, '--file',paths[0],'--file',paths[1],'--file','test.cjs','--json','--yes'];
    try {
      const done = await promisify(execFile)(process.execPath, args, {
        cwd:root, timeout:15000, windowsHide:true, env:{...env, BRAIN_MODE:'offline',
          LOCAL_BASE_URL:url + '/local', OPENAI_BASE_URL:url + '/cloud', LOCAL_MODEL_CODE:'code-local',
          BRAIN_ROUTING_MAP:'{"DeveloperAgent":["cloud"]}'}
      });
      return JSON.parse(done.stdout);
    } catch (error) {
      assert.equal(error.code, 1);
      assert.doesNotMatch(error.stdout + error.stderr, /provider-canary|DO_NOT_SHARE/);
      return JSON.parse(error.stdout);
    }
  };
  const result = await invoke('Fix pagination');
  assert.equal(result.status,'proposed');
  assert.deepEqual(result.edits, edits);
  const {body, key} = requests[0];
  assert.equal(body.model, 'code-local');
  assert.equal(key, 'Bearer local-canary');
  assert.equal(body.tools, undefined);
  assert.deepEqual(JSON.parse(body.messages[1].content).files.map(f => [f.path,f.editable]),
    [[paths[0],true],[paths[1],true],['test.cjs',false]]);
  assert.doesNotMatch(JSON.stringify(body), /DO_NOT_SHARE|provider-canary|local-canary/);
  for (const task of ['redirect','tool','extra','test','bad']) assert.equal((await invoke(task)).status, 'error', task);
  assert.deepEqual(requests.map(r => r.path), Array(6).fill('/local/chat/completions'));
  assert.deepEqual(paths.map(read), original);
  write('verified.json', JSON.stringify(result));
  assert.equal(command('--from','verified.json','--check','--yes').data.status, 'passed');
  assert.equal(requests.length, 6);
});

test('a denied model request, interruption or corrupted evidence never yields an applicable proposal', async t => {
  const {root, read, write, paths, original, patch} = setup(t);
  const previous = {...process.env};
  Object.assign(process.env, {BRAIN_MODE:'offline', LOCAL_MODEL:'fixture', LOCAL_BASE_URL:'http://127.0.0.1:1/v1'});
  t.after(() => {
    for (const key of ['BRAIN_MODE','LOCAL_MODEL','LOCAL_BASE_URL']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const prompts = [];
  await assert.rejects(propose({task:'fix it', file:paths}, {...refuse, confirm:async question => {
    prompts.push(question);
    return false;
  }}), /declined/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /127.0.0.1:1/);
  assert.doesNotMatch(prompts[0], /Math.floor/);
  await assert.rejects(propose({task:'fix it', file:paths, apply:'anything'}, approved), /--from/);
  const controller = new AbortController();
  write('test.cjs', 'setTimeout(()=>process.exit(0), 30000);');
  const start = performance.now();
  const trial = await comparePatch(patch(), {
    ...approved, signal:controller.signal,
    progress:message => { if (message.startsWith('Before')) setTimeout(() => controller.abort(), 400); }
  });
  assert.equal(trial.status, 'cancelled');
  assert.equal(trial.after, undefined);
  assert.ok(performance.now() - start < 15000);
  assert.deepEqual(paths.map(read), original);
  assert.equal(existsSync(join(root,'.vertex')), false);
});

test('a pre-existing pass is reported separately from a demonstrated fix', async t => {
  const {write, patch} = setup(t);
  write('package.json', JSON.stringify({scripts:{test:'node --version'}}));
  const trial = await comparePatch(patch(), approved);
  assert.equal(trial.status, 'passed');
  assert.equal(trial.before.status, 'passed');
  assert.match(trial.reason, /do not demonstrate a fix/);
});
