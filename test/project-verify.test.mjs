import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectCheck, runProjectCheck } from '../dist/core/agent/project-check.js';
import { runChecks } from '../dist/engineering/checks.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const commands = ['npm run typecheck', 'npm run lint', 'npm test', 'npm run test:acceptance', 'npm run build'];

function project(t) {
  const home = mkdtempSync(join(tmpdir(), 'vertex verify '));
  const root = join(home, 'project');
  mkdirSync(root);
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  const write = (name, text) => writeFileSync(join(root, name), text);
  const scripts = {typecheck:'node run.cjs',lint:'node run.cjs',test:'node run.cjs','test:acceptance':'node run.cjs',build:'node run.cjs'};
  write('package.json', JSON.stringify({name: 'checks', scripts}));
  write('run.cjs', [
    'require("fs").appendFileSync("events", process.env.npm_lifecycle_event + "\\n");',
    'console.log("diagnostic text");',
    'console.log("AGENT_SECRET=do-not-print");',
    'if (process.env.npm_lifecycle_event === process.env.FAIL_STAGE) process.exit(9);'
  ].join('\n'));
  const run = (args, env = {}) => {
    const child = spawnSync(process.execPath, [cli, 'verify', '--json', ...args], {
      cwd: root, input: 'yes\nyes\n', encoding: 'utf8', timeout: 30000, windowsHide: true,
      env: {PATH:process.env.PATH, HOME:home, USERPROFILE:home, SystemRoot:process.env.SystemRoot,
        ComSpec:process.env.ComSpec, TEMP:home, TMP:home, APPDATA:home, LOCALAPPDATA:home,
        npm_config_update_notifier:'false', ...env}
    });
    assert.ifError(child.error);
    assert.doesNotMatch(child.stdout + child.stderr, /do-not-print/);
    return {code:child.status, output:JSON.parse(child.stdout), stderr:child.stderr};
  };
  return {home, root, write, run};
}

test('verify plans checks without a model, writes, a daemon or execution', t => {
  const {home, root, run} = project(t);
  const result = run(['--plan', '--full', '--yes']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.output.commands, commands);
  assert.deepEqual(result.output.attempts, []);
  assert.equal(result.output.status, 'planned');
  assert.deepEqual(run(['--plan']).output.commands, ['npm test','npm run test:acceptance']);
  assert.equal(existsSync(join(root, 'events')), false);
  assert.equal(existsSync(join(root, '.vertex')), false);
  assert.equal(existsSync(join(home, '.vertexcli')), false);
  assert.equal(run(['--daemon']).code, 1);
});

test('verify declines piped consent and preflights the entire policy before any command', t => {
  const {root, run, write} = project(t);
  const denied = run([]);
  assert.equal(denied.code, 2);
  assert.equal(denied.output.status, 'unverified');
  assert.equal(denied.output.attempts[0].exitCode, null);
  write('.env', 'COMMAND_DENYLIST=npm run build\n');
  const blocked = run(['--yes', '--full']);
  assert.equal(blocked.code, 2);
  assert.match(blocked.output.reason, /policy/);
  assert.equal(existsSync(join(root, 'events')), false);
  write('package.json', '{"scripts":{"test":"echo done"}}');
  assert.equal(run(['--plan']).output.status, 'unverified');
});

test('verify runs the discovered commands in order, stops on failure and retains numeric exits only', t => {
  const {root, run} = project(t);
  const failed = run(['--full', '--yes'], {FAIL_STAGE:'test:acceptance'});
  assert.equal(failed.code, 2);
  assert.equal(failed.output.status, 'failed');
  assert.deepEqual(failed.output.attempts.map(a => a.exitCode), [0,0,0,9]);
  assert.equal(readFileSync(join(root,'events'),'utf8'), 'typecheck\nlint\ntest\ntest:acceptance\n');
  const passed = run(['--full', '--yes']);
  assert.equal(passed.code, 0);
  assert.equal(passed.output.status, 'passed');
  assert.deepEqual(passed.output.attempts.map(a => a.command), commands);
  assert.ok(passed.output.attempts.every(a => a.elapsedMs >= 0 && a.exitCode === 0));
});

test('a substituted plan or manifest and cancellation stop the checker before startup', async t => {
  const {root, write} = project(t);
  const plan = projectCheck(root, true);
  const {signal} = new AbortController();
  const change = {...plan, commands:['npm run build', ...plan.commands.slice(1)]};
  const forged = await runProjectCheck(change, async () => true, signal, 0, {root});
  assert.match(forged.attempt.reason, /manifest/);
  const cancelled = await runChecks(plan, {signal:AbortSignal.abort(), confirm:async () => true});
  assert.equal(cancelled.status, 'cancelled');
  const result = await runChecks(plan, {signal, confirm:async () => {
    write('package.json', JSON.stringify({scripts:{test:'node run.cjs'}}));
    return true;
  }});
  assert.equal(result.status, 'unverified');
  assert.match(result.reason, /manifest/);
  assert.equal(existsSync(join(root, 'events')), false);
});

test('diagnostics are opt-in, masked and kept separate from JSON', t => {
  const {run} = project(t);
  const env = {FAIL_STAGE:'test'};
  assert.doesNotMatch(run(['--yes'], env).stderr, /diagnostic text/);
  const details = run(['--yes', '--details'], env);
  assert.match(details.stderr, /diagnostic text/);
  assert.match(details.stderr, /redacted/);
  assert.equal(details.output.status, 'failed');
  assert.doesNotMatch(JSON.stringify(details.output), /diagnostic text/);
});
