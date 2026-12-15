import { watchLog } from './watch.js';
import { horizon } from './horizon.js';
import { analyst } from './provider.js';
import { defend, formatDefense } from './sentinel.js';
import { safeText, type Consent } from './storage.js';

type Request = {
  signal: AbortSignal; consent: Consent; progress?: (text: string) => void | Promise<void>; json?: boolean;
  configure?: () => void; onPause?: (reason: string) => void;
};

export async function defenseCommand(name: string, args: string, request: Request) {
  const { signal, consent, progress, json } = request;
  const path = (arg: string) => arg.replace(/^"([^"]+)"$/, '$1');
  if (name === 'defend') {
    const watch = args.match(/^--watch(?:\s+([\s\S]+))?$/);
    if (watch) {
      if (!progress) throw new Error('Watch requires an output stream.');
      return watchLog(path(watch[1] ?? ''), consent, signal, progress, json);
    }
    const report = await defend(path(args), consent, signal);
    return json ? JSON.stringify(report) : formatDefense(report);
  }
  if (name !== 'horizon') throw new Error('Unknown defense command.');
  const [, verb, value] = args.match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
  const command = verb?.toLowerCase() || 'status';
  if (['ask','resume','review','file'].includes(command)) request.configure?.();
  const setting = (name: string) => process.env[name] === undefined ? undefined : Number(process.env[name]);
  const result = await horizon(command, pathArgument(command) ? path(value ?? '') : value ?? '', {
    consent, signal, progress, onPause: request.onPause, getAnalyst: () => analyst(),
    calls: setting('VERTEX_HORIZON_MAX_CALLS'),
    window: setting('VERTEX_HORIZON_WINDOW_CHARS')
  });
  return json ? JSON.stringify({ result }) : result;
}

function pathArgument(command: string) {
  return ['review', 'resume', 'file'].includes(command);
}

export async function runDefenseCli(name: string, args: string, json: boolean, terminal: boolean, configure: () => void) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const consent = async (message: string) => {
    if (!terminal) throw new Error('Interactive permission required. Run this command in a terminal.');
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl.once('SIGINT', interrupt);
    rl.once('close', interrupt);
    try {
      const answer = await rl.question(message + '\nType yes to allow once [no] ', { signal: controller.signal });
      return answer.trim().toLowerCase() === 'yes';
    } finally {
      rl.removeListener('close', interrupt);
      rl.close();
    }
  };
  try {
    let paused: string | undefined;
    const output = await defenseCommand(name, args.trim(), {
      signal: controller.signal, consent, json, configure, onPause: reason => { paused = reason; },
      progress: text => {
        if (name !== 'defend') {
          process.stderr.write(text + '\n');
          return;
        }
        // Wait for a slow downstream consumer before reading the next batch.
        return new Promise<void>((resolve, reject) => {
          process.stdout.write(text + '\n', error => error ? reject(error) : resolve());
        });
      }
    });
    process.stdout.write(output + '\n');
    if (controller.signal.aborted) process.exitCode = 130;
    else if (paused) process.exitCode = 2;
  } catch (error) {
    const message = controller.signal.aborted ? 'Interrupted.' :
      error instanceof Error ? safeText(error.message) : 'Defense task failed.';
    process.stderr.write('[Vertex] ' + message + '\n');
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
