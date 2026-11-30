import { createServer } from 'node:http';
import { once } from 'node:events';

// Deterministic provider responses exercise the real manager, reader and vision tool.
export async function attachmentProvider(t) {
  const requests = [];
  const replyGate = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Image fixture received' } }] }));
      return;
    }

    function tool(index, name, args) {
      return { index, id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } };
    }
    const last = body.messages.at(-1);
    const manager = body.tools?.some(item => item.function.name === 'delegate_task');
    const latestPrompt = body.messages.findLast(message => message.role === 'user')?.content;
    const liveChat = latestPrompt?.startsWith('Show a live example');
    const researchChat = latestPrompt?.includes('Check fixture news today');
    const approvalChat = latestPrompt?.includes('Review the two approval prompts');
    const scopedTriage = body.messages[0].content.includes('You are Vertex Sentinel');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function write(delta) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    }
    if (scopedTriage && latestPrompt.includes('FIXTURE_SEND_UNREQUESTED_TOOL')) {
      write({ content: 'PREMATURE_TRIAGE_CLAIM' });
      write({ tool_calls: [tool(0, 'write_file', { filePath: 'triage-should-not-exist.md', content: 'test' })] });
    } else if (scopedTriage) {
      write({ content: '<think>PRIVATE_TRIAGE_REASONING</think>SupportSync runs at sign-in. Signature and installer provenance are unknown.' });
    } else if (manager && latestPrompt?.startsWith('LONG_PASTE_FIXTURE')) {
      write({ content: 'Received the long prompt.' });
    } else if (liveChat) {
      write({ content: '## Live example\n**First chunk** arrived.\n' });
      await replyGate.promise;
      write({ content: '\x60\x60\x60ts\nconst message = "hello";\n\x60\x60\x60\nReply finished.' });
    } else if (researchChat && manager && last.role === 'tool') {
      write({ reasoning_content: 'PRIVATE_PROVIDER_FIELD' });
      write({ content: '<th' });
      write({ content: 'ink>PRIVATE_MANAGER_THOUGHT</think>' });
      write({ content: '<tool_call><invoke name="browser_screenshot"><parameter name="filePath">stray.png</parameter></invoke></tool_call>' });
      write({ content: 'One public news answer.' });
    } else if (researchChat && manager) {
      write({ tool_calls: [tool(0, 'delegate_task', { agentName: 'BrowserAgent', prompt: last.content })] });
    } else if (researchChat && last.role === 'tool') {
      write({ content: 'BROWSER_EVIDENCE_ONLY' });
    } else if (researchChat) {
      write({ content: 'BROWSER_PLANNING_ONLY' });
      write({ tool_calls: [tool(0, 'browser_get_content', {})] });
    } else if (approvalChat && last.role === 'tool') {
      write({ content: manager ? 'Approval example finished.' : 'Both requests were reviewed.' });
    } else if (approvalChat && manager) {
      write({ tool_calls: [tool(0, 'delegate_task', {
        agentName: 'DeveloperAgent', prompt: last.content, requiresVerification: false,
      })] });
    } else if (approvalChat) {
      write({ tool_calls: [
        tool(0, 'execute_command', { command: 'echo approval-one' }),
        tool(1, 'execute_command', { command: 'echo approval-two' }),
      ] });
    } else if (last.role === 'tool') {
      write({ content: manager ? 'Attachment scenario complete' : 'Inspected both fixtures' });
    } else if (manager) {
      write({ tool_calls: [tool(0, 'delegate_task', { agentName: 'ExploreAgent', prompt: last.content })] });
    } else {
      write({ tool_calls: [
        tool(0, 'read_file', { filePath: 'notes draft.md' }),
        tool(1, 'analyze_image', { imagePath: 'diagram.png', prompt: 'Describe the image' }),
      ] });
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    replyGate.resolve();
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1', requests, finishChat: replyGate.resolve };
}
