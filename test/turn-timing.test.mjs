import assert from 'node:assert/strict';
import test from 'node:test';
import { timingFor, timingLines, TurnTimer } from '../dist/core/turn-timing.js';
import { preparePromptRuntime, promptClock } from '../dist/core/agent/prompt-runtime.js';

test('prompt preparation is local and the reusable formatter still formats the current date', t => {
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected fetch'); });
  preparePromptRuntime();
  const clock = promptClock();
  preparePromptRuntime();
  assert.equal(clock, promptClock());
  assert.notEqual(clock.format(new Date(0)), clock.format(new Date(172800000)));
  assert.equal(request.mock.calls.length, 0);
});

test('separate turns share no timers and nested operations count overlapping time once', () => {
  let now = 100;
  const a = new AbortController();
  const b = new AbortController();
  const timer = new TurnTimer(a.signal, () => now);
  const other = new TurnTimer(b.signal, () => now);
  assert.equal(timingFor(a.signal), timer);
  assert.equal(timingFor(b.signal), other);
  assert.equal(timingFor(), undefined);
  now = 103;
  timer.probe(false);
  now = 110;
  timer.request();
  now = 130;
  const resume = timer.begin('retries');
  now = 150;
  resume();
  timer.request();
  now = 165;
  timer.modelOutput();
  const slow = timer.begin('tools');
  now = 170;
  const fast = timer.begin('tools');
  const approve = timer.begin('approvals');
  now = 190;
  fast();
  assert.equal(timer.snapshot().toolMs, 25);
  now = 205;
  approve();
  now = 220;
  slow();
  timer.request();
  now = 250;
  timer.modelOutput();
  timer.firstText();
  now = 270;
  timer.firstText();
  timer.finish();
  assert.deepEqual(timer.snapshot(), {
    path: 'in-process', probeMs: 3, setupMs: 10, firstModelMs: 55,
    firstTextMs: 150, totalMs: 170, requests: 3, retryWaitMs: 20, toolMs: 55, approvalMs: 35,
  });
  assert.equal(timingFor(a.signal), undefined);
  assert.equal(other.snapshot().requests, 0);
  assert.equal(other.snapshot().totalMs, undefined);
  other.finish();
});

test('finishing during an outstanding tool freezes measurements and ignores late work', () => {
  let now = 0;
  const controller = new AbortController();
  const timer = new TurnTimer(controller.signal, () => now);
  const end = timer.begin('tools');
  now = 15;
  controller.abort();
  timer.finish();
  const frozen = timer.snapshot();
  now = 20000;
  end();
  timer.request();
  timer.modelOutput();
  timer.firstText();
  timer.finish();
  assert.deepEqual(timer.snapshot(), frozen);
  assert.equal(frozen.toolMs, 15);
  assert.equal(frozen.totalMs, 15);
  assert.equal(frozen.firstTextMs, undefined);
});

test('daemon view makes no claims about server-side provider or tool timing', () => {
  let now = 0;
  const timer = new TurnTimer(new AbortController().signal, () => now);
  now = 13;
  timer.probe(true);
  now = 75;
  timer.firstText();
  now = 82;
  timer.finish();
  assert.deepEqual(timingLines(timer), ['Daemon · Probe 13 ms', 'First text 75 ms · Total 82 ms']);
});
