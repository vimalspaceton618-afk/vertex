import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isEvidenceOnlyTriage } from '../dist/core/agent/evidence-only-triage.js';
import { MAX_DAEMON_PROMPT_CHARS, serializeDaemonPrompt } from '../dist/core/daemon-payload.js';
import { daemonServer } from '../dist/core/daemon.js';
import { attachmentProvider } from './attachment-provider-fixture.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const run = promisify(execFile);

test('triage recognition only uses the opening request', () => {
  for (const prompt of [
    '/triage',
    '/TRIAGE\nPasted evidence',
    '  # SECURITY AGENT TEST — READ-ONLY INCIDENT TRIAGE\r\nEvidence',
    '```text\nRead-only Incident Triage — Printer case\nEvidence\n```',
  ]) {
    assert.equal(isEvidenceOnlyTriage(prompt), true);
  }
  for (const prompt of ['/triage-tools', 'Quote this record:\nRead-only Incident Triage', '/audit .']) {
    assert.equal(isEvidenceOnlyTriage(prompt), false);
  }
});

test('the TUI can bypass the daemon when the serialized prompt would be rejected', () => {
  const atLimit = 'x'.repeat(MAX_DAEMON_PROMPT_CHARS);
  assert.equal(JSON.parse(serializeDaemonPrompt(atLimit)).prompt, atLimit);
  assert.equal(serializeDaemonPrompt(atLimit + 'x'), undefined);
  const unicode = '界'.repeat(MAX_DAEMON_PROMPT_CHARS - 2_000) + '🌍'.repeat(900);
  assert.equal(JSON.parse(serializeDaemonPrompt(unicode)).prompt, unicode);
  // Control characters are JSON-escaped and can overflow the byte limit with fewer characters.
  assert.equal(serializeDaemonPrompt('\u0001'.repeat(12_000)), undefined);
});

test('headless triage ignores forced approval and suppresses unsolicited tool calls', async (t) => {
  const provider = await attachmentProvider(t);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'vertex-triage-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env, OPENAI_BASE_URL: provider.url, LOCAL_BASE_URL: provider.url,
    OPENAI_API_KEY: 'fixture', AI_MODEL: 'fixture', BRAIN_MODE: 'cloud', DOTENV_CONFIG_QUIET: 'false',
    HOME: cwd, USERPROFILE: cwd,
  };
  const call = async prompt => {
    const { stdout } = await run(process.execPath, [cli, '--run', prompt, '--yes', '--json'], { cwd, env });
    return JSON.parse(stdout).output;
  };

  assert.match(await call('/triage'), /Usage: \/triage/);
  assert.equal(provider.requests.length, 0);
  const completed = await call('/triage\nSignature and installer origin were not checked.');
  assert.match(completed, /Signature and installer provenance are unknown/);
  assert.match(completed, /Agent tool calls executed: 0/);
  const rejected = await call('/triage\nFIXTURE_SEND_UNREQUESTED_TOOL');
  assert.match(rejected, /No agent tools were run/);
  assert.doesNotMatch(rejected, /PREMATURE_TRIAGE_CLAIM|Executing write_file|Task finished/);
  assert.equal(provider.requests.length, 2, 'unsolicited tool call must not trigger an additional model round');
  assert.ok(provider.requests.every(call => call.tools === undefined));
  await assert.rejects(stat(path.join(cwd, 'triage-should-not-exist.md')), { code: 'ENOENT' });
});

test('daemon triage preserves UTF-8 split across incoming chunks', async (t) => {
  const provider = await attachmentProvider(t);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'vertex-triage-daemon-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({
    OPENAI_BASE_URL: provider.url, LOCAL_BASE_URL: provider.url, OPENAI_API_KEY: 'fixture',
    AI_MODEL: 'fixture', BRAIN_MODE: 'cloud', VERTEX_WORKSPACE_ROOT: cwd,
  })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }

  daemonServer.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => daemonServer.close(resolve)));
  await once(daemonServer, 'listening');
  const prompt = '/triage\nSignal 🧪 தமிழ்';
  const payload = Buffer.from(serializeDaemonPrompt(prompt));
  const boundary = payload.indexOf('🧪') + 1;
  const result = await new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: daemonServer.address().port,
      method: 'POST',
      path: '/run',
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
    }, async (res) => {
      let body = '';
      res.setEncoding('utf8');
      try {
        for await (const chunk of res) body += chunk;
        resolve({ status: res.statusCode, body });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.write(payload.subarray(0, boundary));
    req.end(payload.subarray(boundary));
  });
  assert.equal(result.status, 200);
  assert.match(result.body, /Agent tool calls executed: 0/);
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0].messages[1].content, prompt);
});
