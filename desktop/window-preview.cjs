const selectionLifetimeMs = 10_000;
const windowSourceId = /^window:\d+:0$/;

function createWindowPreview({ getSources, ownWindow, now = Date.now }) {
  let revision = 0;
  let choices = new Map();
  let selection;

  function clear() {
    revision++;
    choices.clear();
    selection = undefined;
  }

  async function windows() {
    const sources = await getSources({
      types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false,
    });
    // Electron uses the final component 1 for windows in the current process.
    return sources.filter(source => windowSourceId.test(source.id) &&
      source.id.split(':')[1] !== ownWindow && source.name.trim());
  }

  function canRequest() {
    return selection !== undefined && now() < selection.expiresAt;
  }

  return {
    async list() {
      clear();
      const current = revision;
      const sources = await windows();
      if (current !== revision) return [];
      choices = new Map(sources.map(({ id, name }) => [id, name]));
      return [...choices].map(([id, name]) => ({ id, name }));
    },
    select(id) {
      const name = choices.get(id);
      clear();
      if (!name) throw new Error('Choose a window from a fresh list.');
      selection = { id, name, expiresAt: now() + selectionLifetimeMs };
    },
    canRequest,
    async grant(request) {
      if (!request.userGesture || !request.videoRequested || request.audioRequested || !canRequest()) return null;
      const approved = selection;
      const current = revision;
      selection = undefined;
      const source = (await windows()).find(({ id, name }) => id === approved.id && name === approved.name);
      return current === revision && now() < approved.expiresAt && source ? source : null;
    },
    clear,
  };
}

module.exports = { createWindowPreview };
