import { monitorSession } from './monitor-state.js';
import { watchId, watchLog } from './watch.js';

// This entry point accepts one startup message on the parent's private IPC pipe.
// It has no command interpreter, network listener, provider or install path.
if (process.send && process.connected) {
  const controller = new AbortController();
  let committed = false;
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, 30000);
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  process.once('disconnect', () => {
    clearTimeout(deadline);
    if (!committed) abort();
  });
  controller.signal.addEventListener('abort', () => {
    if (!committed && process.connected) process.disconnect?.();
  }, { once: true });

  process.once('message', async (payload: any) => {
    try {
      const { file, id, hours } = payload;
      if (typeof file !== 'string' || watchId(file) !== id || !Number.isInteger(hours) || hours < 1 || hours > 168)
        throw new Error('Invalid monitoring request.');
      const monitor = monitorSession(id, hours, controller);
      await watchLog(file, async () => { throw new Error('Install the rules interactively first.'); },
        controller.signal, () => {}, true, true, {
          async pulse(waiting) {
            monitor.pulse(waiting);
            if (committed || controller.signal.aborted) return;
            // Hold the existing writer lock until the launcher accepts our first checkpoint.
            await new Promise<void>(resolve => {
              controller.signal.addEventListener('abort', () => resolve(), { once: true });
              process.once('message', value => {
                if (value !== 'commit' || controller.signal.aborted || !process.connected) { abort(); return; }
                committed = true;
                clearTimeout(deadline);
                process.send!('running');
                resolve();
              });
              process.send!('ready');
            });
          },
          finish: monitor.finish
        });
    } catch (error) {
      if (process.connected) process.send!({ error: error instanceof Error ? error.message : 'Sentinel startup failed.' });
      process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
      if (process.connected) process.disconnect?.();
    }
  });
} else {
  process.exitCode = 1;
}
