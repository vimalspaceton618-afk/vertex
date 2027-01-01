// Create a portable Node directory from a clean build. No install or network step at launch.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const {version, engines, license} = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const out = resolve(process.argv[2] || 'build', 'vertex-engineering-' + version);
mkdirSync(resolve(out, '..'), {recursive:true});
mkdirSync(out);
const copy = (name, target = name) => cpSync(join(root, name), join(out, target), {recursive:true});
for (const module of [
  'engineering/portable', 'engineering/commands', 'engineering/cli', 'engineering/checks',
  'engineering/model', 'engineering/proposal', 'engineering/patch', 'engineering/trial', 'engineering/apply',
  'core/agent/project-check', 'core/agent/SharedContext', 'core/agent/public-answer',
  'core/config', 'core/provider-policy', 'core/provider-response', 'defense/provider', 'defense/storage',
  'tools/Tool', 'tools/Shell', 'tools/PathSecurity'
]) copy('dist/' + module + '.js');
for (const dependency of ['commander', 'diff', 'dotenv']) copy('node_modules/' + dependency);
for (const file of ['package.json', 'test.cjs', 'acceptance.cjs', 'pagination.cjs', 'summary.cjs', 'fix.json'])
  copy('examples/engineering/' + file);
copy('LICENSE');
copy('docs/engineering.md', 'README.md');
writeFileSync(join(out, 'package.json'), JSON.stringify({
  name:'vertex-engineering', version, private:true, type:'module', engines, license
}, null, 2) + '\n');
writeFileSync(join(out, 'vertex.mjs'), "#!/usr/bin/env node\nimport './dist/engineering/portable.js';\n", {mode:0o755});
console.log(out);
