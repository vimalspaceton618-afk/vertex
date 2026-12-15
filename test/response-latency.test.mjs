import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APIConnectionError } from 'openai';
import { BaseAgent } from '../dist/core/agent/BaseAgent.js';
import { TurnTimer } from '../dist/core/turn-timing.js';
import { providerRetry } from '../dist/core/agent/provider-retry.js';
import { daemonAvailable } from '../dist/core/daemon-payload.js';
import { attachmentProvider } from './attachment-provider-fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function runCli(t, url, json, timings = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'vertex latency '));
  const args = [cli, '--run', 'Show a live example'];
  if (json) args.push('--json');
  if (timings) args.push('--timings');
  const child = spawn(process.execPath, args, {
    cwd, windowsHide: true, timeout: 12000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd,
      OPENAI_API_KEY: 'fixture', OPENAI_BASE_URL: url, BRAIN_ROUTING_MAP: '{"*":["cloud"]}',
      AI_MODEL: 'fixture', DOTENV_CONFIG_QUIET: 'false',
    }
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await closed;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10 });
  });
  return { child, closed };
}

test('plain --run delivers text before the provider finishes, JSON remains a single document', { timeout: 30000 }, async t => {
  const fixture = await attachmentProvider(t);
  const { child, closed } = runCli(t, fixture.url, false);
  let stdout = '';
  const first = Promise.withResolvers();
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (stdout.includes('First chunk')) first.resolve();
  });
  await Promise.race([first.promise, closed.then(() => { throw new Error('CLI closed before the reply gate'); })]);
  assert.doesNotMatch(stdout, /Reply finished|injected env/i);
  fixture.finishChat();
  assert.equal((await closed)[0], 0);
  assert.match(stdout, /Reply finished/);
  assert.equal(stdout.split('First chunk').length, 2);

  const json = runCli(t, fixture.url, true);
  let result = '';
  json.child.stdout.setEncoding('utf8').on('data', chunk => { result += chunk; });
  assert.equal((await json.closed)[0], 0);
  assert.deepEqual(JSON.parse(result), { prompt: 'Show a live example', output: stdout.slice(0, -1) });
});

test('opt-in timings stay on stderr and contain no response or provider data', async t => {
  const fixture = await attachmentProvider(t);
  fixture.finishChat();
  const { child, closed } = runCli(t, fixture.url, true, true);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  assert.equal((await closed)[0], 0, stderr);
  const response = JSON.parse(stdout);
  assert.deepEqual(Object.keys(response).sort(), ['output', 'prompt']);
  assert.match(response.output, /Reply finished/);
  const timings = JSON.parse(stderr);
  assert.equal(timings.requests, 1);
  assert.equal(timings.path, 'in-process');
  assert.ok(timings.setupMs >= 0 && timings.firstModelMs >= 0);
  assert.ok(timings.firstTextMs <= timings.totalMs);
  assert.equal(timings.approvalMs, 0);
  assert.doesNotMatch(stderr, /fixture|Show a live|Reply finished|127\.0\.0\.1|https?:/);
});

test('retry policy respects server timing, hard failures, transport failures and retry limits', () => {
  const retry = headers => providerRetry({ status: 429, headers: new Headers(headers) }, 1, 0)?.delayMs;
  assert.equal(retry({ 'retry-after-ms': '125', 'retry-after': '8' }), 125);
  assert.equal(retry({ 'retry-after': '1.5' }), 1500);
  assert.equal(retry({ 'retry-after': new Date(4000).toUTCString() }), 4000);
  assert.equal(retry({ 'retry-after': 'invalid' }), 3000);
  assert.equal(retry({ 'x-should-retry': 'false' }), undefined);
  assert.equal(providerRetry({ status: 401, message: 'token 429 invalid' }, 1), undefined);
  assert.equal(providerRetry({ status: 429, code: 'insufficient_quota' }, 1), undefined);
  assert.equal(providerRetry({ status: 429 }, 15), undefined);
  assert.equal(providerRetry(new APIConnectionError({}), 1).delayMs, 500);
  assert.equal(providerRetry({ status: 503 }, 3), undefined);
});

function send(res, ...deltas) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const delta of deltas) res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

function limited(res, delay) {
  res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': String(delay) });
  res.end('{"error":{"message":"Rate limit"}}');
}

function tool(index, id) {
  return { index, id, type: 'function', function: { name: 'fixture', arguments: JSON.stringify({ id }) } };
}

async function provider(t, respond, routes = ['cloud'], budget = 10000) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: req.url, body, at: performance.now() });
    respond(res, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const config = {
    OPENAI_BASE_URL: url + '/cloud', LOCAL_BASE_URL: url + '/local',
    OPENAI_API_KEY: 'fixture', LOCAL_API_KEY: 'fixture',
    BRAIN_ROUTING_MAP: JSON.stringify({ '*': routes }),
    AUTO_LOOP_MAX_DURATION_MS: String(budget), AUTO_LOOP_MAX_ITERATIONS: '4'
  };
  const saved = { ...process.env };
  Object.assign(process.env, config);
  t.after(async () => {
    for (const key of Object.keys(config)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return requests;
}

class Fixture extends BaseAgent {
  constructor(execute) {
    super('Fixture', 'fixture', false);
    if (execute) this.registry.register({ name: 'fixture', schema: {}, description: 'fixture', execute });
  }
  setupTools() {}
  stream(signal) { return this.run('fixture', async () => false, signal); }
}

async function read(stream) {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
}

test('a configured fallback can reply after one 429 without SDK retries', async t => {
  const calls = await provider(t, (res, n) => n === 1 ? limited(res, 80) : send(res, { content: 'Ready' }), ['cloud', 'local']);
  const text = await read(new Fixture().stream());
  assert.match(text, /Ready/);
  assert.deepEqual(calls.map(c => c.url), ['/cloud/chat/completions', '/local/chat/completions']);
});

test('tool follow-ups honor the first provider’s retry window within a turn', async t => {
  const calls = await provider(t, (res, n) => {
    if (n === 1) limited(res, 60000);
    else if (n === 2) send(res, { tool_calls: [tool(0, 'single')] });
    else send(res, { content: 'Ready' });
  }, ['cloud', 'local']);
  const agent = new Fixture(async () => 'completed');
  assert.match(await read(agent.stream()), /Ready/);
  assert.deepEqual(calls.map(c => c.url), [
    '/cloud/chat/completions', '/local/chat/completions', '/local/chat/completions'
  ]);
  await read(agent.stream());
  assert.equal(calls[3].url, '/cloud/chat/completions');
});

test('pinned routes honor Retry-After and do not fall through to a second provider', async t => {
  const calls = await provider(t, (res, n) => n === 1 ? limited(res, 80) : send(res, { content: 'Ready' }));
  const signal = new AbortController().signal;
  const timer = new TurnTimer(signal);
  const text = await read(new Fixture().stream(signal));
  timer.finish();
  assert.equal(timer.snapshot().requests, 2);
  assert.ok(timer.snapshot().retryWaitMs > 0);
  assert.ok(timer.snapshot().firstModelMs >= timer.snapshot().retryWaitMs - 1);
  assert.match(text, /RATE LIMIT HIT/);
  assert.match(text, /Ready/);
  assert.deepEqual(calls.map(c => c.url), ['/cloud/chat/completions', '/cloud/chat/completions']);
  assert.ok(calls[1].at - calls[0].at >= 79);
});

test('a wait exceeding the remaining task budget stops without retrying', async t => {
  const calls = await provider(t, res => limited(res, 60000), ['cloud'], 2000);
  assert.match(await read(new Fixture().stream()), /Retry would exceed the task time budget/);
  assert.equal(calls.length, 1);
});

test('cancelling during a retry prevents further requests', async t => {
  const calls = await provider(t, res => limited(res, 4000));
  const controller = new AbortController();
  let text = '';
  for await (const chunk of new Fixture().stream(controller.signal)) {
    text += chunk;
    if (chunk.includes('RATE LIMIT HIT')) controller.abort();
  }
  assert.match(text, /INTERRUPTED BY ESC/);
  assert.equal(calls.length, 1);
});

test('a stalled stream stops at the task deadline without running a partial tool', { timeout: 7000 }, async t => {
  const calls = await provider(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [tool(0, 'partial')] } }] }) + '\n\n');
  }, ['cloud'], 1000);
  let executed = false;
  const text = await read(new Fixture(() => { executed = true; }).stream());
  assert.match(text, /Time budget exceeded/);
  assert.equal(executed, false);
  assert.equal(calls.length, 1);
});

test('partial output is never replayed on a mid-stream rate-limit error', async t => {
  const calls = await provider(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"prefix"}}]}\n\n');
    res.end('data: {"error":{"message":"rate limit"}}\n\n');
  }, ['cloud', 'local']);
  const text = await read(new Fixture().stream());
  assert.match(text, /prefix/);
  assert.match(text, /Stream interrupted/);
  assert.equal(calls.length, 1);
});

test('parallel results appear as they finish while model history stays in call order', { timeout: 8000 }, async t => {
  const calls = await provider(t, (res, n) => n === 1
    ? send(res, { tool_calls: [tool(0, 'slow'), tool(1, 'fast')] })
    : send(res, { content: 'Finished' }));
  const gate = Promise.withResolvers();
  const agent = new Fixture(async ({ id }) => {
    if (id === 'slow') await gate.promise;
    return id;
  });
  const text = [];
  for await (const chunk of agent.stream()) {
    text.push(chunk);
    if (chunk.includes('RESULT (fixture)]: fast')) gate.resolve();
  }
  const results = text.filter(chunk => chunk.includes('RESULT'));
  assert.equal(results.length, 2);
  assert.match(results[0], /fast/);
  assert.match(results[1], /slow/);
  assert.deepEqual(calls[1].body.messages.slice(-2).map(m => [m.tool_call_id, m.content]), [['slow', 'slow'], ['fast', 'fast']]);
  assert.equal(text.at(-1), 'Finished');
});

test('daemon status probe honors interruption and times out before submitting a prompt', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const hang = async (url, { signal }) => {
    assert.equal(url, 'http://127.0.0.1:8899/status');
    await once(signal, 'abort');
    throw signal.reason;
  };
  const pending = daemonAvailable(controller.signal, hang);
  controller.abort();
  assert.equal(await pending, false);
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    assert.equal(await daemonAvailable(new AbortController().signal, hang), false);
    assert.equal(await daemonAvailable(new AbortController().signal, async () => Response.json({ status: 'running' })), true);
  } finally {
    clearTimeout(keepAlive);
  }
});
