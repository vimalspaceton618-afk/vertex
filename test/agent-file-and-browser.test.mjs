import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrowserAgent } from '../dist/agents/BrowserAgent.js';
import { DocumentWriterTool } from '../dist/tools/DocumentWriter.js';
import { WriteFileTool } from '../dist/tools/FileSystem.js';

test('agent file and document writes preserve the workspace and approval boundary', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vertex-report-'));
  const previousRoot = process.env.VERTEX_WORKSPACE_ROOT;
  process.env.VERTEX_WORKSPACE_ROOT = root;
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.VERTEX_WORKSPACE_ROOT;
    else process.env.VERTEX_WORKSPACE_ROOT = previousRoot;
    await rm(root, { recursive: true, force: true });
  });
  const writer = new DocumentWriterTool();
  const outside = await writer.execute({ format: 'md', outputPath: '../report.md', content: 'Test report' }, async () => {
    assert.fail('An out-of-scope path must fail before approval');
  });
  assert.match(outside, /escapes workspace/);

  const target = path.join(root, 'report.md');
  await writeFile(target, 'Original');
  const fileWriter = new WriteFileTool();
  const denied = await fileWriter.execute({ filePath: target, content: 'New copy' }, async (message) => {
    assert.match(message, /overwrite/);
    assert.ok(message.includes('report.md'));
    return false;
  });
  assert.match(denied, /CANCELLED/);
  const duplicate = await fileWriter.execute({ filePath: target, content: 'New copy', overwrite: false }, async () => true);
  assert.match(duplicate, /EEXIST/);
  assert.equal(await readFile(target, 'utf8'), 'Original');

  const document = { format: 'md', outputPath: 'new-report.md', content: 'Verified text', title: 'Report' };
  assert.match(await writer.execute(document, async () => false), /CANCELLED/);
  await assert.rejects(readFile(path.join(root, document.outputPath)), { code: 'ENOENT' });
  assert.match(await writer.execute(document, async () => true), /generated successfully/);
  assert.equal(await readFile(path.join(root, document.outputPath), 'utf8'), '# Report\n\nVerified text');
});

test('browser research revisits a verified page, cites redirects and preserves HTTP errors', async (t) => {
  const requested = [];
  let closed = 0;
  t.mock.method(BrowserAgent.prototype, 'ensureBrowser', async () => ({
    connected: true,
    createBrowserContext: async () => ({
      close: async () => { closed++; },
      newPage: async () => {
        let current;
        return {
          setUserAgent: async () => {},
          setViewport: async () => {},
          goto: async (url) => {
            requested.push(url);
            current = url.replace('/start', '/article');
            return { status: () => current.endsWith('/blocked') ? 403 : 200 };
          },
          url: () => current,
          title: async () => 'Example primary source',
          evaluate: async () => 'Source statement.',
        };
      },
    }),
  }));
  const browser = new BrowserAgent();
  assert.match(await browser.getPageContent(), /Supply a URL/);
  assert.match(await browser.navigateUrl('https://example.test/start'), /https:\/\/example\.test\/article/);
  assert.match(await browser.getPageContent(), /URL: https:\/\/example\.test\/article/);
  assert.match(await browser.summarizeUrl('https://example.test/blocked'), /^\[BROWSER CONTENT ERROR\]: HTTP 403/);
  assert.match(await new BrowserAgent().getPageContent(), /Supply a URL/);
  assert.deepEqual(requested, ['https://example.test/start', 'https://example.test/article', 'https://example.test/blocked']);
  assert.equal(closed, 3);
});

test('installed browser extracts the main content from a redirected fixture', {
  skip: process.env.VERTEX_TEST_BROWSER !== '1',
  timeout: 60_000,
}, async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { Location: '/article' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      .end('<title>Fixture</title><nav>Navigation chrome</nav><main>Primary source text</main>');
  });
  const agent = new BrowserAgent();
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    try {
      await agent.closeBrowser();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const result = await agent.getPageContent(`${url}/start`);
  assert.ok(result.includes(`URL: ${url}/article`));
  assert.match(result, /Primary source text/);
  assert.doesNotMatch(result, /Navigation chrome/);
  assert.match(await agent.getPageContent(), /Primary source text/);
});
