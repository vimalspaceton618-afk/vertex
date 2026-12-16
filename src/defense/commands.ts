import { startBackground } from './background.js';
import { stopMonitor } from './monitor-state.js';
import { manageWatch, watchAlerts, watchId, watchLog } from './watch.js';
import { horizon } from './horizon.js';
import { analyst } from './provider.js';
import { defend, formatDefense } from './sentinel.js';
import { forgetTimeline, listIncidents, reviewIncident, timelineId, timelineStatus, verifyTimeline, watchTimeline } from './timeline-watch.js';
import { formatTimeline, timeline } from './timeline.js';
import { safeText, type Consent } from './storage.js';

type Request = {
  signal: AbortSignal; consent: Consent; progress?: (text: string) => void | Promise<void>; json?: boolean;
  configure?: () => void; onPause?: (reason: string) => void; baseline?: string;
};

export async function defenseCommand(name: string, args: string, request: Request) {
  const { signal, consent, progress, json } = request;
  const path = (arg: string) => arg.replace(/^"([^"]+)"$/, '$1');
  let baseline = request.baseline;
  const extractBaseline = (arg: string) => {
    if (!/^--baseline(?:\s|$)/.test(arg)) return arg;
    const match = arg.match(/^--baseline\s+("[^"]+"|[^"\s]+)\s+(.+)$/);
    if (!match || baseline !== undefined) throw new Error('Supply --baseline <history.jsonl> <current.jsonl>.');
    baseline = path(match[1]);
    return match[2];
  };
  if (name === 'defend') {
    args = extractBaseline(args);
    const flags = new Set<string>();
    let hours = 24, incident = '', page = 0;
    while (args.startsWith('--')) {
      const flag = args.split(/\s+/, 1)[0];
      if (!['--watch', '--persist', '--watch-status', '--forget-watch', '--background', '--hours',
        '--stop', '--alerts', '--timeline', '--verify', '--incident', '--incidents', '--plan'].includes(flag) || flags.has(flag))
        throw new Error('Unknown or repeated Sentinel option.');
      flags.add(flag);
      args = args.slice(flag.length).trim();
      if (flag === '--incident' || flag === '--plan') {
        incident = args.split(/\s+/, 1)[0];
        if (!/^S[1-9]\d{0,5}$/.test(incident)) throw new Error('Use an incident ID such as S6.');
        args = args.slice(incident.length).trim();
      }
      if (flag === '--incidents') {
        const value = args.split(/\s+/, 1)[0];
        if (!/^[1-9]\d{0,3}$/.test(value)) throw new Error('Use --incidents with a positive page number.');
        page = Number(value);
        args = args.slice(value.length).trim();
      }
      if (flag === '--hours') {
        const value = args.split(/\s+/, 1)[0];
        if (!/^\d{1,3}$/.test(value)) throw new Error('Use --hours with a whole number from 1 to 168.');
        hours = Number(value);
        args = args.slice(value.length).trim();
      }
    }
    if (flags.size && baseline !== undefined) throw new Error('Baselines are for one-time analyses only.');
    if (flags.delete('--timeline')) {
      const file = path(args);
      if (!file) throw new Error('Use --timeline <manifest.json> by itself or with a timeline watch option.');
      const only = (flag: string) => flags.size === 1 && flags.has(flag);
      if (only('--stop')) return stopMonitor(timelineId(file), signal, json);
      if (only('--watch-status') || only('--alerts')) return timelineStatus(file, flags.has('--alerts'), !!json);
      if (only('--forget-watch')) return forgetTimeline(file, consent, signal, !!json);
      if (only('--verify')) return verifyTimeline(file, signal, !!json, request.onPause);
      if (only('--incidents')) return listIncidents(file, page, !!json);
      if (only('--plan') || only('--incident'))
        return reviewIncident(file, incident, flags.has('--plan'), consent, signal, !!json);
      if (only('--background') || (flags.has('--background') && flags.has('--hours') && flags.size === 2))
        return startBackground(file, hours, consent, signal, json, true);
      if (only('--watch') || (flags.has('--watch') && flags.has('--persist') && flags.size === 2)) {
        if (!progress) throw new Error('Watch requires an output stream.');
        return watchTimeline(file, consent, signal, progress, json, flags.has('--persist'));
      }
      if (flags.size) throw new Error('Choose one timeline operation. Use --hours with --background or --persist with --watch.');
      const report = timeline(file, signal);
      return json ? JSON.stringify(report) : formatTimeline(report);
    }
    if (flags.has('--verify') || incident || page) throw new Error('Use --timeline with --verify, --incidents, --incident or --plan.');
    if (flags.size === 1 && flags.has('--alerts')) return watchAlerts(path(args), json);
    if (flags.size === 1 && flags.has('--stop')) return stopMonitor(watchId(path(args)), signal, json);
    if (flags.size === 1 && (flags.has('--watch-status') || flags.has('--forget-watch')))
      return manageWatch(path(args), flags.has('--forget-watch'), consent, signal, json);
    if (flags.has('--background') && [...flags].every(f=>['--background','--hours','--watch','--persist'].includes(f)))
      return startBackground(path(args), hours, consent, signal, json);
    if (flags.has('--watch') && [...flags].every(f=>['--watch','--persist'].includes(f))) {
      if (!progress) throw new Error('Watch requires an output stream.');
      return watchLog(path(args), consent, signal, progress, json, flags.has('--persist'));
    }
    if (flags.size) throw new Error('Use --watch [--persist], --background [--hours N], --watch-status, --alerts, --stop or --forget-watch with one log.');
    const report = await defend(path(args), consent, signal, baseline);
    return json ? JSON.stringify(report) : formatDefense(report);
  }
  if (name !== 'horizon') throw new Error('Unknown defense command.');
  const [, verb, value] = args.match(/^(\S+)(?:\s+([\s\S]*))?$/) ?? [];
  const command = verb?.toLowerCase() || 'status';
  const input = ['review','investigate'].includes(command) ? extractBaseline(value ?? '') : value ?? '';
  if (baseline !== undefined && !['review','investigate'].includes(command))
    throw new Error('Use --baseline with horizon review or investigate.');
  if (['ask','resume','review','investigate','investigate-watch','investigate-timeline','file'].includes(command)) request.configure?.();
  const setting = (name: string) => process.env[name] === undefined ? undefined : Number(process.env[name]);
  const result = await horizon(command, pathArgument(command) ? path(input) : input, {
    consent, signal, progress, baseline, onPause: request.onPause, getAnalyst: () => analyst(),
    calls: setting('VERTEX_HORIZON_MAX_CALLS'),
    caseCalls: setting('VERTEX_HORIZON_CASE_CALLS'),
    window: setting('VERTEX_HORIZON_WINDOW_CHARS')
  });
  return json ? JSON.stringify({ result }) : result;
}

function pathArgument(command: string) {
  return ['review', 'investigate', 'investigate-watch', 'investigate-timeline', 'verify-watch', 'resume', 'file'].includes(command);
}

export async function runDefenseCli(name: string, args: string, json: boolean, terminal: boolean, configure: () => void, baseline?: string) {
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
      signal: controller.signal, consent, json, configure, baseline, onPause: reason => { paused = reason; },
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
