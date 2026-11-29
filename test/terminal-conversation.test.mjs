import assert from 'node:assert/strict';
import test from 'node:test';
import { projectConversation, conversationTail } from '../dist/terminal/conversation.js';

test('runtime diagnostics are separated while public content, errors, and literal fenced code survive', () => {
  const input = [
    '[AgentManager BRAIN ROUTE]: cloud:test',
    'I will inspect the files.',
    '[AgentManager TOOL]: Executing delegate_task...',
    '[ROUTING]: Handing off task to ExploreAgent...',
    '[ExploreAgent TOOL]: Executing read_file...',
    '[ExploreAgent TOOL RESULT]: example...',
    '[ExploreAgent SYSTEM ERROR]: Provider disconnected',
    '```ts',
    '  [ExploreAgent BRAIN ROUTE]: literal in code',
    '```',
  ].join('\n');
  const { lines, diagnostics } = projectConversation(input);
  assert.deepEqual(lines, [
    { kind: 'text', text: 'I will inspect the files.' },
    { kind: 'activity', text: 'Using Explore Agent' },
    { kind: 'activity', text: 'read file' },
    { kind: 'error', text: 'Provider disconnected' },
    { kind: 'activity', text: 'ts' },
    { kind: 'code', text: '  [ExploreAgent BRAIN ROUTE]: literal in code' },
  ]);
  assert.equal(diagnostics.length, 5);
  assert.deepEqual(projectConversation('A reply\n[AgentManager BRAIN ROUTE]: cloud:', true).lines, [
    { kind: 'text', text: 'A reply' },
  ]);
  assert.equal(projectConversation('hi\x1b[31m\u202e!').lines[0].text, 'hi!');
});

test('live preview reserves terminal rows even for a long Unicode line', () => {
  const lines = [{ kind: 'text', text: '日本語'.repeat(80) + 'final' }];
  const preview = conversationTail(lines, 20, 3);
  assert.equal(preview.length, 3);
  assert.match(preview.map(line => line.text).join(''), /final$/);
  assert.equal(lines[0].text.length, 245);
});
