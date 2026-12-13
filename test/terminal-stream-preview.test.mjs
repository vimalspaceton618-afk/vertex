import assert from 'node:assert/strict';
import test from 'node:test';
import { createStreamPreview } from '../dist/terminal/stream-preview.js';

test('stream preview immediately paints the first chunk and coalesces later ones', async () => {
  const published = [];
  const preview = createStreamPreview(text => published.push(text), 50);
  preview.update('one');
  assert.deepEqual(published, ['one']);
  preview.update('one two');
  preview.update('one two three');
  assert.deepEqual(published, ['one']);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.deepEqual(published, ['one', 'one two three']);
  preview.update('four');
  preview.flush();
  preview.flush();
  assert.deepEqual(published, ['one', 'one two three', 'four']);
});

test('flush publishes pending text once and cancel drops a stale update', async () => {
  const published = [];
  const preview = createStreamPreview(text => published.push(text), 5);
  preview.update('start');
  preview.update('before approval');
  preview.flush();
  preview.flush();
  preview.update('stale');
  preview.cancel();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(published, ['start', 'before approval']);
});
