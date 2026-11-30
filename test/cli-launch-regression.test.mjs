import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isEvidenceOnlyTriage } from '../dist/core/agent/evidence-only-triage.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = path.join(root, 'dist', 'cli.js');
const normalizeLineEndings = (source) => source.replace(/\r\n/g, '\n');
const cliSource = normalizeLineEndings(fs.readFileSync(path.join(root, 'src', 'cli.tsx'), 'utf8'));
const uiSource = normalizeLineEndings(fs.readFileSync(path.join(root, 'src', 'ui.tsx'), 'utf8'));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-launch-regression-'));
}

function cleanEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'AI_MODEL',
    'BRAIN_MODE',
    'LOCAL_MODEL',
    'LOCAL_BASE_URL',
    'WORKSPACE_ROOT',
    'VERTEX_WORKSPACE_ROOT',
    'MOCK_TTY'
  ]) {
    delete env[key];
  }
  return env;
}

function runCli(args, cwd, home, input) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env: cleanEnv(home),
    encoding: 'utf8',
    input,
    timeout: 10_000,
    shell: false,
    windowsHide: true
  });
}

function stripAnsi(value) {
  return value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

test('global CLI help works outside the repository without initializing user state', () => {
  const cwd = makeTempDir();
  const home = makeTempDir();

  try {
    const result = runCli(['--help'], cwd, home);

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: vertex/i);
    assert.match(result.stdout, /doctor/i);
    assert.match(result.stdout, /init/i);
    assert.equal(
      fs.existsSync(path.join(home, '.vertexcli', 'config.json')),
      false,
      '--help must exit before normal runtime initialization'
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('every advertised TUI command has a dispatch path', () => {
  const registry = uiSource.match(/const COMMANDS = \[([\s\S]*?)\n\];/);
  assert.ok(registry, 'the interactive UI command registry exists');
  const commandNames = [...registry[1].matchAll(/name:\s*'([^']+)'/g)].map((match) => match[1]);
  const dispatchStart = uiSource.indexOf('const handlePrompt = ');
  const dispatchEnd = uiSource.indexOf('const submitPrompt = (value: string) => {', dispatchStart);
  assert.ok(dispatchStart >= 0 && dispatchEnd > dispatchStart, 'the prompt dispatcher exists');
  const dispatch = uiSource.slice(dispatchStart, dispatchEnd);

  assert.equal(new Set(commandNames).size, commandNames.length, 'TUI command names should be unique');
  for (const name of commandNames) {
    const delegatedToTriage = dispatch.includes('isEvidenceOnlyTriage(query)') && isEvidenceOnlyTriage(name);
    assert.ok(dispatch.includes(name) || delegatedToTriage, name + ' is advertised but has no matching prompt-dispatch reference');
  }
});

test('no-argument launch remains wired to the interactive Ink UI', () => {
  const parseIndex = cliSource.indexOf('await program.parseAsync(process.argv)');
  const normalStartupIndex = cliSource.indexOf('if (!commandHandled) {');
  const interactiveBranchIndex = cliSource.indexOf("import('./ui.js')");

  assert.ok(parseIndex >= 0, 'Commander must parse explicit CLI arguments');
  assert.ok(normalStartupIndex > parseIndex, 'subcommands must be parsed before normal runtime initialization');
  assert.ok(interactiveBranchIndex > normalStartupIndex, 'the default launch branch follows command handling');
  assert.ok(
    cliSource.includes('if (process.argv.length > 2) {\n  await program.parseAsync(process.argv);\n}'),
    'no-argument launch must skip Commander parsing so the TUI can start'
  );
  assert.ok(
    /render\(<App reset=\{reset\}/.test(cliSource) && cliSource.includes('await instance.waitUntilExit();'),
    'the no-argument path must render the interactive UI and wait for exit'
  );
});


test('save-markdown creates exactly the explicitly chosen file outside the CLI working directory', () => {
  const cwd = makeTempDir();
  const home = makeTempDir();
  const output = makeTempDir();
  try {
    const report = path.join(output, 'Vertex Audit Report.md');
    const content = '# Audit report\n\nNo audit results collected.\n';
    const first = runCli(['save-markdown', report], cwd, home, content);
    assert.equal(first.error, undefined);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Saved Markdown to /);
    assert.equal(fs.readFileSync(report, 'utf8'), content);
    const second = runCli(['save-markdown', report], cwd, home, '# Replacement');
    assert.equal(second.status, 1);
    assert.match(second.stderr, /already exists/);
    assert.equal(fs.readFileSync(report, 'utf8'), content);

    const missingDirectory = path.join(output, 'missing');
    const missing = runCli(['save-markdown', path.join(missingDirectory, 'report.md')], cwd, home, content);
    assert.equal(missing.status, 1);
    assert.equal(fs.existsSync(missingDirectory), false);
    assert.deepEqual(fs.readdirSync(output), ['Vertex Audit Report.md']);
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.equal(fs.existsSync(path.join(home, '.vertexcli')), false);
  } finally {
    for (const directory of [cwd, home, output]) fs.rmSync(directory, { recursive: true, force: true });
  }
});
