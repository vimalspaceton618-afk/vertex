import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serializeDaemonPrompt } from '../dist/core/daemon-payload.js';
import { offlineProvider, loopbackURL } from '../dist/core/provider-policy.js';
import { collectDiagnostics } from '../dist/core/diagnostics.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const vision = new URL('../dist/tools/Vision.js', import.meta.url).href;

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'vx local '));
  const cwd = join(home, 'project');
  const config = join(home, '.vertexcli', 'config.json');
  mkdirSync(cwd);
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ path: req.url, model: body.model, key: req.headers.authorization, org: req.headers['openai-organization'] });
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(307, { location: '/cloud/chat/completions' });
      return res.end();
    }
    if (req.url.startsWith('/denied/')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"do-not-print-provider-details"}}');
    }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"choices":[{"message":{"content":"Local image response"}}]}');
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"Local reply"}}]}\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    BRAIN_MODE: 'offline', OPENAI_BASE_URL: url + '/cloud', OPENAI_API_KEY: 'cloud-fixture', OPENAI_ORG_ID: 'cloud-org',
    LOCAL_BASE_URL: url + '/local', LOCAL_API_KEY: 'local-fixture', LOCAL_MODEL: 'local-model',
    AI_MODEL: 'cloud-model', BRAIN_ROUTING_MAP: '{"*":["cloud"]}'
  };
  const command = (args, overrides = {}) => run(process.execPath, args, { cwd, env: { ...env, ...overrides }, timeout: 15000 });
  const ask = async overrides => JSON.parse((await command([cli, '--run', 'Say hello', '--json'], overrides)).stdout);
  return { cwd, config, calls, url, command, ask };
}

test('strict modes win over cloud overrides and never persist workspace settings or credentials', async t => {
  const { cwd, config, calls, command, ask } = await fixture(t);
  assert.match((await ask()).output, /Local reply/);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), {});
  const saved = '{"BRAIN_MODE":"cloud","unrelated":"keep"}\n';
  writeFileSync(config, saved);
  writeFileSync(join(cwd, '.env'), 'BRAIN_MODE=local-only\nOPENAI_API_KEY=workspace-fixture\n');
  await ask({ BRAIN_MODE: 'cloud' });
  assert.equal(readFileSync(config, 'utf8'), saved);
  const report = await command([cli, 'doctor', '--json'], { BRAIN_MODE: 'cloud' });
  assert.match(report.stdout, /loopback only/);
  assert.doesNotMatch(report.stdout, /fixture|cloud-org/);
  writeFileSync(config, '{"BRAIN_MODE":"LOCAL_ONLY"}');
  writeFileSync(join(cwd, '.env'), 'BRAIN_MODE=cloud\n');
  await ask({ BRAIN_MODE: 'cloud' });
  assert.equal(calls.length, 3);
  for (const call of calls) assert.deepEqual(call, {
    path: '/local/chat/completions', model: 'local-model', key: 'Bearer local-fixture', org: undefined
  });
});

test('a local refusal or redirect never sends the prompt to another route', async t => {
  const { url, calls, ask } = await fixture(t);
  for (const route of ['denied', 'redirect']) {
    const result = await ask({ BRAIN_MODE: ' Local_Only ', LOCAL_BASE_URL: url + '/' + route });
    assert.match(result.output, /Cloud fallback is disabled/);
    assert.doesNotMatch(result.output, /do-not-print|cloud-fixture/);
  }
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(call => /^\/(denied|redirect)\//.test(call.path)));
});

test('offline vision uses its local model even after the cloud client was loaded', async t => {
  const { calls, command, cwd } = await fixture(t);
  writeFileSync(join(cwd, 'fixture.png'), 'fixture');
  const script = [
    'import { AnalyzeImageTool } from ' + JSON.stringify(vision),
    'const analyze = () => new AnalyzeImageTool().execute({imagePath:"fixture.png",prompt:"fixture"})',
    'process.env.BRAIN_MODE = "cloud"', 'await analyze()',
    'process.env.BRAIN_MODE = "offline"', 'console.log(await analyze())'
  ].join(';\n');
  const result = await command(['--input-type=module', '-e', script], { LOCAL_VISION_MODEL: 'local-image', VISION_MODEL: 'cloud-image' });
  assert.match(result.stdout, /Local image response/);
  assert.equal(calls[0].model, 'cloud-image');
  assert.deepEqual(calls[1], { path: '/local/chat/completions', model: 'local-image', key: 'Bearer local-fixture', org: undefined });
});

test('offline model selection fails closed for invalid URLs, aliases, missing models and role overrides', () => {
  for (const value of ['http://localhost.evil.invalid', 'https://127.0.0.1@remote.invalid',
    'http://name:secret@localhost/', 'http://[::1]/?key=secret', 'http://localhost/#x', 'file:///tmp/my-private-path']) {
    assert.throws(() => loopbackURL(value), /loopback/);
    const report = collectDiagnostics({ env: { BRAIN_MODE: 'offline', LOCAL_BASE_URL: value, LOCAL_MODEL: 'model' },
      configPath: join(tmpdir(), 'no-vx-offline-config'), checkGit: false, checkDocker: false });
    assert.equal(report.items.find(item => item.name === 'Model provider').status, 'fail');
    assert.doesNotMatch(JSON.stringify(report), /evil\.invalid|secret|my-private-path/);
  }
  assert.throws(() => offlineProvider('DeveloperAgent', { AI_MODEL: 'cloud-name' }), /LOCAL_MODEL/);
  assert.equal(offlineProvider('DeveloperAgent', { LOCAL_MODEL_CODE: 'code', LOCAL_MODEL: 'general' }).model, 'code');
  assert.equal(loopbackURL('http://[::1]:1234/v1').hostname, '[::1]');
});

test('offline prompts cannot be handed to a daemon with different settings', t => {
  const previous = process.env.BRAIN_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.BRAIN_MODE;
    else process.env.BRAIN_MODE = previous;
  });
  for (const mode of ['offline', 'local_only', 'LOCAL-ONLY']) {
    process.env.BRAIN_MODE = mode;
    assert.equal(serializeDaemonPrompt('private prompt'), undefined);
  }
  process.env.BRAIN_MODE = 'local';
  assert.match(serializeDaemonPrompt('normal prompt'), /normal prompt/);
});
