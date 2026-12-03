// Own the temporary profiles outside Electron so Windows releases them before cleanup.
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const root = mkdtempSync(join(tmpdir(), 'vertex-window-preview-'));
try {
  const result = spawnSync(require('electron'), [join(__dirname, 'window-preview-smoke.cjs'), root], {
    stdio: 'inherit',
    timeout: 70_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Window preview exited with ' + (result.signal || result.status));
  if (readFileSync(join(root, 'passed'), 'utf8') !== 'ok') throw new Error('Window preview verification did not finish.');
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
