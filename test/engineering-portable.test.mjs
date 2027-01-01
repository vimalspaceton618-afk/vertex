import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('portable commands work from an extracted directory without the Vertex checkout', t => {
  const home = mkdtempSync(join(tmpdir(), 'vertex portable '));
  t.after(() => rmSync(home, {recursive:true, force:true, maxRetries:10}));
  const script = fileURLToPath(new URL('../scripts/pack-engineering.mjs', import.meta.url));
  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
  const out = execFileSync(process.execPath, [script, home], {cwd:home, encoding:'utf8'}).trim();
  const cwd = join(out, 'examples', 'engineering');
  const run = (...args) => execFileSync(process.execPath, [join(out,'vertex.mjs'), ...args], {
    cwd, encoding:'utf8', timeout:30000, env:{...process.env, HOME:home, USERPROFILE:home}
  });
  assert.equal(run('--version').trim(), version);
  assert.deepEqual(JSON.parse(run('verify','--plan','--json')).commands, ['npm test','npm run test:acceptance']);
  const preview = JSON.parse(run('propose','--from','fix.json','--json'));
  assert.equal(preview.status, 'proposed');
  assert.equal(preview.files.length, 2);
});
