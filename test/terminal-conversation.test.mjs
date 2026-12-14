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

test('live parallel tool activity needs no newline and never leaves a stale running message', () => {
  const action = '[DeveloperAgent PARALLEL TOOLS]: Executing 4 tools concurrently...';
  const intro = 'Inspecting files.\n\n';
  for (let n = 1; n < action.length; n++) {
    const partial = projectConversation(intro + action.slice(0, n), true);
    assert.deepEqual(partial.lines, [{ kind: 'text', text: 'Inspecting files.' }]);
  }
  const running = projectConversation(intro + action, true);
  assert.equal(running.progress.label, 'Running 4 tools');
  assert.deepEqual(running.lines, [{ kind: 'text', text: 'Inspecting files.' }]);
  const result = '\n[DeveloperAgent TOOL RESULT (read_file)]: fixture...\n';
  const partial = projectConversation(intro + action + result, true);
  assert.equal(partial.progress.label, '1/4 tools finished');
  assert.deepEqual(partial.lines, running.lines);
  const done = intro + action + result.repeat(4);
  assert.equal(projectConversation(done, true).progress.label, 'Thinking');
  const writing = projectConversation(done + 'Result', true);
  assert.equal(writing.progress.label, 'Writing');
  assert.equal(writing.lines.at(-1).text, 'Result');
  assert.deepEqual(writing.lines, projectConversation(done + 'Result').lines);
  assert.doesNotMatch(JSON.stringify(writing.lines), /running|fixture/i);
});

test('handoffs, tools and retries use one changing label and keep diagnostics available', () => {
  const routed = '[ROUTING]: Handing off task to DeveloperAgent...\n';
  const tool = routed + '\n[DeveloperAgent TOOL]: Executing read_file...\n';
  assert.equal(projectConversation(routed, true).progress.label, 'Using Developer Agent');
  assert.equal(projectConversation(tool, true).progress.label, 'Read file');
  const retry = tool + '[RATE LIMIT HIT]: Retrying in 3s (Attempt 1/15)...\n';
  const live = projectConversation(retry, true);
  assert.equal(live.progress.retrySeconds, 3);
  assert.equal(live.diagnostics.length, 3);
  assert.deepEqual(live.lines.map(line => line.text), ['Using Developer Agent', 'read file']);
  assert.doesNotMatch(JSON.stringify(live.lines), /retry/i);
  const final = projectConversation(retry + 'Done.');
  assert.equal(final.progress, undefined);
  assert.equal(final.lines.at(-1).text, 'Done.');
  assert.equal(projectConversation('~~~\n' + retry, true).progress.label, 'Writing code');
  assert.deepEqual(projectConversation('[VERTEX ERROR] Network unavailable').lines,
    [{ kind: 'error', text: 'Network unavailable' }]);
});
