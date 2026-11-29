import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicAnswer } from '../dist/core/agent/public-answer.js';

test('reserved markup and private text remain hidden across all stream boundaries', () => {
  const input = 'Before <think>secret <analysis>nested</analysis></think>after\n'
    + '<tool_call><invoke name="browser_screenshot"><parameter name="path">private.png</parameter></invoke></tool_call>'
    + '</invoke>Public text with x < 5 and <span>HTML</span>.';
  const expected = 'Before after\nPublic text with x < 5 and <span>HTML</span>.';
  for (let i = 0; i <= input.length; i++) {
    const output = createPublicAnswer();
    assert.equal(output.push(input.slice(0, i)) + output.push(input.slice(i)), expected);
  }
  const characterStream = createPublicAnswer();
  assert.equal(Array.from(input, character => characterStream.push(character)).join(''), expected);
  const incomplete = createPublicAnswer();
  assert.equal(incomplete.push('Visible <thi'), 'Visible ');
  assert.equal(incomplete.push('nk>unfinished private content'), '');
});
