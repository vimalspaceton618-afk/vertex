// Run the built CLI against a loopback-only provider in a fresh workspace per sample.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { inspectBuild } from './build-info.mjs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const build = JSON.parse(readFileSync(new URL('../dist/vertex-build.json', import.meta.url), 'utf8'));
assert.equal(inspectBuild().state, 'ready', 'Build the checkout with npm run build before measuring.');
const count = Number(process.argv[2] ?? 10);
assert(Number.isInteger(count) && count > 0 && count <= 100, 'Specify 1 to 100 samples.');
const focus = process.argv[3] ?? 'all';
assert(['all', 'tui', 'tui-idle'].includes(focus), 'Choose all, tui or tui-idle.');
const timings = {};
function record(key, value) {
  (timings[key] ??= []).push(value);
}

async function measure(scenario) {
  const cwd = mkdtempSync(join(tmpdir(), 'vertex-bench-'));
  let requestAt, sentAt, batchAt, providerError;
  let primaryCalls = 0, fallbackCalls = 0;
  const server = createServer((req, res) => {
    respond(req, res).catch(error => {
      providerError = error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });
  async function respond(req, res) {
    requestAt ??= performance.now();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const primary = req.url === '/primary/chat/completions';
    if (primary) primaryCalls++;
    else {
      assert.equal(req.url, '/secondary/chat/completions');
      fallbackCalls++;
    }
    if (primary && scenario === 'fallback') {
      res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after-ms': '160' });
      res.end(JSON.stringify({ error: { message: 'Rate limit' } }));
      return;
    }
    const last = body.messages.at(-1);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = delta => res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    if (scenario === 'parallel' && last.role === 'user' && last.content.startsWith('parallel')) {
      batchAt = performance.now();
      send({ tool_calls: ['slow', 'quick'].map((prompt, index) => ({
        index, id: 'task' + index, type: 'function', function: { name: 'delegate_task',
          arguments: JSON.stringify({ agentName: 'ExploreAgent', prompt }) },
      })) });
    } else if (scenario === 'parallel' && last.role === 'user') {
      await sleep(last.content.includes('Additional Instructions:\nslow') ? 200 : 25);
      send({ content: 'Delegated result' });
    } else {
      if (scenario === 'parallel') {
        assert.deepEqual(body.messages.slice(-2).map(m => m.tool_call_id), ['task0', 'task1']);
        assert(body.messages.slice(-2).every(m => m.content.includes('Delegated result')));
      }
      if (scenario === 'tui') {
        send({ role: 'assistant' });
        await sleep(8);
      }
      sentAt = performance.now();
      send({ content: 'FIRST_PUBLIC_TOKEN' });
      if (scenario === 'reply' || scenario === 'tui') await sleep(200);
      send({ content: ' DONE' });
    }
    res.end('data: [DONE]\n\n');
  }

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const interactive = scenario === 'tui';
    const args = interactive ? [] : scenario === 'version' ? ['--version'] : ['--run', scenario];
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd,
      TEMP: cwd, TMP: cwd, TERM: 'xterm-256color', FORCE_COLOR: '0', CI: 'false',
      MOCK_TTY: interactive ? '1' : '0', VERTEX_UI_THEME: 'lagoon', DOTENV_CONFIG_QUIET: 'true',
      OPENAI_BASE_URL: url + '/primary', LOCAL_BASE_URL: url + '/secondary',
      AI_MODEL: 'fixture', OPENAI_API_KEY: 'fixture', LOCAL_API_KEY: 'fixture',
      BRAIN_ROUTING_MAP: '{"*":["cloud","local"]}',
    };
    // Do not let an existing Vertex daemon receive the fixture prompt.
    const stub = `const original = globalThis.fetch;
      globalThis.fetch = (url, options) => String(url).startsWith('${url}/')
        ? original(url, options) : Promise.reject(new Error('Benchmark only accepts its own fixture'));`;
    const preload = interactive ? ['--import', 'data:text/javascript,' + encodeURIComponent(stub)] : [];
    let stdout = '', stderr = '', first, firstResult, ready, welcome, submitted, completed;
    const start = performance.now();
    const child = spawn(process.execPath, [...preload, cli, ...args], { cwd, env, windowsHide: true, timeout: 15000 });
    child.stderr.on('data', data => { stderr += data; });
    child.stdout.setEncoding('utf8').on('data', data => {
      stdout += data;
      const now = performance.now();
      if (stdout.includes('FIRST_PUBLIC_TOKEN')) first ??= now;
      if (stdout.includes('FIRST_PUBLIC_TOKEN DONE')) completed ??= now;
      if (stdout.includes('TOOL RESULT (delegate_task)')) firstResult ??= now;
      if (!interactive) return;
      if (!ready && stdout.includes('Trust this workspace')) {
        ready = now;
        if (focus === 'tui-idle') setTimeout(() => child.stdin.write('1'), 250);
        else child.stdin.write('1');
      } else if (!welcome && stdout.includes('Welcome to VERTEX')) {
        welcome = now;
        child.stdin.write('sample');
      } else if (!submitted && stdout.includes('❯  sample')) {
        submitted = now;
        child.stdin.write('\r');
      } else if (completed) child.kill();
    });
    const [code] = await once(child, 'close');
    const end = performance.now();
    if (providerError) throw providerError;
    if (interactive) {
      assert(ready && welcome && submitted && first && completed && sentAt, stderr || stdout.slice(-300));
      record('launchToTrustMs', ready - start);
      record('launchToWelcomeMs', welcome - start);
      record('firstInputEchoMs', submitted - welcome);
      record('launchToInteractiveTextMs', first - start);
      record('interactivePromptToTextMs', first - submitted);
      record('interactiveTextDeliveryMs', first - sentAt);
      return;
    }
    assert.equal(code, 0, stderr);
    if (scenario === 'version') {
      assert.match(stdout, /^\d+\.\d+\.\d+/);
      record('versionExitMs', end - start);
      return;
    }
    assert(first && completed && sentAt && requestAt, stderr || stdout.slice(-300));
    if (scenario === 'reply') {
      record('launchToRequestMs', requestAt - start);
      record('launchToFirstTextMs', first - start);
      record('firstTextDeliveryMs', first - sentAt);
      record('launchToCompleteTextMs', completed - start);
    } else if (scenario === 'fallback') {
      assert.equal(fallbackCalls, 1);
      record('rateLimitToFallbackTextMs', first - requestAt);
      record('rateLimitedRequests', primaryCalls);
    } else {
      assert(firstResult && batchAt && primaryCalls === 4);
      record('parallelFirstResultMs', firstResult - batchAt);
      record('parallelCompleteTextMs', completed - batchAt);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 8 });
  }
}

const scenarios = focus === 'all' ? ['version', 'tui', 'reply', 'fallback', 'parallel'] : ['tui'];
for (let n = 0; n < count; n++) {
  for (const scenario of scenarios) await measure(scenario);
}
const metrics = {};
for (const [key, values] of Object.entries(timings)) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * count) - 1].toFixed(2);
  metrics[key] = { p50: percentile(0.5), p95: percentile(0.95) };
}
console.log(JSON.stringify({ commit: build.commit, inputs: build.inputs, node: process.version,
  platform: process.platform, focus, samples: count, metrics }, null, 2));
