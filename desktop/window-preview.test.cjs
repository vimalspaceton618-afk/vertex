const assert = require('node:assert/strict');
const test = require('node:test');
const { createWindowPreview } = require('./window-preview.cjs');

const editor = { id: 'window:10:0', name: 'Editor', thumbnail: 'unused' };
const request = { userGesture: true, videoRequested: true, audioRequested: false };

test('preview lists window metadata only and grants exactly one selected window', async () => {
  const preview = createWindowPreview({
    ownWindow: '30',
    getSources: async options => {
      assert.deepEqual(options, {
        types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false,
      });
      return [editor, { id: 'window:20:1', name: 'Vertex helper' },
        { id: 'window:30:0', name: 'Vertex' }, { id: 'screen:1:0', name: 'Entire Screen' }];
    },
  });

  assert.equal(await preview.grant(request), null);
  assert.deepEqual(await preview.list(), [{ id: editor.id, name: editor.name }]);
  assert.throws(() => preview.select('screen:1:0'), /fresh list/);
  await preview.list();
  preview.select(editor.id);
  assert.equal(await preview.grant({ ...request, userGesture: false }), null);
  assert.equal(await preview.grant({ ...request, audioRequested: true }), null);
  assert.equal(await preview.grant(request), editor);
  assert.equal(await preview.grant(request), null);
});

test('preview rejects expired, closed and replaced windows', async () => {
  let time = 0;
  let sources = [editor];
  const preview = createWindowPreview({ getSources: async () => sources, now: () => time });
  await preview.list();
  preview.select(editor.id);
  time = 10_000;
  assert.equal(await preview.grant(request), null);

  await preview.list();
  preview.select(editor.id);
  sources = [];
  assert.equal(await preview.grant(request), null);

  sources = [editor];
  await preview.list();
  preview.select(editor.id);
  sources = [{ ...editor, name: 'Different window' }];
  assert.equal(await preview.grant(request), null);
});

test('closing the preview cancels an in-flight grant and discards stale choices', async () => {
  let getSources = async () => [editor];
  const preview = createWindowPreview({ getSources: options => getSources(options) });
  await preview.list();
  preview.select(editor.id);
  const delayed = Promise.withResolvers();
  getSources = () => delayed.promise;
  const grant = preview.grant(request);
  preview.clear();
  delayed.resolve([editor]);
  assert.equal(await grant, null);

  const pendingList = Promise.withResolvers();
  getSources = () => pendingList.promise;
  const listing = preview.list();
  preview.clear();
  pendingList.resolve([editor]);
  assert.deepEqual(await listing, []);
  assert.throws(() => preview.select(editor.id), /fresh list/);
});
