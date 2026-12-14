// Shared by the dependency-free checkout check and the installed CLI.
// Always measure the package containing this code, never the user's project.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const manifestName = 'vertex-build.json';

function fingerprint(root, directory, pattern, extra = []) {
  const files = [...extra];
  function visit(relative) {
    const dir = join(root, relative);
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected a regular directory: ' + relative);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = relative + '/' + entry.name;
      if (entry.isDirectory()) visit(name);
      else if (pattern.test(name)) files.push(name);
    }
  }
  visit(directory);
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const path = join(root, name);
    if (!lstatSync(path).isFile()) throw new Error('Expected a regular file: ' + name);
    const content = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    hash.update(JSON.stringify([name, content]));
  }
  return hash.digest('hex');
}

export function inputHash(root = packageRoot) {
  return fingerprint(root, 'src', /\.(?:[cm]?ts|tsx)$/, [
    'package.json', 'package-lock.json', 'tsconfig.json', 'scripts/build-info.mjs', 'scripts/local.mjs'
  ]);
}

export function outputHash(root = packageRoot) {
  return fingerprint(root, 'dist', /\.[cm]?js$/);
}

export function readBuild(root = packageRoot) {
  try {
    const path = join(root, 'dist', manifestName);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024) return null;
    const { inputs, outputs, commit } = JSON.parse(readFileSync(path, 'utf8'));
    const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!valid(inputs) || !valid(outputs)) return null;
    if (commit !== null && !(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit))) return null;
    return { inputs, outputs, commit };
  } catch {
    return null;
  }
}

export function buildLabel(build) {
  if (!build) return 'unverified';
  const id = build.inputs.slice(0, 8);
  return build.commit ? build.commit.slice(0, 7) + '/' + id : id;
}

export function inspectBuild(root = packageRoot) {
  const build = readBuild(root);
  const source = existsSync(join(root, 'src')) || existsSync(join(root, 'tsconfig.json'));
  const result = (state, message) => ({ state, message, source, label: buildLabel(build) });
  try {
    if (!existsSync(join(root, 'dist', 'cli.js'))) return result('missing', 'The compiled CLI is missing.');
    if (!build) return result('unverified', 'Missing or invalid build record.');
    if (source && inputHash(root) !== build.inputs) return result('stale', 'Source or build settings changed.');
    if (outputHash(root) !== build.outputs) return result('changed', 'Compiled files changed or are incomplete.');
    return result('ready', source ? 'Compiled files match this checkout.' : 'Installed files match the package build.');
  } catch {
    return result('unverified', 'Could not read the build inputs or compiled files.');
  }
}

// Read Git's index, never file contents or untracked directories. Only suggest
// a path-specific fix if HEAD really omits the ignored local session file.
export function gitConflicts(cwd) {
  const result = { conflicts: [], hint: 'Run git status before pulling. No conflict resolution was attempted.' };
  if (!existsSync(join(cwd, '.git'))) return result;
  function git(...args) {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
  }
  try {
    const stages = git('ls-files', '--unmerged', '-z').split('\0').filter(Boolean);
    result.conflicts = [...new Set(stages.map(row => row.slice(row.indexOf('\t') + 1)))];
    const state = '.vertex/state.json';
    if (result.conflicts.includes(state) && stages.some(row => row.endsWith(' 3\t' + state)) &&
        !stages.some(row => row.endsWith(' 2\t' + state)) &&
        !git('ls-tree', 'HEAD', '--', state) && git('check-ignore', '--no-index', state).trim() === state) {
      result.hint += ' To keep the ignored state file on disk and drop it from the index, run git reset HEAD -- .vertex/state.json';
    }
  } catch {
    // Git and the optional state-specific advice are not required to build a source archive.
  }
  return result;
}
