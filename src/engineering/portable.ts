#!/usr/bin/env node
import { Command } from 'commander';
import { createRequire } from 'node:module';
import { registerEngineering } from './commands.js';

const { version } = createRequire(import.meta.url)('../../package.json');
const program = new Command()
  .name('vertex')
  .description('Vertex Engineering · preview, check and apply focused source changes')
  .version(version)
  .option('--json', 'Print a JSON report')
  .option('--yes', 'Approve requests for trusted projects and providers');
registerEngineering(program, Boolean(process.stdin.isTTY && process.stderr.isTTY), () => {});
await program.parseAsync(process.argv);
