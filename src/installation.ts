import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { inspectBuild, packageRoot } from '../scripts/build-info.mjs';

function differentCheckout(cwd: string): boolean {
  // Only compare installations when the user is at the root of a Vertex tree.
  // Never execute a workspace's code to ask what version it is.
  try {
    if (!existsSync(join(cwd, 'src/cli.tsx')) || realpathSync(cwd) === realpathSync(packageRoot)) return false;
    const file = join(cwd, 'package.json');
    const stat = lstatSync(file);
    return stat.isFile() && stat.size <= 65536 && JSON.parse(readFileSync(file, 'utf8'))?.name === 'vertex-cli';
  } catch {
    return false;
  }
}

export function inspectInstallation(cwd: string) {
  const build = inspectBuild();
  const other = differentCheckout(cwd);
  const entry = join(packageRoot, 'dist/cli.js').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');
  const hint = other
    ? 'Running a different Vertex installation. Use npm start in this checkout.'
    : build.state === 'ready' ? undefined
    : build.source ? 'Run npm start in the Vertex checkout to rebuild.'
    : 'Reinstall the Vertex package.';
  return { ...build, other, entry, hint };
}
