// Can run before dist or node_modules exists. Do not import the CLI until verified.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitConflicts, inputHash, outputHash, inspectBuild, manifestName, packageRoot as root } from './build-info.mjs';

function revision() {
  if (!existsSync(join(root, '.git'))) return null;
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return null;
  }
}

function compile() {
  const compiler = join(root, 'node_modules/typescript/bin/tsc');
  if (!existsSync(compiler)) throw new Error('Local TypeScript is missing. Run npm ci in your Vertex checkout.');
  const output = join(root, 'dist');
  if (lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Refusing to rebuild through a linked dist directory.');
  }
  const inputs = inputHash();
  const commit = revision();
  execFileSync(process.execPath, [compiler, '--noEmitOnError'], { cwd: root, stdio: 'inherit' });
  if (inputHash() !== inputs) throw new Error('Source changed during compilation. Run npm run build again.');
  const record = { inputs, outputs: outputHash(), commit };
  const target = join(root, 'dist', manifestName);
  const temporary = target + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify(record) + '\n', { flag: 'wx' });
  renameSync(temporary, target);
}

async function main() {
  const mode = process.argv[2];
  if (!['build', 'start', 'check'].includes(mode)) throw new Error('Expected build, start or check.');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Vertex requires Node.js 22 or newer.');
  const { conflicts, hint } = gitConflicts(root);
  if (conflicts.length) {
    console.error('Unresolved Git paths: ' + conflicts.map(name => JSON.stringify(name)).join(', '));
    console.error(hint);
    if (mode === 'check' || conflicts.some(name => /^(src\/|scripts\/|tsconfig\.json$|package(?:-lock)?\.json$)/.test(name))) {
      process.exitCode = 1;
      return;
    }
  }
  if (mode === 'build') compile();
  let report = inspectBuild();
  if (mode === 'start' && report.source && report.state !== 'ready') {
    console.error('[Vertex] ' + report.message + ' Rebuilding locally…');
    compile();
    report = inspectBuild();
  }
  if (mode === 'check') {
    console.log('Vertex build ' + report.label + ' | ' + report.message);
    console.log('Entry: ' + join(root, 'dist/cli.js'));
  }
  if (report.state !== 'ready') {
    throw new Error(report.message + (report.source ? ' Run npm run build.' : ' Reinstall the package.'));
  }
  if (mode === 'start') {
    try {
      import.meta.resolve('ink');
      import.meta.resolve('commander');
    } catch {
      throw new Error('Missing Vertex dependencies. Run npm ci in your Vertex checkout.');
    }
    const cli = join(root, 'dist/cli.js');
    process.argv.splice(1, 2, cli);
    await import(pathToFileURL(cli).href);
  }
}

main().catch(error => {
  console.error('[Vertex] ' + error.message);
  process.exitCode = 1;
});
