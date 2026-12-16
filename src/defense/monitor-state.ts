import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { dataPath, publish, readPrivate } from './storage.js';

const heartbeat = 5000;
const states = ['active', 'waiting', 'stopped', 'expired', 'failed'] as const;
type State = typeof states[number];
type Health = {
  instance: string; pid: number; state: State; started: number; checked: number; expires: number;
};

const name = (id: string) => id + '-monitor.json';
const stopName = (instance: string) => 'stop-' + instance + '.lock';
const running = (state: State) => state === 'active' || state === 'waiting';

function read(id: string): Health | undefined {
  const raw = readPrivate(name(id), 1024);
  if (raw === undefined) return;
  const record: Health = JSON.parse(raw);
  if (!record || !states.includes(record.state) || !/^[a-f0-9-]{36}$/.test(record.instance) ||
      !Number.isSafeInteger(record.pid) || record.pid < 1 ||
      ![record.started, record.checked, record.expires].every(n => Number.isSafeInteger(n) && n > 0 && n < 8640000000000000))
    throw new Error('Invalid Sentinel monitor status.');
  return record;
}

function remove(file: string) {
  try { unlinkSync(dataPath(file)); }
  catch (error: any) { if (error.code !== 'ENOENT') throw error; }
}

function ownsLock(id: string, health: Health) {
  if (readPrivate(id + '.lock', 32) !== String(health.pid)) return false;
  // Signal zero is a liveness check only. No termination signal is sent.
  try { process.kill(health.pid, 0); return true; }
  catch (error: any) { return error.code !== 'ESRCH'; }
}

export function monitorStatus(id: string) {
  const health = read(id);
  if (!health) return { state: 'inactive' };
  const stale = running(health.state) && (!ownsLock(id, health) || Date.now() - health.checked > 3 * heartbeat);
  return {
    state: stale ? 'stale' : health.state,
    startedAt: new Date(health.started).toISOString(),
    checkedAt: new Date(health.checked).toISOString(),
    expiresAt: new Date(health.expires).toISOString()
  };
}

// The watch lock protects both state files. Stop requests address only this run.
// Never send an OS termination signal based on a PID read from disk.
export function monitorSession(id: string, hours: number, controller: AbortController) {
  const started = Date.now();
  const span = hours * 3600000;
  const health: Health = { instance: randomUUID(), pid: process.pid, state: 'active', started, checked: 0, expires: started + span };
  const stop = stopName(health.instance);
  let expired = false;
  const expire = () => { expired = true; controller.abort(); };
  const timer = setTimeout(expire, span);
  timer.unref();
  function update(state: State) {
    if (!health.checked) {
      const previous = read(id);
      if (previous) remove(stopName(previous.instance));
    }
    health.checked = Date.now();
    health.state = state;
    publish(name(id), JSON.stringify(health), true);
  }
  return {
    pulse(waiting: boolean) {
      const state = waiting ? 'waiting' : 'active';
      if (Date.now() >= health.expires) expire();
      if (readPrivate(stop, 64) === health.instance) controller.abort();
      if (!health.checked || state !== health.state || Date.now() - health.checked >= heartbeat) update(state);
    },
    finish(failed: boolean) {
      clearTimeout(timer);
      if (health.checked) {
        update(failed ? 'failed' : expired ? 'expired' : 'stopped');
        remove(stop);
      }
    }
  };
}

export function clearMonitorStatus(id: string) {
  // Called only while holding the exclusive watch lock.
  const health = read(id);
  if (health) remove(stopName(health.instance));
  remove(name(id));
}

export async function stopMonitor(id: string, signal: AbortSignal, json = false) {
  signal.throwIfAborted();
  const result = (state: string, message: string) => json ? JSON.stringify({ state, message }) : message;
  const health = read(id);
  if (!health || !running(health.state) || !ownsLock(id, health))
    return result('inactive', 'No active Sentinel background monitor for this log.');
  const stop = stopName(health.instance);
  publish(stop, health.instance, true);
  for (let i = 0; i < 100; i++) {
    await wait(100, undefined, { signal });
    const current = read(id);
    if (!current || current.instance !== health.instance || !ownsLock(id, health)) {
      remove(stop);
      if (current?.instance === health.instance && current.state === 'failed')
        throw new Error('Sentinel stopped with an error. Check the saved progress and original log.');
      if (current?.instance === health.instance && running(current.state))
        throw new Error('Sentinel stopped without confirming its final checkpoint.');
      return result('stopped', 'Sentinel background monitor stopped. Saved progress retained.');
    }
  }
  throw new Error('Stop requested. Check --watch-status before restarting this monitor.');
}
