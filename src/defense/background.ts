import { fork } from 'node:child_process';
import { homedir } from 'node:os';
import { monitorStatus } from './monitor-state.js';
import { startDetector } from './sentinel.js';
import { safeText, type Consent } from './storage.js';
import { approveTimeline, timelineId } from './timeline-watch.js';
import { preflight } from './watch.js';

function workerEnvironment() {
  // No provider credentials, NODE_OPTIONS, dotenv or user-supplied launch hooks.
  const env: NodeJS.ProcessEnv = { HOME: homedir(), USERPROFILE: homedir() };
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

export async function startBackground(file: string, hours: number, consent: Consent, signal: AbortSignal, json = false, timeline = false) {
  signal.throwIfAborted();
  if (!Number.isInteger(hours) || hours < 1 || hours > 168)
    throw new Error('Choose a whole number of hours from 1 to 168.');
  const id = timeline ? timelineId(file) : preflight(file);
  if (['active', 'waiting'].includes(monitorStatus(id).state))
    throw new Error('Sentinel is already monitoring this log in the background.');
  const duration = hours + (hours === 1 ? ' hour' : ' hours');
  let scope: string | undefined;
  if (timeline) {
    scope = await approveTimeline(file, duration, consent, signal);
  } else {
    if (!await consent('Monitor ' + safeText(file) + ' in the background for up to ' + duration +
        ' starting now, even after Vertex closes? Save encrypted progress and up to 50 findings locally. ' +
        'No network, model calls or startup service. Use defend --stop to end early.'))
      throw new Error('Background monitoring declined.');
    signal.throwIfAborted();
    // Only the interactive parent can request installation. The worker checks the digest again.
    await startDetector(consent, signal, true);
    signal.throwIfAborted();
    if (preflight(file) !== id) throw new Error('Workspace changed before launch.');
  }

  const child = fork(new URL('./monitor-worker.js', import.meta.url), [], {
    detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: workerEnvironment()
  });
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => finish('Timed out waiting for Sentinel startup.'), 30000);
    const abort = () => finish('Sentinel startup interrupted.');
    function finish(error?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      if (child.connected) child.disconnect();
      child.unref();
      if (error) { reject(new Error(error)); return; }
      const message = 'Sentinel started in the background for up to ' + duration +
        (timeline ? '. Use defend --timeline with --watch-status, --alerts or --stop and this manifest.'
          : '. Use defend --watch-status, --alerts or --stop with the same log.');
      resolve(json ? JSON.stringify({ state: 'active', hours, message }) : message);
    }
    child.on('error', () => finish('Could not launch the Sentinel worker.'));
    child.once('exit', () => finish('Sentinel exited before confirming startup.'));
    child.once('disconnect', () => finish('Lost contact with Sentinel during startup.'));
    child.on('message', (reply: any) => {
      if (settled) return;
      if (reply === 'ready' && !signal.aborted && child.connected) child.send('commit');
      else if (reply === 'running') finish();
      else if (typeof reply?.error === 'string') finish(safeText(reply.error));
      else finish('Invalid Sentinel startup response.');
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else child.send({ file, id, hours, scope });
  });
}
