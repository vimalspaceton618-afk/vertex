import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildLabel, inspectBuild, packageRoot, readBuild } from '../scripts/build-info.mjs';
import { collectDiagnostics } from '../dist/core/diagnostics.js';

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'vertex build '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  for (const dir of ['scripts', 'src']) mkdirSync(join(root, dir));
  for (const file of ['build-info.mjs', 'local.mjs']) {
    copyFileSync(join(packageRoot, 'scripts', file), join(root, 'scripts', file));
  }
  const write = (file, data) => writeFileSync(join(root, file), data);
  write('package.json', '{"name":"vertex-cli","type":"module","version":"3.0.0"}');
  write('package-lock.json', '{}');
  write('tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'NodeNext', outDir: 'dist', rootDir: 'src', skipLibCheck: true },
    include: ['src']
  }));
  write('src/cli.ts', 'console.log("first build");');
  const run = (...args) => spawnSync(process.execPath, ['scripts/local.mjs', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000
  });
  return { root, write, run };
}

test('check works before npm ci and does not start the CLI or modify the checkout', t => {
  const { root, run } = checkout(t);
  const check = run('check');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /compiled CLI is missing/i);
  assert.match(run('start').stderr, /npm ci/);
  assert.equal(existsSync(join(root, 'dist')), false);
  assert.equal(existsSync(join(root, '.vertex')), false);
});

test('verified start repairs stale and altered output, ignores user files and stops on compiler errors', t => {
  const { root, write, run } = checkout(t);
  symlinkSync(join(packageRoot, 'node_modules'), join(root, 'node_modules'), 'junction');
  const first = run('start');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /first build/);
  const before = readBuild(root);
  assert.equal(before.commit, null, 'a source archive does not borrow a parent Git revision');
  write('.env', 'OPENAI_API_KEY=never-emit-me');
  write('notes.txt', 'private');
  assert.equal(run('check').status, 0);
  assert.doesNotMatch(run('start').stderr, /Rebuilding/);
  write('src/cli.ts', 'console.log("new build");');
  assert.equal(inspectBuild(root).state, 'stale');
  assert.equal(run('check').status, 1);
  const second = run('start');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /new build/);
  assert.notEqual(buildLabel(readBuild(root)), buildLabel(before));
  write('dist/cli.js', 'throw Error("stale JS executed")');
  assert.equal(inspectBuild(root).state, 'changed');
  const repaired = run('start');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /new build/);
  assert.equal(inspectBuild(root).state, 'ready');
  const record = readFileSync(join(root, 'dist/vertex-build.json'), 'utf8');
  assert.doesNotMatch(record, /never-emit-me|notes\.txt/);
  write('src/cli.ts', 'const value: number = "wrong";');
  const failed = run('start');
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout, /new build/);
  assert.equal(readFileSync(join(root, 'dist/vertex-build.json'), 'utf8'), record);
  assert.equal(inspectBuild(root).state, 'stale');
});

test('the package reports its own identity and warns when run inside a different Vertex tree', t => {
  const { root, write } = checkout(t);
  write('src/cli.tsx', 'throw Error("must not execute workspace files")');
  const options = { cwd: root, configPath: join(root, 'none'), env: {}, checkGit: false, checkDocker: false };
  const { items } = collectDiagnostics({ ...options, nodeVersion: '20.19.0' });
  assert.equal(items.find(item => item.name === 'Node.js').status, 'fail');
  const entry = items.find(item => item.name === 'CLI entry');
  assert.equal(entry.status, 'warn');
  assert.match(entry.message, /different Vertex installation/);
  assert.ok(entry.message.includes(join(packageRoot, 'dist/cli.js')));
  assert.equal(items.find(item => item.name === 'Vertex build').status, 'pass');
  assert.equal(collectDiagnostics({ ...options, cwd: packageRoot }).items.find(item => item.name === 'CLI entry').status, 'pass');
});

test('a deleted-by-us state conflict is diagnosed without changing the index, memory or nested projects', t => {
  const { root, write, run } = checkout(t);
  const git = (args, input) => execFileSync('git', args, { cwd: root, input, encoding: 'utf8', windowsHide: true });
  git(['init', '--quiet']);
  write('.gitignore', '.vertex/\n');
  mkdirSync(join(root, '.vertex'));
  mkdirSync(join(root, 'ADA'));
  write('ADA/notes.txt', 'untouched');
  write('.vertex/state.json', 'private-memory-unchanged');
  git(['add', '.gitignore']);
  git(['-c', 'user.name=Test', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '-m', 'Fixture']);
  git(['add', 'package-lock.json']);
  const blob = git(['hash-object', '-w', '--stdin'], 'fixture').trim();
  const conflict = (path, stage) => `100644 ${blob} ${stage}\t${path}\n`;
  git(['update-index', '--index-info'], conflict('.vertex/state.json', 1) + conflict('.vertex/state.json', 3));
  const index = () => git(['ls-files', '--stage']);
  const previous = index();
  const check = run('check');
  assert.equal(check.status, 1);
  assert.match(check.stderr, /git reset HEAD -- \.vertex\/state\.json/);
  assert.doesNotMatch(check.stderr, /private-memory/);
  const doctor = collectDiagnostics({ cwd: root, env: {}, checkDocker: false });
  assert.equal(doctor.items.find(item => item.name === 'Git').status, 'warn');
  assert.doesNotMatch(JSON.stringify(doctor), /private-memory/);
  assert.equal(index(), previous);
  assert.equal(readFileSync(join(root, 'ADA/notes.txt'), 'utf8'), 'untouched');
  assert.equal(readFileSync(join(root, '.vertex/state.json'), 'utf8'), 'private-memory-unchanged');
  git(['update-index', '--index-info'], conflict('src/cli.ts', 1) + conflict('src/cli.ts', 3));
  const start = run('start');
  assert.equal(start.status, 1);
  assert.match(start.stderr, /src\/cli.ts/);
  assert.doesNotMatch(start.stderr, /Rebuilding/);
});

test('a packaged install can verify its JS without a checkout and rejects malformed records', t => {
  const root = mkdtempSync(join(tmpdir(), 'vertex-packed-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const dist = join(root, 'dist');
  cpSync(join(packageRoot, 'dist'), dist, { recursive: true });
  assert.equal(inspectBuild(root).state, 'ready');
  assert.equal(inspectBuild(root).source, false);
  rmSync(join(dist, 'components.js'));
  assert.equal(inspectBuild(root).state, 'changed');
  writeFileSync(join(dist, 'vertex-build.json'), JSON.stringify({ ...readBuild(), commit: 'untrusted text' }));
  assert.equal(inspectBuild(root).state, 'unverified');
  assert.equal(buildLabel(readBuild(root)), 'unverified');
});
